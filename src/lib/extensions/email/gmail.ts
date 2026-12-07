import "server-only";

/**
 * Gmail connector for EXT-EMAIL S3. Read-only by construction: every Gmail
 * API call in this module is a GET on messages.list / messages.get /
 * history.list / profile; there is no send, modify, label, trash, batch, or
 * attachment-download path. Attachment parts are counted as structure but
 * their bytes are never fetched — bodies come only from inline text parts of
 * format=full responses.
 */
import type { PrismaClient } from "@prisma/client";
import {
  bodyTextForModel,
  hashContent,
  htmlToText,
  sanitizeSubject,
  sanitizeUntrustedText,
} from "./sanitize";
import {
  GMAIL_TOKEN_REFRESH_LEEWAY_MS,
  refreshGmailTokens,
} from "./gmailOAuth";
import {
  loadCredential,
  sealCredential,
  type GoogleCredentialBundle,
} from "./store";
import {
  EMAIL_ERROR,
  EMAIL_SYNC_POLICY,
  EmailError,
  type EmailFolderDescriptor,
  type NormalizedMailItem,
} from "./types";

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;
type Db = Pick<PrismaClient, "emailConnection">;

const GMAIL_API_ORIGIN = "https://gmail.googleapis.com";
const GMAIL_TIMEOUT_MS = 30_000;
const GMAIL_PAGE_SIZE = 100;
const GET_CONCURRENCY = 2;
const MAX_SOURCE_BYTES = 1_000_000;
const MAX_MIME_DEPTH = 8;
const MAX_MIME_PARTS = 64;
const MAX_RETRIES = 3;

function timedFetch(fetchFn: FetchLike): FetchLike {
  return (input, init) =>
    fetchFn(input, {
      ...init,
      signal: init?.signal ?? AbortSignal.timeout(GMAIL_TIMEOUT_MS),
    });
}

let gmailApiFetch: FetchLike = timedFetch(fetch);

/** Test seam — production never replaces the fetch. */
export function setGmailApiFetch(fetchFn: FetchLike) {
  gmailApiFetch = timedFetch(fetchFn);
}

type SleepFn = (ms: number) => Promise<void>;
let sleepImpl: SleepFn = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Test seam — keeps backoff behavior tests fast without changing semantics. */
export function setGmailSleep(sleep: SleepFn) {
  sleepImpl = sleep;
}

/**
 * Exponential backoff with full jitter for 429/5xx. Retry-After (seconds)
 * overrides the computed delay when the server provides one.
 */
export function gmailBackoffMs(
  attempt: number,
  retryAfterSeconds?: number,
): number {
  if (typeof retryAfterSeconds === "number" && Number.isFinite(retryAfterSeconds)) {
    return Math.min(Math.max(retryAfterSeconds * 1000, 0), 30_000);
  }
  const base = Math.min(400 * 2 ** attempt, 6_000);
  return base + Math.floor(Math.random() * 150);
}

export type GmailCursor =
  | {
      /** Initial 30-day INBOX listing still paging; anchor captured before listing. */
      kind: "fullList";
      anchorHistoryId: string;
      pageToken: string | null;
    }
  | { kind: "history"; startHistoryId: string }
  | {
      /** Incremental history chain interrupted mid-pagination by the round cap. */
      kind: "historyList";
      startHistoryId: string;
      pageToken: string;
    };

export type GmailFetchResult = {
  items: NormalizedMailItem[];
  cursor: GmailCursor;
  truncated: boolean;
  invalidMessages: number;
  /** True when a 404/expired historyId cursor was discarded and rebuilt. */
  rebuiltCursor: boolean;
};

export type GmailProfile = {
  emailAddress: string;
  historyId: string;
};

function apiUrl(path: string): URL {
  return new URL(`${GMAIL_API_ORIGIN}${path}`);
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

async function readApiBody(res: Response): Promise<Record<string, unknown>> {
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function googleErrorReasons(body: Record<string, unknown>): string {
  const error = body.error as Record<string, unknown> | undefined;
  const entries = Array.isArray(error?.errors) ? error.errors : [];
  const reasons = entries
    .map((entry) =>
      entry && typeof entry === "object"
        ? String((entry as Record<string, unknown>).reason ?? "")
        : "",
    )
    .join(" ");
  const message = typeof error?.message === "string" ? error.message : "";
  return `${reasons} ${message}`;
}

function isQuotaText(text: string): boolean {
  return /rateLimitExceeded|userRateLimitExceeded|quotaExceeded|rate limit/i.test(
    text,
  );
}

function apiError(
  res: Response,
  body: Record<string, unknown>,
  retryAfterMs?: number,
): EmailError {
  const text = googleErrorReasons(body);
  if (res.status === 401) {
    return new EmailError(EMAIL_ERROR.REAUTH_REQUIRED);
  }
  if (res.status === 403) {
    return new EmailError(
      isQuotaText(text) ? EMAIL_ERROR.RATE_LIMITED : EMAIL_ERROR.ACCESS_DENIED,
      undefined,
      retryAfterMs,
    );
  }
  if (res.status === 404) {
    return new EmailError(EMAIL_ERROR.SYNC_CURSOR_EXPIRED);
  }
  if (res.status === 429) {
    return new EmailError(EMAIL_ERROR.RATE_LIMITED, undefined, retryAfterMs);
  }
  return new EmailError(
    EMAIL_ERROR.CONNECT_FAILED,
    `Gmail request failed (${res.status})`,
    retryAfterMs,
  );
}

function isRetriable(status: number, body: Record<string, unknown>): boolean {
  if (status === 429 || status >= 500) return true;
  if (status === 403) return isQuotaText(googleErrorReasons(body));
  return false;
}

/**
 * GET a Gmail API endpoint with bounded retry. 429/quota-403/5xx back off
 * with jitter; everything else classifies immediately. This is the ONLY
 * outbound shape the connector uses — there is no write verb.
 */
async function gmailGet(
  url: string,
  accessToken: string,
  fetchFn: FetchLike,
): Promise<Record<string, unknown>> {
  let lastError: EmailError | null = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    let res: Response;
    try {
      res = await fetchFn(url, {
        method: "GET",
        headers: {
          authorization: `Bearer ${accessToken}`,
          accept: "application/json",
        },
      });
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (/timeout|timed?\s*out|abort/i.test(text)) {
        throw new EmailError(EMAIL_ERROR.TIMEOUT);
      }
      // A plain network failure is retriable within the same bounded policy.
      lastError = new EmailError(EMAIL_ERROR.CONNECT_FAILED);
      if (attempt < MAX_RETRIES) {
        await sleepImpl(gmailBackoffMs(attempt));
        continue;
      }
      throw lastError;
    }
    if (res.ok) return readApiBody(res);
    const body = await readApiBody(res);
    const retryAfter = Number(res.headers.get("retry-after"));
    const retryAfterMs = Number.isFinite(retryAfter) ? retryAfter * 1000 : undefined;
    if (isRetriable(res.status, body) && attempt < MAX_RETRIES) {
      await sleepImpl(gmailBackoffMs(attempt, retryAfter));
      continue;
    }
    throw apiError(res, body, retryAfterMs);
  }
  throw lastError ?? new EmailError(EMAIL_ERROR.CONNECT_FAILED);
}

/**
 * messages.get for one ref. A 404 means the message vanished between listing
 * and reading — a valid skip, never a round failure. Other errors propagate.
 */
async function gmailGetMessage(
  id: string,
  accessToken: string,
  fetchFn: FetchLike,
): Promise<Record<string, unknown> | null> {
  const url = apiUrl(`/gmail/v1/users/me/messages/${encodeURIComponent(id)}`);
  url.searchParams.set("format", "full");
  try {
    return await gmailGet(url.toString(), accessToken, fetchFn);
  } catch (error) {
    if (
      error instanceof EmailError &&
      error.code === EMAIL_ERROR.SYNC_CURSOR_EXPIRED
    ) {
      return null;
    }
    throw error;
  }
}

/** Verify identity and mailbox access with a minimal profile read. */
export async function fetchGmailProfile(
  accessToken: string,
  fetchFn: FetchLike = gmailApiFetch,
): Promise<GmailProfile> {
  const url = apiUrl("/gmail/v1/users/me/profile");
  const body = await gmailGet(url.toString(), accessToken, fetchFn);
  const emailRaw = stringValue(body.emailAddress);
  const historyId = stringValue(body.historyId);
  if (!emailRaw || !emailRaw.includes("@") || !historyId) {
    throw new EmailError(
      EMAIL_ERROR.OAUTH_FAILED,
      "Gmail profile did not expose a mailbox address",
    );
  }
  return { emailAddress: emailRaw.trim().toLowerCase(), historyId };
}

/**
 * List user-selectable labels with a GET-only call. System labels are limited
 * to INBOX/SPAM/TRASH; user labels are controlled by their provider IDs.
 */
export async function listGmailLabels(
  accessToken: string,
  fetchFn: FetchLike = gmailApiFetch,
): Promise<EmailFolderDescriptor[]> {
  const url = apiUrl("/gmail/v1/users/me/labels");
  const body = await gmailGet(url.toString(), accessToken, fetchFn);
  const labels = Array.isArray(body.labels) ? body.labels : [];
  const descriptors: EmailFolderDescriptor[] = [];
  for (const entry of labels) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const id = stringValue(record.id);
    const name = stringValue(record.name) ?? id;
    const type = stringValue(record.type);
    if (!id || !name) continue;
    const systemAllowed = id === "INBOX" || id === "SPAM" || id === "TRASH";
    if (type === "system" && !systemAllowed) continue;
    if (type !== "system" && type !== "user") continue;
    descriptors.push({
      key: id,
      displayName: name,
      selectable: true,
      isSystem: type === "system",
      isSpam: id === "SPAM",
      isTrash: id === "TRASH",
    });
  }
  descriptors.sort((a, b) =>
    a.key === "INBOX" ? -1 : b.key === "INBOX" ? 1 : a.displayName.localeCompare(b.displayName),
  );
  return descriptors;
}

function decodeBase64Url(data: string): string {
  const normalized = data.replace(/-/g, "+").replace(/_/g, "/");
  // MIME bodies in modern Gmail traffic are overwhelmingly UTF-8; undecodable
  // legacy charsets degrade to replacement chars here and are then stripped
  // by the sanitizer rather than crashing the round.
  return Buffer.from(normalized, "base64").toString("utf8");
}

type BodyParts = { text?: string; html?: string };

function collectTextParts(
  part: Record<string, unknown>,
  out: BodyParts,
  state: { parts: number },
  depth: number,
): void {
  if (depth > MAX_MIME_DEPTH || state.parts >= MAX_MIME_PARTS) return;
  state.parts++;
  const mimeType =
    typeof part.mimeType === "string" ? part.mimeType.toLowerCase() : "";
  const body = part.body as Record<string, unknown> | undefined;
  const size = typeof body?.size === "number" ? body.size : 0;
  const inline =
    typeof body?.data === "string" && body.data !== "" ? body.data : null;
  // Attachment/externalized parts (attachmentId) are never fetched — the
  // inline data of text parts is the only byte source.
  const externalized = stringValue(body?.attachmentId) !== null;
  if (
    inline &&
    !externalized &&
    size > 0 &&
    size <= MAX_SOURCE_BYTES
  ) {
    if (mimeType.startsWith("text/plain") && out.text === undefined) {
      out.text = decodeBase64Url(inline);
    } else if (mimeType.startsWith("text/html") && out.html === undefined) {
      out.html = decodeBase64Url(inline);
    }
  }
  const parts = Array.isArray(part.parts) ? part.parts : [];
  for (const child of parts) {
    if (state.parts >= MAX_MIME_PARTS) break;
    if (child && typeof child === "object") {
      collectTextParts(child as Record<string, unknown>, out, state, depth + 1);
    }
  }
}

function headerValue(
  headers: Array<Record<string, unknown>>,
  name: string,
): string | null {
  const lowered = name.toLowerCase();
  for (const header of headers) {
    if (
      typeof header.name === "string" &&
      header.name.toLowerCase() === lowered &&
      typeof header.value === "string"
    ) {
      return header.value;
    }
  }
  return null;
}

/** Parse a RFC822 From header into a sanitized address + display name pair. */
export function parseGmailFromHeader(raw: string | null): {
  address: string | null;
  displayName: string | null;
} {
  if (!raw) return { address: null, displayName: null };
  const angle = raw.match(/^(.*?)<([^<>]+)>\s*$/);
  const addressRaw = angle ? angle[2] : raw;
  const displayRaw = angle ? angle[1].replace(/^"|"$/g, "").trim() : "";
  const addressMatch = addressRaw.match(/[^\s@<>]+@[^\s@<>]+/);
  return {
    address: addressMatch
      ? sanitizeUntrustedText(addressMatch[0], 200)
      : null,
    displayName:
      displayRaw !== "" ? sanitizeUntrustedText(displayRaw, 200) : null,
  };
}

/** Normalize one format=full message; returns null for malformed/bodyless mail. */
export function normalizeGmailMessage(
  raw: Record<string, unknown>,
  folderKey = "INBOX",
): NormalizedMailItem | null {
  const id = stringValue(raw.id);
  const internalDateRaw = stringValue(raw.internalDate);
  if (!id || !internalDateRaw) return null;
  const internalMs = Number(internalDateRaw);
  if (!Number.isFinite(internalMs)) return null;
  const receivedAt = new Date(internalMs);
  if (Number.isNaN(receivedAt.getTime())) return null;

  const payload = raw.payload as Record<string, unknown> | undefined;
  if (!payload) return null;
  const headers = Array.isArray(payload.headers)
    ? (payload.headers as Array<Record<string, unknown>>)
    : [];

  const bodies: BodyParts = {};
  collectTextParts(payload, bodies, { parts: 0 }, 0);
  const rawText =
    bodies.text && bodies.text.trim() !== ""
      ? bodies.text
      : bodies.html
        ? htmlToText(bodies.html)
        : "";
  if (rawText.trim() === "") return null;
  const text = bodyTextForModel(rawText);
  if (text.trim() === "") return null;

  const subject = sanitizeSubject(headerValue(headers, "Subject"));
  const from = parseGmailFromHeader(headerValue(headers, "From"));

  return {
    providerMessageId: id,
    folderKey,
    subject,
    fromAddress: from.address,
    fromDisplayName: from.displayName,
    internetMessageId:
      headerValue(headers, "Message-ID") ?? headerValue(headers, "Message-Id"),
    threadKey: stringValue(raw.threadId),
    receivedAt,
    textSnippet: text,
    contentHash: hashContent({ subject, fromAddress: from.address, receivedAt, text }),
  };
}

async function mapWithConcurrency<T, R>(
  values: T[],
  concurrency: number,
  fn: (value: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(values.length);
  let index = 0;
  async function worker() {
    while (index < values.length) {
      const current = index++;
      results[current] = await fn(values[current]);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, () => worker()),
  );
  return results;
}

type RoundOutcome = {
  items: NormalizedMailItem[];
  cursor: GmailCursor;
  truncated: boolean;
  invalidMessages: number;
  processedRefs: number;
};

function normalizeIds(
  refs: unknown,
  requiredLabel: string | null,
): string[] {
  if (!Array.isArray(refs)) return [];
  const ids: string[] = [];
  for (const ref of refs) {
    if (!ref || typeof ref !== "object") continue;
    const record = ref as Record<string, unknown>;
    const id = stringValue(record.id);
    if (!id) continue;
    if (requiredLabel) {
      const labels = Array.isArray(record.labelIds) ? record.labelIds : [];
      if (!labels.includes(requiredLabel)) continue;
    }
    ids.push(id);
  }
  return ids;
}

async function fetchAndNormalize(input: {
  ids: string[];
  accessToken: string;
  folderKey: string;
  fetchFn: FetchLike;
}): Promise<{ items: NormalizedMailItem[]; invalid: number }> {
  const items: NormalizedMailItem[] = [];
  let invalid = 0;
  // Non-404 fetch failures abort the round rather than silently dropping
  // mail: the cursor is only committed after a clean round, so a transient
  // failure never permanently skips a message. Each worker captures its own
  // error so a failing message cannot strand sibling work as unhandled
  // rejections.
  let firstError: unknown = null;
  // Low concurrency (2) by design: Gmail quota is per-user and a manual round
  // must never turn into a messages.get storm.
  const normalized = await mapWithConcurrency(input.ids, GET_CONCURRENCY, async (id) => {
    if (firstError) return { kind: "skipped" as const };
    let raw: Record<string, unknown> | null;
    try {
      raw = await gmailGetMessage(id, input.accessToken, input.fetchFn);
    } catch (error) {
      firstError ??= error;
      return { kind: "skipped" as const };
    }
    if (!raw) return { kind: "skipped" as const };
    try {
      const item = normalizeGmailMessage(raw, input.folderKey);
      return item
        ? { kind: "item" as const, item }
        : { kind: "invalid" as const };
    } catch {
      return { kind: "invalid" as const };
    }
  });
  if (firstError) throw firstError;
  for (const entry of normalized) {
    if (entry.kind === "item") items.push(entry.item);
    else if (entry.kind === "invalid") invalid++;
  }
  return { items, invalid };
}

/** Initial 30-day INBOX listing, paged, with the round-cap resume contract. */
async function fetchFullListRound(input: {
  accessToken: string;
  cursor: Extract<GmailCursor, { kind: "fullList" }> | null;
  folderKey: string;
  fetchFn: FetchLike;
  maxRefs: number;
}): Promise<RoundOutcome> {
  let anchorHistoryId: string;
  let pageToken: string | null;
  if (input.cursor) {
    anchorHistoryId = input.cursor.anchorHistoryId;
    pageToken = input.cursor.pageToken;
  } else {
    // Anchor before listing: mail arriving mid-list is caught by the next
    // history round, so the chain has no gaps (dedupe absorbs the overlap).
    const profile = await fetchGmailProfile(input.accessToken, input.fetchFn);
    anchorHistoryId = profile.historyId;
    pageToken = null;
  }

  const windowEpochSeconds = Math.floor(
    (Date.now() - EMAIL_SYNC_POLICY.INITIAL_WINDOW_DAYS * 86_400_000) / 1000,
  );
  const items: NormalizedMailItem[] = [];
  let invalidMessages = 0;
  let processedRefs = 0;

  while (true) {
    const url = apiUrl("/gmail/v1/users/me/messages");
    url.searchParams.set("labelIds", input.folderKey);
    url.searchParams.set("maxResults", String(GMAIL_PAGE_SIZE));
    url.searchParams.set("q", `after:${windowEpochSeconds}`);
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const body = await gmailGet(url.toString(), input.accessToken, input.fetchFn);
    const ids = normalizeIds(body.messages, null);
    if (processedRefs + ids.length > input.maxRefs) {
      // Stop BEFORE this unprocessed page; the request token for it is still
      // in pageToken, so the next round resumes exactly here.
      return {
        items,
        cursor: { kind: "fullList", anchorHistoryId, pageToken },
        truncated: true,
        invalidMessages,
        processedRefs,
      };
    }
    processedRefs += ids.length;
    const round = await fetchAndNormalize({
      ids,
      accessToken: input.accessToken,
      folderKey: input.folderKey,
      fetchFn: input.fetchFn,
    });
    items.push(...round.items);
    invalidMessages += round.invalid;

    const next = stringValue(body.nextPageToken);
    if (!next) {
      return {
        items,
        cursor: { kind: "history", startHistoryId: anchorHistoryId },
        truncated: false,
        invalidMessages,
        processedRefs,
      };
    }
    pageToken = next;
  }
}

/** Incremental history.list chain; 404 startHistoryId surfaces as cursor-expired. */
async function fetchHistoryRound(input: {
  accessToken: string;
  cursor: Extract<GmailCursor, { kind: "history" | "historyList" }>;
  folderKey: string;
  fetchFn: FetchLike;
  maxRefs: number;
}): Promise<RoundOutcome> {
  const startHistoryId = input.cursor.startHistoryId;
  let pageToken: string | null =
    input.cursor.kind === "historyList" ? input.cursor.pageToken : null;
  const seen = new Set<string>();
  const items: NormalizedMailItem[] = [];
  let invalidMessages = 0;
  let processedRefs = 0;
  let latestHistoryId: string | null = null;

  while (true) {
    const url = apiUrl("/gmail/v1/users/me/history");
    url.searchParams.set("startHistoryId", startHistoryId);
    url.searchParams.append("historyTypes", "messageAdded");
    url.searchParams.append("historyTypes", "labelAdded");
    url.searchParams.set("labelId", input.folderKey);
    url.searchParams.set("maxResults", String(GMAIL_PAGE_SIZE));
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const body = await gmailGet(url.toString(), input.accessToken, input.fetchFn);
    const responseHistoryId = stringValue(body.historyId);
    if (!responseHistoryId) {
      throw new EmailError(
        EMAIL_ERROR.CONNECT_FAILED,
        "Gmail history response missing historyId",
      );
    }
    latestHistoryId = responseHistoryId;

    const ids: string[] = [];
    const records = Array.isArray(body.history) ? body.history : [];
    for (const record of records) {
      if (!record || typeof record !== "object") continue;
      const entry = record as Record<string, unknown>;
      for (const key of ["messagesAdded", "labelAdded"] as const) {
        const group = Array.isArray(entry[key]) ? entry[key] : [];
        for (const wrapper of group) {
          const message =
            wrapper && typeof wrapper === "object"
              ? (wrapper as Record<string, unknown>).message
              : null;
          if (!message || typeof message !== "object") continue;
          for (const id of normalizeIds([message], input.folderKey)) {
            if (!seen.has(id)) {
              seen.add(id);
              ids.push(id);
            }
          }
        }
      }
    }

    if (processedRefs + ids.length > input.maxRefs) {
      // Resume at this same unprocessed page; startHistoryId must NOT advance
      // or the records in it would be skipped permanently.
      if (!pageToken) {
        // The very first page alone already exceeds the cap. maxResults is
        // 100 and caps are >= that in practice, but fail closed rather than
        // silently dropping records if a tiny cap is configured.
        throw new EmailError(
          EMAIL_ERROR.CONNECT_FAILED,
          "Gmail history page exceeds sync cap",
        );
      }
      return {
        items,
        cursor: { kind: "historyList", startHistoryId, pageToken },
        truncated: true,
        invalidMessages,
        processedRefs,
      };
    }
    processedRefs += ids.length;
    const round = await fetchAndNormalize({
      ids,
      accessToken: input.accessToken,
      folderKey: input.folderKey,
      fetchFn: input.fetchFn,
    });
    items.push(...round.items);
    invalidMessages += round.invalid;

    const next = stringValue(body.nextPageToken);
    if (!next) {
      return {
        items,
        cursor: { kind: "history", startHistoryId: latestHistoryId },
        truncated: false,
        invalidMessages,
        processedRefs,
      };
    }
    pageToken = next;
  }
}

async function fetchRound(input: {
  accessToken: string;
  cursor: GmailCursor | null;
  folderKey: string;
  fetchFn: FetchLike;
  maxRefs: number;
}): Promise<RoundOutcome> {
  if (!input.cursor || input.cursor.kind === "fullList") {
    return fetchFullListRound({
      accessToken: input.accessToken,
      cursor: input.cursor,
      folderKey: input.folderKey,
      fetchFn: input.fetchFn,
      maxRefs: input.maxRefs,
    });
  }
  return fetchHistoryRound({
    accessToken: input.accessToken,
    cursor: input.cursor,
    folderKey: input.folderKey,
    fetchFn: input.fetchFn,
    maxRefs: input.maxRefs,
  });
}

/**
 * Fetch one bounded manual round. An expired startHistoryId (404) is
 * discarded once and the initial 30-day window is rebuilt; scan rows remain
 * content-deduped, so the rebuild does not duplicate proposals or model spend.
 */
export async function fetchGmailMessages(input: {
  accessToken: string;
  cursor: GmailCursor | null;
  folderKey?: string;
  fetchFn?: FetchLike;
  maxRefs?: number;
}): Promise<GmailFetchResult> {
  const fetchFn = input.fetchFn ?? gmailApiFetch;
  const maxRefs = input.maxRefs ?? EMAIL_SYNC_POLICY.MAX_MESSAGES_PER_ROUND;
  try {
    const result = await fetchRound({
      accessToken: input.accessToken,
      cursor: input.cursor,
      folderKey: input.folderKey ?? "INBOX",
      fetchFn,
      maxRefs,
    });
    return { ...result, rebuiltCursor: false };
  } catch (error) {
    if (
      input.cursor &&
      error instanceof EmailError &&
      error.code === EMAIL_ERROR.SYNC_CURSOR_EXPIRED
    ) {
      const rebuilt = await fetchRound({
        accessToken: input.accessToken,
        cursor: null,
        folderKey: input.folderKey ?? "INBOX",
        fetchFn,
        maxRefs,
      });
      return { ...rebuilt, rebuiltCursor: true };
    }
    throw error;
  }
}

export type GmailConnectionCredentialRow = {
  id: string;
  status: string;
  revision: number;
  encryptedCredential: string | null;
  credentialIv: string | null;
};

function isGmailBundle(bundle: unknown): bundle is GoogleCredentialBundle {
  return (
    !!bundle &&
    typeof bundle === "object" &&
    (bundle as GoogleCredentialBundle).v === 1 &&
    (bundle as GoogleCredentialBundle).kind === "GOOGLE_OAUTH" &&
    typeof (bundle as GoogleCredentialBundle).accessToken === "string" &&
    typeof (bundle as GoogleCredentialBundle).clientId === "string"
  );
}

export type GmailAccessTokenResolution = {
  accessToken: string;
  /** Connection revision after any legitimate token-refresh CAS. */
  revision: number;
};

const refreshLocks = new Map<string, Promise<GmailAccessTokenResolution>>();

async function markGmailReauthRequired(
  db: Db,
  row: GmailConnectionCredentialRow,
): Promise<void> {
  await db.emailConnection.updateMany({
    where: {
      id: row.id,
      status: "CONNECTED",
      revision: row.revision,
      encryptedCredential: row.encryptedCredential,
    },
    data: {
      status: "REAUTH_REQUIRED",
      encryptedCredential: null,
      credentialIv: null,
      lastError: EMAIL_ERROR.REAUTH_REQUIRED,
      revision: { increment: 1 },
    },
  });
}

/**
 * Resolve a usable Google access token. Expired bundles are refreshed
 * single-flight per connection and the rotated bundle is resealed only with a
 * revision+credential CAS: a disconnect or newer OAuth flow can never be
 * overwritten by a late refresh response.
 */
export async function resolveGmailAccessTokenDetailed(input: {
  connection: GmailConnectionCredentialRow;
  db: Db;
}): Promise<GmailAccessTokenResolution> {
  const { connection, db } = input;
  if (connection.status !== "CONNECTED") {
    throw new EmailError(EMAIL_ERROR.NOT_CONNECTED);
  }
  const bundle = await loadCredential(connection);
  if (!bundle || !isGmailBundle(bundle)) {
    throw new EmailError(EMAIL_ERROR.SECRET_UNREADABLE);
  }
  const expired =
    bundle.expiresAt === undefined ||
    bundle.expiresAt - Date.now() < GMAIL_TOKEN_REFRESH_LEEWAY_MS;
  if (!expired) {
    return { accessToken: bundle.accessToken, revision: connection.revision };
  }
  if (!bundle.refreshToken) {
    await markGmailReauthRequired(db, connection);
    throw new EmailError(EMAIL_ERROR.REAUTH_REQUIRED);
  }

  const inFlight = refreshLocks.get(connection.id);
  if (inFlight) return inFlight;
  const refresh = (async () => {
    try {
      const tokens = await refreshGmailTokens({
        refreshToken: bundle.refreshToken!,
        clientId: bundle.clientId,
      });
      const next: GoogleCredentialBundle = {
        v: 1,
        kind: "GOOGLE_OAUTH",
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken ?? bundle.refreshToken,
        expiresAt: tokens.expiresAt,
        scope: tokens.scope ?? bundle.scope,
        clientId: bundle.clientId,
      };
      const sealed = await sealCredential(next);
      const saved = await db.emailConnection.updateMany({
        where: {
          id: connection.id,
          status: "CONNECTED",
          revision: connection.revision,
          encryptedCredential: connection.encryptedCredential,
        },
        data: {
          encryptedCredential: sealed.encryptedCredential,
          credentialIv: sealed.credentialIv,
          lastError: null,
          revision: { increment: 1 },
        },
      });
      if (saved.count !== 1) throw new EmailError(EMAIL_ERROR.NOT_CONNECTED);
      return {
        accessToken: next.accessToken,
        revision: connection.revision + 1,
      };
    } catch (error) {
      if (error instanceof EmailError && error.code === EMAIL_ERROR.REAUTH_REQUIRED) {
        await markGmailReauthRequired(db, connection);
      }
      throw error;
    } finally {
      refreshLocks.delete(connection.id);
    }
  })();
  refreshLocks.set(connection.id, refresh);
  return refresh;
}

/** Convenience resolver for callers that only need the bearer token. */
export async function resolveGmailAccessToken(input: {
  connection: GmailConnectionCredentialRow;
  db: Db;
}): Promise<string> {
  return (await resolveGmailAccessTokenDetailed(input)).accessToken;
}
