export const PATROL_FETCHER = {
  TIMEOUT_MS: 20_000,
  MAX_BYTES: 2 * 1024 * 1024,
  MAX_REDIRECTS: 5,
  MAX_POSTINGS: 150,
  HOST_INTERVAL_MS: 500,
  USER_AGENT:
    "VocatryaPatrol/1.0 (+https://vocatrya.local; user-configured public careers page monitor)",
} as const;

export const PATROL_ADAPTER_KINDS = [
  "AUTO",
  "FEISHU",
  "MOKA",
  "BEISEN",
  "GREENHOUSE",
  "LEVER",
  "ASHBY",
  "GENERIC_HTML",
  "ELECTRON_DOM",
] as const;
export type PatrolAdapterKind = (typeof PATROL_ADAPTER_KINDS)[number];

export type PatrolRunStatus = "OK" | "MANUAL_CHECK_REQUIRED" | "FETCH_ERROR";

export type PatrolRenderFailureCode =
  | "DESKTOP_RENDER_UNAVAILABLE"
  | "RENDER_UNAVAILABLE"
  | "RENDER_FAILED"
  | "RENDER_TIMEOUT"
  | "RENDER_LOAD_FAILED"
  | "RENDER_EXTRACTION_FAILED";

export type PatrolFetchFailureCode =
  | "INVALID_URL"
  | "BLOCKED_ADDRESS"
  | "RESOLUTION_FAILED"
  | "TIMEOUT"
  | "TOO_LARGE"
  | "TOO_MANY_REDIRECTS"
  | "FETCH_FAILED"
  | "UNSUPPORTED_TYPE"
  | "PARSE_ERROR"
  | "EMPTY_LIST"
  | "MANUAL_CHECK_REQUIRED"
  | PatrolRenderFailureCode;

export type PatrolManualReason =
  | "CAPTCHA_DETECTED"
  | "LOGIN_REQUIRED"
  | "HTTP_401"
  | "HTTP_403"
  | "HTTP_429";

export interface PatrolPostingCandidate {
  externalId?: string;
  title: string;
  url: string;
  locationText?: string;
  departmentText?: string;
  publishedText?: string;
}

export interface PatrolFetchSuccess {
  ok: true;
  status: "OK";
  code: "OK";
  tier: 1 | 2 | 3;
  adapterKind: Exclude<PatrolAdapterKind, "AUTO">;
  finalUrl: string;
  pageTitle?: string;
  postings: PatrolPostingCandidate[];
  foundTotal: number;
}

export interface PatrolFetchFailure {
  ok: false;
  status: Exclude<PatrolRunStatus, "OK">;
  code: PatrolFetchFailureCode;
  reason?: PatrolManualReason | string;
  adapterKind?: Exclude<PatrolAdapterKind, "AUTO">;
  finalUrl?: string;
}

export type PatrolFetchResult = PatrolFetchSuccess | PatrolFetchFailure;

export interface PatrolFetchInput {
  listUrl: string;
  adapterKind?: PatrolAdapterKind;
}

export const CAPTCHA_PATTERN =
  /(recaptcha|hcaptcha|turnstile|cf-challenge|captcha|滑块验证|滑动验证|安全验证|人机验证|请完成验证|验证码)/i;
export const LOGIN_TEXT_PATTERN =
  /(请登录|登录后查看|扫码登录|登录以继续|sign in to continue|log in to continue|login required)/i;
export const LOGIN_PATH_PATTERN = /(^|\/)(login|signin|sign-in|passport|captcha|verify|verification)(\/|$)/i;

export function manualReasonForHttpStatus(status: number): PatrolManualReason | null {
  if (status === 401) return "HTTP_401";
  if (status === 403) return "HTTP_403";
  if (status === 429) return "HTTP_429";
  return null;
}

export function manualReasonForUrl(rawUrl: string): PatrolManualReason | null {
  try {
    const pathname = new URL(rawUrl).pathname.toLowerCase();
    if (!LOGIN_PATH_PATTERN.test(pathname)) return null;
    return /captcha|verify|verification/.test(pathname)
      ? "CAPTCHA_DETECTED"
      : "LOGIN_REQUIRED";
  } catch {
    return null;
  }
}

export function manualFailure(
  reason: PatrolManualReason,
  extra: Partial<PatrolFetchFailure> = {},
): PatrolFetchFailure {
  return {
    ok: false,
    status: "MANUAL_CHECK_REQUIRED",
    code: "MANUAL_CHECK_REQUIRED",
    reason,
    ...extra,
  };
}

export function fetchFailure(
  code: PatrolFetchFailureCode,
  extra: Partial<PatrolFetchFailure> = {},
): PatrolFetchFailure {
  return { ok: false, status: "FETCH_ERROR", code, ...extra };
}
