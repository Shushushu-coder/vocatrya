import { safeFetchPatrolUrl, HostPacer, type SafePatrolFetchOptions, type PatrolHttpFailure } from "./http";
import { fetchTier1Postings, type Tier1Request, type Tier1Result } from "./ats";
import { collectJsonJobCandidates, extractStaticHtmlPostings } from "./extract";
import { renderExtractWithDesktop } from "./desktop";
import {
  PATROL_FETCHER,
  fetchFailure,
  manualFailure,
  manualReasonForHttpStatus,
  manualReasonForUrl,
  type PatrolFetchInput,
  type PatrolFetchFailureCode,
  type PatrolFetchResult,
  type PatrolPostingCandidate,
} from "./types";

export * from "./types";
export * from "./http";
export * from "./extract";
export * from "./ats";
export * from "./desktop";

export interface PatrolFetchOptions extends Omit<SafePatrolFetchOptions, "method" | "headers" | "body"> {
  env?: NodeJS.ProcessEnv;
  desktopFetchImpl?: typeof fetch;
}

class Tier1RequestError extends Error {
  constructor(
    readonly failure: { code: import("./types").PatrolFetchFailureCode; status?: number; finalUrl?: string },
  ) { super(failure.code); }
}

function capPostings(postings: PatrolPostingCandidate[]): PatrolPostingCandidate[] {
  return postings.slice(0, PATROL_FETCHER.MAX_POSTINGS);
}

function manualFromResponse(status: number, finalUrl: string, redirectUrls: string[] = []) {
  const httpReason = manualReasonForHttpStatus(status);
  if (httpReason) return manualFailure(httpReason, { finalUrl });
  for (const url of [...redirectUrls, finalUrl]) {
    const urlReason = manualReasonForUrl(url);
    if (urlReason) return manualFailure(urlReason, { finalUrl });
  }
  return null;
}

function renderFailureCode(code: string): PatrolFetchFailureCode {
  switch (code) {
    case "TIMEOUT": return "RENDER_TIMEOUT";
    case "LOAD_FAILED": return "RENDER_LOAD_FAILED";
    case "EXTRACTION_FAILED": return "RENDER_EXTRACTION_FAILED";
    case "BLOCKED_ADDRESS":
    case "RESOLUTION_FAILED":
    case "INVALID_URL":
    case "RENDER_UNAVAILABLE": return code;
    default: return "RENDER_FAILED";
  }
}

export async function fetchPatrolPostings(
  input: PatrolFetchInput,
  options: PatrolFetchOptions = {},
): Promise<PatrolFetchResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? PATROL_FETCHER.TIMEOUT_MS);
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener("abort", () => controller.abort(), { once: true });
  }
  const signal = controller.signal;
  const pacer = options.pacer ?? new HostPacer();
  const shared = { ...options, signal, pacer };
  const adapterHint = input.adapterKind ?? "AUTO";

  const finish = (result: PatrolFetchResult): PatrolFetchResult => {
    clearTimeout(timeout);
    return result;
  };

  const fetchJson = async (request: Tier1Request): Promise<unknown> => {
    const response = await safeFetchPatrolUrl(request.url, {
      ...shared,
      method: request.method ?? "GET",
      headers: request.headers,
      body: request.body,
    });
    if (!response.ok) throw new Tier1RequestError(response);
    const manual = manualFromResponse(response.status, response.finalUrl, response.redirectUrls);
    if (manual) throw new Tier1RequestError({ code: "MANUAL_CHECK_REQUIRED" as never, status: response.status, finalUrl: response.finalUrl });
    if (response.status < 200 || response.status >= 300) {
      throw new Tier1RequestError({ code: "FETCH_FAILED", status: response.status, finalUrl: response.finalUrl });
    }
    const text = response.bodyText.trim();
    if (/text\/html|application\/xhtml/i.test(response.headers["content-type"] ?? "")) return response.bodyText;
    try {
      return JSON.parse(text);
    } catch {
      if (text.startsWith("<")) return response.bodyText;
      throw new Tier1RequestError({ code: "PARSE_ERROR", status: response.status, finalUrl: response.finalUrl });
    }
  };

  let tier1Failure: PatrolFetchResult | null = null;
  try {
    const tier1 = await fetchTier1Postings(input.listUrl, adapterHint, fetchJson);
    if (tier1 && tier1.postings.length) {
      return finish({
        ok: true,
        status: "OK",
        code: "OK",
        tier: 1,
        adapterKind: tier1.adapterKind,
        finalUrl: input.listUrl,
        postings: capPostings(tier1.postings),
        foundTotal: Math.max(tier1.foundTotal, tier1.postings.length),
      });
    }
    if (tier1) tier1Failure = fetchFailure("EMPTY_LIST", { adapterKind: tier1.adapterKind, finalUrl: input.listUrl });
  } catch (error) {
    if (error instanceof Tier1RequestError) {
      if (error.failure.code === "TIMEOUT") return finish(fetchFailure("TIMEOUT", { finalUrl: input.listUrl }));
      if (error.failure.code === "MANUAL_CHECK_REQUIRED") {
        const reason = manualReasonForHttpStatus(error.failure.status ?? 0) ?? "LOGIN_REQUIRED";
        return finish(manualFailure(reason, { finalUrl: error.failure.finalUrl ?? input.listUrl }));
      }
      tier1Failure = fetchFailure(error.failure.code, { finalUrl: error.failure.finalUrl ?? input.listUrl });
    } else {
      tier1Failure = fetchFailure("PARSE_ERROR", { finalUrl: input.listUrl });
    }
  }
  if (signal.aborted) return finish(fetchFailure("TIMEOUT", { finalUrl: input.listUrl }));

  const page = await safeFetchPatrolUrl(input.listUrl, shared);
  if (!page.ok) return finish(fetchFailure(page.code, { finalUrl: page.finalUrl ?? input.listUrl }));
  const manual = manualFromResponse(page.status, page.finalUrl, page.redirectUrls);
  if (manual) return finish(manual);
  if (page.status < 200 || page.status >= 300) return finish(fetchFailure("FETCH_FAILED", { finalUrl: page.finalUrl }));

  const contentType = page.headers["content-type"] ?? "";
  const body = page.bodyText;
  let postings: PatrolPostingCandidate[] = [];
  let pageTitle: string | undefined;
  let extractionKind: "GENERIC_HTML" | "ELECTRON_DOM" | Tier1Result["adapterKind"] | null = "GENERIC_HTML";
  let isShell = false;
  if (/json/i.test(contentType) || body.trim().startsWith("{") || body.trim().startsWith("[")) {
    try {
      postings = collectJsonJobCandidates(JSON.parse(body), page.finalUrl);
    } catch {
      return finish(fetchFailure("PARSE_ERROR", { finalUrl: page.finalUrl }));
    }
  } else if (!contentType || /text\/html|application\/xhtml|text\/plain|application\/xml|text\/xml/i.test(contentType)) {
    const extracted = extractStaticHtmlPostings(body, page.finalUrl);
    postings = extracted.postings;
    pageTitle = extracted.pageTitle;
    isShell = extracted.isSpaShell;
    if (extracted.captchaDetected) return finish(manualFailure("CAPTCHA_DETECTED", { finalUrl: page.finalUrl }));
    if (extracted.loginDetected) return finish(manualFailure("LOGIN_REQUIRED", { finalUrl: page.finalUrl }));
  } else {
    return finish(fetchFailure("UNSUPPORTED_TYPE", { finalUrl: page.finalUrl }));
  }

  const detected = adapterHint !== "AUTO" && adapterHint !== "GENERIC_HTML" && adapterHint !== "ELECTRON_DOM"
    ? adapterHint
    : null;
  if (postings.length) {
    if (detected) extractionKind = detected;
    return finish({
      ok: true,
      status: "OK",
      code: "OK",
      tier: extractionKind === "GENERIC_HTML" ? 2 : 1,
      adapterKind: extractionKind ?? "GENERIC_HTML",
      finalUrl: page.finalUrl,
      pageTitle,
      postings: capPostings(postings),
      foundTotal: postings.length,
    });
  }

  if (isShell) {
    const rendered = await renderExtractWithDesktop(page.finalUrl, {
      env: options.env,
      fetchImpl: options.desktopFetchImpl,
      signal,
    });
    if (rendered.ok && rendered.candidates.length) {
      return finish({
        ok: true,
        status: "OK",
        code: "OK",
        tier: 3,
        adapterKind: "ELECTRON_DOM",
        finalUrl: rendered.finalUrl,
        pageTitle: rendered.title,
        postings: capPostings(rendered.candidates),
        foundTotal: Math.max(rendered.candidateCount, rendered.candidates.length),
      });
    }
    if (!rendered.ok && rendered.code === "MANUAL_CHECK_REQUIRED") {
      return finish(manualFailure((rendered.reason ?? "LOGIN_REQUIRED") as never, { finalUrl: rendered.finalUrl ?? page.finalUrl }));
    }
    if (!rendered.ok && rendered.code === "DESKTOP_RENDER_UNAVAILABLE") {
      return finish(fetchFailure("DESKTOP_RENDER_UNAVAILABLE", { finalUrl: page.finalUrl, reason: rendered.reason }));
    }
    if (!rendered.ok) return finish(fetchFailure(renderFailureCode(rendered.code), { finalUrl: rendered.finalUrl ?? page.finalUrl }));
  }
  return finish(tier1Failure ?? fetchFailure("EMPTY_LIST", { finalUrl: page.finalUrl }));
}
