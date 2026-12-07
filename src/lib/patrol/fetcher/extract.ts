import { decodeEntities } from "@/lib/scraper/html";
import { CAPTCHA_PATTERN, LOGIN_TEXT_PATTERN, PATROL_FETCHER, type PatrolPostingCandidate } from "./types";

export interface StaticExtractionResult {
  pageTitle?: string;
  postings: PatrolPostingCandidate[];
  visibleTextLength: number;
  captchaDetected: boolean;
  loginDetected: boolean;
  isSpaShell: boolean;
}

type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function cleanPatrolText(value: unknown): string {
  if (typeof value !== "string") return "";
  return decodeEntities(value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "")

    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function stripHtml(html: string): string {
  return cleanPatrolText(
    html
      .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  );
}

function normalizeCandidateUrl(raw: string, baseUrl: string): string | null {
  if (!raw || /^(javascript|mailto|tel|data):/i.test(raw)) return null;
  try {
    const url = new URL(decodeEntities(raw), baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|spm|from$|ref$|source$)/i.test(key)) url.searchParams.delete(key);
    }
    return url.toString();
  } catch {
    return null;
  }
}

function firstString(obj: JsonObject, keys: string[]): string {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return "";
}

function textList(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (typeof entry === "string") return [entry];
    if (isRecord(entry)) {
      const text = firstString(entry, ["name", "cityName", "title", "location", "city", "text"]);
      return text ? [text] : [];
    }
    return [];
  });
}

function nestedText(obj: JsonObject, keys: string[]): string {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (isRecord(value)) {
      const nested = firstString(value, ["name", "cityName", "title", "text", "label"]);
      if (nested) return nested;
    }
    if (Array.isArray(value)) {
      const joined = Array.from(new Set(textList(value).map(cleanPatrolText).filter(Boolean))).join(", ");
      if (joined) return joined;
    }
  }
  return "";
}

function externalIdFromUrl(url: string): string | undefined {
  try {
    const path = new URL(url).pathname;
    const tail = path.split("/").filter(Boolean).pop() ?? "";
    return /[a-z0-9][a-z0-9_-]{2,}/i.test(tail) ? tail : undefined;
  } catch {
    return undefined;
  }
}

function pushCandidate(
  out: PatrolPostingCandidate[],
  seen: Set<string>,
  candidate: PatrolPostingCandidate,
): void {
  const title = cleanPatrolText(candidate.title);
  const url = candidate.url;
  if (!title || title.length < 2 || !url || out.length >= PATROL_FETCHER.MAX_POSTINGS) return;
  const key = candidate.externalId ? `${candidate.externalId}|${url}` : url;
  if (seen.has(key)) return;
  seen.add(key);
  out.push({ ...candidate, title, externalId: candidate.externalId ?? externalIdFromUrl(url) });
}

function candidateFromObject(obj: JsonObject, baseUrl: string): PatrolPostingCandidate | null {
  const title = firstString(obj, ["title", "jobTitle", "name", "JobAdName", "positionName", "postName", "text"]);
  const externalId = firstString(obj, ["jobPostId", "job_post_id", "postId", "jobId", "JobAdId", "id", "Id"]);
  const rawUrl = firstString(obj, ["url", "jobUrl", "absolute_url", "hostedUrl", "link", "detailUrl", "postUrl"]);
  const url = rawUrl ? normalizeCandidateUrl(rawUrl, baseUrl) : null;
  const hasJobSignal = Boolean(externalId || (url && isJobLikePath(url)));
  if (!title || !hasJobSignal) return null;
  const location = nestedText(obj, ["locationText", "location", "city", "cityName", "LocNames", "city_info", "city_list", "workLocation"]);
  const department = nestedText(obj, ["departmentText", "department", "team", "org", "Org", "job_category", "jobCategory", "category", "Category"]);
  const published = firstString(obj, ["publishedText", "publish_time", "publishTime", "publishedAt", "first_published", "updated_at", "createdAt", "PostDate", "ChangeDate"]);
  return {
    externalId: externalId || undefined,
    title,
    url: url ?? baseUrl,
    locationText: location || undefined,
    departmentText: department || undefined,
    publishedText: published || undefined,
  };
}

function isJobPostingNode(obj: JsonObject): boolean {
  const type = obj["@type"];
  if (typeof type === "string") return type.toLowerCase() === "jobposting";
  return Array.isArray(type) && type.some((entry) => typeof entry === "string" && entry.toLowerCase() === "jobposting");
}

export function collectJsonJobCandidates(value: unknown, baseUrl: string): PatrolPostingCandidate[] {
  const out: PatrolPostingCandidate[] = [];
  const seen = new Set<string>();
  const visited = new Set<object>();
  const walk = (node: unknown) => {
    if (out.length >= PATROL_FETCHER.MAX_POSTINGS || !isRecord(node) && !Array.isArray(node)) return;
    if (typeof node === "object" && node !== null) {
      if (visited.has(node)) return;
      visited.add(node);
    }
    if (Array.isArray(node)) {
      for (const entry of node) walk(entry);
      return;
    }
    if (!isRecord(node)) return;
    const candidate = candidateFromObject(node, baseUrl);
    if (candidate && (isJobPostingNode(node) || candidate.url !== baseUrl || candidate.externalId)) {
      pushCandidate(out, seen, candidate);
    }
    for (const child of Object.values(node)) {
      if (isRecord(child) || Array.isArray(child)) walk(child);
    }
  };
  walk(value);
  return out;
}

function extractBalancedJson(source: string, openIndex: number): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = openIndex; i < source.length; i += 1) {
    const char = source[i];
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
      if (depth === 0) return source.slice(openIndex, i + 1);
    }
  }
  return null;
}

export function extractEmbeddedJsonObjects(html: string): unknown[] {
  const objects: unknown[] = [];
  const ldJson = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  for (const match of html.matchAll(ldJson)) {
    try {
      objects.push(JSON.parse(cleanPatrolText(match[1])));
    } catch {
      // malformed publisher JSON-LD is ignored
    }
  }
  const nextData = /<script\b[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i.exec(html)?.[1];
  if (nextData) {
    try {
      objects.push(JSON.parse(nextData));
    } catch {
      // malformed Next.js state is ignored
    }
  }
  const statePattern = /(?:__INITIAL_STATE__|__INITIAL_DATA__|window\.BSGlobal|var\s+BSGlobal)\s*=\s*(\{)/g;
  for (const match of html.matchAll(statePattern)) {
    const open = (match.index ?? 0) + match[0].length - 1;
    const json = extractBalancedJson(html, open);
    if (!json) continue;
    try {
      objects.push(JSON.parse(json));
    } catch {
      // assignment-style state often is not strict JSON; HTML anchors remain fallback
    }
  }
  return objects;
}

function isJobLikePath(url: string): boolean {
  try {
    const parsed = new URL(url);
    return /(job|jobs|position|positions|posting|postings|career|careers|recruit|zwxq|detail|opening)/i.test(parsed.pathname)
      && !/(^|\/)jobs\/?$/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

function anchorCandidates(html: string, baseUrl: string): PatrolPostingCandidate[] {
  interface Anchor { href: string; text: string; className: string }
  const anchors: Anchor[] = [];
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  for (const match of html.matchAll(anchorRe)) {
    const attrs = match[1];
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    const className = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    const rawHref = href?.[1] ?? href?.[2] ?? href?.[3] ?? "";
    const url = normalizeCandidateUrl(rawHref, baseUrl);
    const text = cleanPatrolText(match[2]);
    if (url && text.length >= 2) {
      anchors.push({ href: url, text, className: (className?.[1] ?? className?.[2] ?? "").trim().split(/\s+/)[0] ?? "" });
    }
  }
  const classCounts = new Map<string, number>();
  for (const anchor of anchors) {
    if (anchor.className) classCounts.set(anchor.className, (classCounts.get(anchor.className) ?? 0) + 1);
  }
  const out: PatrolPostingCandidate[] = [];
  const seen = new Set<string>();
  for (const anchor of anchors) {
    const repeatedCard = Boolean(anchor.className && (classCounts.get(anchor.className) ?? 0) >= 3);
    if (!isJobLikePath(anchor.href) && !repeatedCard) continue;
    pushCandidate(out, seen, { title: anchor.text, url: anchor.href });
  }
  return out;
}

export function extractStaticHtmlPostings(html: string, baseUrl: string): StaticExtractionResult {
  const pageTitle = cleanPatrolText(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "") || undefined;
  const visibleText = stripHtml(html);
  const postings: PatrolPostingCandidate[] = [];
  const seen = new Set<string>();
  for (const object of extractEmbeddedJsonObjects(html)) {
    for (const candidate of collectJsonJobCandidates(object, baseUrl)) pushCandidate(postings, seen, candidate);
  }
  for (const candidate of anchorCandidates(html, baseUrl)) pushCandidate(postings, seen, candidate);
  const captchaDetected = CAPTCHA_PATTERN.test(html);
  const loginDetected = LOGIN_TEXT_PATTERN.test(html);
  const scriptCount = (html.match(/<script\b/gi) ?? []).length;
  const isSpaShell = postings.length === 0 && !captchaDetected && !loginDetected
    && (visibleText.length < 300 && scriptCount >= 2 || /<div\b[^>]*(?:id=["'](?:root|app|__next)["'])[^>]*>\s*<\/div>/i.test(html));
  return {
    pageTitle,
    postings,
    visibleTextLength: visibleText.length,
    captchaDetected,
    loginDetected,
    isSpaShell,
  };
}
