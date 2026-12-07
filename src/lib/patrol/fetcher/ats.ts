import { createDecipheriv } from "node:crypto";
import { PATROL_FETCHER, type PatrolAdapterKind, type PatrolPostingCandidate } from "./types";
import { collectJsonJobCandidates } from "./extract";

export interface Tier1Request {
  url: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
}
export type Tier1JsonFetcher = (request: Tier1Request) => Promise<unknown>;

type PublicAdapterKind = Exclude<PatrolAdapterKind, "AUTO" | "GENERIC_HTML" | "ELECTRON_DOM">;

export interface Tier1Result {
  adapterKind: PublicAdapterKind;
  postings: PatrolPostingCandidate[];
  foundTotal: number;
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : "";

export function detectPatrolAdapter(rawUrl: string): PublicAdapterKind | null {
  let host: string;
  try {
    host = new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (/(^|\.)(boards|job-boards)(\.eu)?\.greenhouse\.io$/.test(host) || host === "boards-api.greenhouse.io") return "GREENHOUSE";
  if (host === "jobs.lever.co" || host === "jobs.eu.lever.co" || host === "api.lever.co" || host === "api.eu.lever.co") return "LEVER";
  if (host === "jobs.ashbyhq.com" || host === "api.ashbyhq.com") return "ASHBY";
  if (host === "jobs.feishu.cn" || host.endsWith(".jobs.feishu.cn") || /^jobs\.[^.]+\.cn$/.test(host)) return "FEISHU";
  if (host === "mokahr.com" || host.endsWith(".mokahr.com")) return "MOKA";
  if (host === "zhiye.com" || host.endsWith(".zhiye.com") || host === "italent.cn" || host.endsWith(".italent.cn")) return "BEISEN";
  return null;
}

function segments(url: URL): string[] {
  return url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
}

function firstSegment(url: URL): string | null {
  return segments(url)[0] ?? null;
}

function greenhouseToken(url: URL): string | null {
  const parts = segments(url);
  if (parts[0] === "v1" && parts[1] === "boards") return parts[2] ?? null;
  if (parts[0] === "embed") return url.searchParams.get("for");
  return parts[0] ?? null;
}

function leverToken(url: URL): string | null {
  const parts = segments(url);
  return parts[0] === "v0" ? parts[2] ?? null : parts[0] ?? null;
}

function detailFallback(kind: PublicAdapterKind, source: URL, id: string | undefined, channel?: string): string | undefined {
  if (!id) return undefined;
  if (kind === "FEISHU") return `${source.origin}/${channel || "index"}/position/${encodeURIComponent(id)}/detail`;
  if (kind === "GREENHOUSE") {
    const token = greenhouseToken(source);
    return token ? `https://boards.greenhouse.io/${token}/jobs/${encodeURIComponent(id)}` : undefined;
  }
  if (kind === "LEVER") {
    const token = leverToken(source);
    if (!token) return undefined;
    const host = source.hostname.includes("eu.") ? "jobs.eu.lever.co" : "jobs.lever.co";
    return `https://${host}/${token}/${encodeURIComponent(id)}`;
  }
  if (kind === "ASHBY") {
    const token = firstSegment(source);
    return token ? `https://jobs.ashbyhq.com/${token}/${encodeURIComponent(id)}` : undefined;
  }
  if (kind === "MOKA") {
    const base = source.toString().split("#")[0].replace(/\/$/, "");
    return `${base}#/job/${encodeURIComponent(id)}`;
  }
  if (kind === "BEISEN") return `${source.origin}/jobDetail/${encodeURIComponent(id)}`;
  return undefined;
}

function finishJobs(
  kind: PublicAdapterKind,
  payload: unknown,
  source: URL,
  channel?: string,
): Tier1Result {
  const jobs = collectJsonJobCandidates(payload, source.toString())
    .slice(0, PATROL_FETCHER.MAX_POSTINGS)
    .map((job) => ({
      ...job,
      url: job.url === source.toString() ? detailFallback(kind, source, job.externalId, channel) ?? job.url : job.url,
    }));
  let total = jobs.length;
  const walk = (node: unknown) => {
    if (!record(node)) return;
    for (const key of ["count", "total", "totalCount", "Count"]) {
      const value = node[key];
      if (typeof value === "number" && value >= 0) total = Math.max(total, Math.trunc(value));
      if (typeof value === "string" && /^\d+$/.test(value)) total = Math.max(total, Number(value));
    }
    for (const child of Object.values(node)) if (record(child)) walk(child);
  };
  walk(payload);
  return { adapterKind: kind, postings: jobs, foundTotal: total };
}

function parseJsonMaybeEncrypted(payload: unknown): unknown {
  if (!record(payload) || typeof payload.data !== "string") return payload;
  const keyText = str(payload.necromancer);
  if (!keyText) return payload;
  const encrypted = Buffer.from(payload.data, "base64");
  const keys = [Buffer.from(keyText, "utf8"), Buffer.from(keyText, "hex")].filter((key) => [16, 24, 32].includes(key.length));
  const ivs = [Buffer.from("de7c21ed8d6f50fe", "utf8"), Buffer.alloc(16, 0)];
  for (const key of keys) {
    for (const iv of ivs) {
      try {
        const decipher = createDecipheriv(`aes-${key.length * 8}-cbc`, key, iv);
        const plain = Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
        return JSON.parse(plain);
      } catch {
        // try the next published-key encoding / IV combination
      }
    }
  }
  return payload;
}

async function fetchGreenhouse(source: URL, fetchJson: Tier1JsonFetcher): Promise<Tier1Result> {
  const token = greenhouseToken(source);
  if (!token) throw new Error("Greenhouse board token is missing");
  const payload = await fetchJson({ url: `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(token)}/jobs` });
  return finishJobs("GREENHOUSE", payload, source);
}

async function fetchLever(source: URL, fetchJson: Tier1JsonFetcher): Promise<Tier1Result> {
  const token = leverToken(source);
  if (!token) throw new Error("Lever site token is missing");
  const apiHost = source.hostname.includes("eu.") ? "api.eu.lever.co" : "api.lever.co";
  const payload = await fetchJson({ url: `https://${apiHost}/v0/postings/${encodeURIComponent(token)}?mode=json&limit=100` });
  return finishJobs("LEVER", payload, source);
}

async function fetchAshby(source: URL, fetchJson: Tier1JsonFetcher): Promise<Tier1Result> {
  const token = firstSegment(source);
  if (!token) throw new Error("Ashby job-board token is missing");
  const payload = await fetchJson({ url: `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(token)}` });
  return finishJobs("ASHBY", payload, source);
}

async function fetchFeishu(source: URL, fetchJson: Tier1JsonFetcher): Promise<Tier1Result> {
  const channel = firstSegment(source) || "index";
  const endpoint = `${source.origin}/api/v1/search/job/posts`;
  const payload = await fetchJson({
    url: endpoint,
    method: "POST",
    headers: {
      "content-type": "application/json",
      "portal-channel": channel,
      "portal-platform": "pc",
      "website-path": channel,
      referer: source.toString(),
    },
    body: JSON.stringify({ limit: 100, offset: 0, keyword: "" }),
  });
  return finishJobs("FEISHU", payload, source, channel);
}

function mokaRoute(source: URL) {
  const parts = segments(source);
  const social = parts.findIndex((part) => part === "social-recruitment");
  const campus = parts.findIndex((part) => part === "campus-recruitment");
  if (social >= 0 || campus >= 0) {
    const index = Math.max(social, campus);
    return { orgId: parts[index + 1], siteId: parts[index + 2], mode: campus >= 0 ? "campus" : "social" };
  }
  const legacy = parts.findIndex((part) => /^(apply|campus-apply|campus_apply|recommendation-apply)$/.test(part));
  if (legacy >= 0) return { orgId: parts[legacy + 1], siteId: undefined, mode: parts[legacy].includes("campus") ? "campus" : "social" };
  return { orgId: parts[0], siteId: parts[1], mode: "social" };
}

async function fetchMoka(source: URL, fetchJson: Tier1JsonFetcher): Promise<Tier1Result> {
  const route = mokaRoute(source);
  if (!route.orgId) throw new Error("Moka orgId is missing");
  let payload: unknown;
  if (route.siteId) {
    payload = await fetchJson({
      url: `${source.origin}/api/outer/ats-apply/website/jobs/v2`,
      method: "POST",
      headers: { "content-type": "application/json", referer: source.toString() },
      body: JSON.stringify({
        orgId: /^\d+$/.test(route.orgId) ? Number(route.orgId) : route.orgId,
        siteId: /^\d+$/.test(route.siteId) ? Number(route.siteId) : route.siteId,
        limit: 50,
        offset: 0,
        locale: "zh-CN",
        needStat: true,
        recruitmentType: route.mode,
      }),
    });
  } else {
    payload = await fetchJson({
      url: `https://api.mokahr.com/api-platform/v1/jobs/${encodeURIComponent(route.orgId)}?mode=${route.mode}&limit=50&offset=0`,
    });
  }
  return finishJobs("MOKA", parseJsonMaybeEncrypted(payload), source);
}

function extractBSGlobal(html: string): Record<string, unknown> {
  const start = html.search(/(?:var\s+)?(?:window\.)?BSGlobal\s*=\s*\{/);
  if (start < 0) throw new Error("Beisen BSGlobal portal configuration is missing");
  const open = html.indexOf("{", start);
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = open; i < html.length; i += 1) {
    const char = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return JSON.parse(html.slice(open, i + 1)) as Record<string, unknown>;
    }
  }
  throw new Error("Beisen BSGlobal portal configuration is truncated");
}

async function fetchBeisen(source: URL, fetchJson: Tier1JsonFetcher): Promise<Tier1Result> {
  const register = await fetchJson({
    url: `${source.origin}/portal/registerSystemInfo`,
    headers: { accept: "text/html,application/xhtml+xml,*/*" },
  });
  const html = typeof register === "string" ? register : str(record(register) ? register.body : "");
  const portalId = str(extractBSGlobal(html).PortalId);
  if (!portalId) throw new Error("Beisen PortalId is missing");
  const payload = await fetchJson({
    url: `${source.origin}/api/Jobad/GetJobAdPageList`,
    method: "POST",
    headers: { "content-type": "application/json", referer: `${source.origin}/social/jobs` },
    body: JSON.stringify({
      PageIndex: 0,
      PageSize: 100,
      KeyWords: "",
      SpecialType: 0,
      PortalId: portalId,
      DisplayFields: ["Category", "Description", "LocId", "Org", "Salary"],
    }),
  });
  return finishJobs("BEISEN", payload, source);
}

export async function fetchTier1Postings(
  rawSourceUrl: string,
  adapterKind: PatrolAdapterKind | undefined,
  fetchJson: Tier1JsonFetcher,
): Promise<Tier1Result | null> {
  const detected = detectPatrolAdapter(rawSourceUrl);
  const kind = adapterKind && adapterKind !== "AUTO" && adapterKind !== "GENERIC_HTML" && adapterKind !== "ELECTRON_DOM"
    ? adapterKind as PublicAdapterKind
    : detected;
  if (!kind) return null;
  const source = new URL(rawSourceUrl);
  if (kind === "GREENHOUSE") return fetchGreenhouse(source, fetchJson);
  if (kind === "LEVER") return fetchLever(source, fetchJson);
  if (kind === "ASHBY") return fetchAshby(source, fetchJson);
  if (kind === "FEISHU") return fetchFeishu(source, fetchJson);
  if (kind === "MOKA") return fetchMoka(source, fetchJson);
  if (kind === "BEISEN") return fetchBeisen(source, fetchJson);
  return null;
}
