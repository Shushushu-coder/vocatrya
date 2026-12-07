import "server-only";

/**
 * Outlook / Microsoft Graph connector for EXT-EMAIL S2. Read-only by
 * construction: every Graph call in this module is a GET; there is no mail
 * write, send, move, delete, flag, or attachment-download path.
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
  OUTLOOK_TOKEN_REFRESH_LEEWAY_MS,
  isOutlookAdminConsentText,
  refreshOutlookTokens,
} from "./outlookOAuth";
import { loadCredential, sealCredential, type OutlookCredentialBundle } from "./store";
import {
  EMAIL_ERROR,
  EMAIL_SYNC_POLICY,
  EmailError,
  type EmailFolderDescriptor,
  type NormalizedMailItem,
} from "./types";

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;
type Db = Pick<PrismaClient, "emailConnection">;

const GRAPH_ORIGIN = "https://graph.microsoft.com";
const GRAPH_ME_PATH = "/v1.0/me";
const GRAPH_TIMEOUT_MS = 30_000;
const GRAPH_PAGE_SIZE = 50;
const MAX_SOURCE_CHARS = 1_000_000;
const MESSAGE_SELECT = [
  "id",
  "subject",
  "from",
  "receivedDateTime",
  "body",
  "hasAttachments",
  "internetMessageId",
  "conversationId",
].join(",");

function timedFetch(fetchFn: FetchLike): FetchLike {
  return (input, init) =>
    fetchFn(input, {
      ...init,
      signal: init?.signal ?? AbortSignal.timeout(GRAPH_TIMEOUT_MS),
    });
}

let outlookGraphFetch: FetchLike = timedFetch(fetch);

/** Test seam — production never replaces the fetch. */
export function setOutlookGraphFetch(fetchFn: FetchLike) {
  outlookGraphFetch = timedFetch(fetchFn);
}

export type OutlookCursor = {
  kind: "nextLink" | "deltaLink";
  /** Opaque Microsoft URL. It is validated before use but never interpreted. */
  url: string;
};

export type OutlookFetchResult = {
  items: NormalizedMailItem[];
  cursor: OutlookCursor;
  truncated: boolean;
  invalidMessages: number;
  /** True when a 410/syncStateNotFound cursor was discarded and rebuilt. */
  rebuiltCursor: boolean;
};

export type OutlookProfile = {
  providerAccountId: string;
  accountEmail: string;
  displayName: string | null;
};

function graphUrl(path: string): URL {
  return new URL(`${GRAPH_ORIGIN}${path}`);
}

const OUTLOOK_WELL_KNOWN_FOLDERS: Record<string, string> = {
  INBOX: "inbox",
  JUNKEMAIL: "junkemail",
  DELETEDITEMS: "deleteditems",
  ARCHIVE: "archive",
};

function outlookFolderPathSegment(folderKey: string): string {
  const wellKnown = OUTLOOK_WELL_KNOWN_FOLDERS[folderKey.toUpperCase()];
  return wellKnown ?? encodeURIComponent(folderKey);
}

/** Initial 30-day window for one validated folder, with provider-side field trimming. */
export function initialOutlookDeltaUrl(
  now = new Date(),
  folderKey = "INBOX",
): string {
  const url = graphUrl(
    `/v1.0/me/mailFolders/${outlookFolderPathSegment(folderKey)}/messages/delta`,
  );
  const windowStart = new Date(
    now.getTime() - EMAIL_SYNC_POLICY.INITIAL_WINDOW_DAYS * 86_400_000,
  );
  url.searchParams.set("$select", MESSAGE_SELECT);
  url.searchParams.set(
    "$filter",
    `receivedDateTime ge ${windowStart.toISOString()}`,
  );
  return url.toString();
}

/**
 * Delta/next links are opaque, but they must still point back at the fixed
 * Graph Inbox delta collection. This prevents a corrupted local cursor from
 * turning the connector into an SSRF primitive.
 */
function validateGraphDeltaLink(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.origin !== GRAPH_ORIGIN || url.username || url.password) {
    return null;
  }
  // Graph canonicalizes continuation links as either
  // /me/mailFolders/inbox/messages/delta or
  // /me/mailfolders('<opaque-folder-id>')/messages/delta. The folder segment
  // is opaque, but the shape still confines the URL to the per-folder mail
  // delta endpoint on graph.microsoft.com.
  const parts = url.pathname.split("/");
  const prefixValid =
    parts[1]?.toLowerCase() === "v1.0" && parts[2]?.toLowerCase() === "me";
  const slashShape =
    parts.length === 7 &&
    parts[3].toLowerCase() === "mailfolders" &&
    parts[4] !== "" &&
    parts[5].toLowerCase() === "messages" &&
    parts[6].toLowerCase() === "delta";
  const canonicalFolder = parts[3]?.toLowerCase() ?? "";
  const canonicalShape =
    parts.length === 6 &&
    canonicalFolder.startsWith("mailfolders(") &&
    canonicalFolder.endsWith(")") &&
    canonicalFolder.length > "mailfolders()".length &&
    parts[4].toLowerCase() === "messages" &&
    parts[5].toLowerCase() === "delta";
  return prefixValid && (slashShape || canonicalShape) ? url.toString() : null;
}

async function readGraphBody(res: Response): Promise<Record<string, unknown>> {
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function graphError(res: Response, body: Record<string, unknown>): EmailError {
  const graphError = body.error as Record<string, unknown> | undefined;
  const code = typeof graphError?.code === "string" ? graphError.code : "";
  const message =
    typeof graphError?.message === "string" ? graphError.message : "";
  const text = `${code} ${message}`;
  if (res.status === 410 || /syncStateNotFound/i.test(code)) {
    return new EmailError(EMAIL_ERROR.SYNC_CURSOR_EXPIRED);
  }
  if (res.status === 401) {
    return new EmailError(EMAIL_ERROR.REAUTH_REQUIRED);
  }
  if (res.status === 403) {
    return new EmailError(
      isOutlookAdminConsentText(text)
        ? EMAIL_ERROR.OAUTH_ADMIN_CONSENT_REQUIRED
        : EMAIL_ERROR.ACCESS_DENIED,
    );
  }
  if (res.status === 429) {
    const retryAfter = Number(res.headers.get("retry-after"));
    return new EmailError(
      EMAIL_ERROR.RATE_LIMITED,
      undefined,
      Number.isFinite(retryAfter) ? retryAfter * 1000 : undefined,
    );
  }
  return new EmailError(EMAIL_ERROR.CONNECT_FAILED, `Graph request failed (${res.status})`);
}

async function graphGet(
  url: string,
  accessToken: string,
  fetchFn: FetchLike,
): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetchFn(url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: "application/json",
        prefer: `odata.maxpagesize=${GRAPH_PAGE_SIZE}`,
      },
    });
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    throw new EmailError(
      /timeout|timed?\s*out|abort/i.test(text)
        ? EMAIL_ERROR.TIMEOUT
        : EMAIL_ERROR.CONNECT_FAILED,
    );
  }
  const body = await readGraphBody(res);
  if (!res.ok) throw graphError(res, body);
  return body;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/** Normalize one Graph message; throws only for malformed message shape. */
export function normalizeOutlookMessage(
  raw: Record<string, unknown>,
  folderKey = "INBOX",
): NormalizedMailItem | null {
  const id = stringValue(raw.id);
  const receivedRaw = stringValue(raw.receivedDateTime);
  if (!id || !receivedRaw) return null;
  const receivedAt = new Date(receivedRaw);
  if (Number.isNaN(receivedAt.getTime())) return null;

  const body = raw.body as Record<string, unknown> | undefined;
  const content = typeof body?.content === "string" ? body.content : "";
  if (content.trim() === "") return null;
  const bounded = content.slice(0, MAX_SOURCE_CHARS);
  const contentType =
    typeof body?.contentType === "string"
      ? body.contentType.toLowerCase()
      : "html";
  const rawText = contentType === "text" ? bounded : htmlToText(bounded);
  const text = bodyTextForModel(rawText);
  if (text.trim() === "") return null;

  const subject = sanitizeSubject(stringValue(raw.subject));
  const from = raw.from as Record<string, unknown> | undefined;
  const emailAddress = from?.emailAddress as Record<string, unknown> | undefined;
  const fromAddressRaw = stringValue(emailAddress?.address);
  const fromDisplayRaw = stringValue(emailAddress?.name);
  const fromAddress = fromAddressRaw
    ? sanitizeUntrustedText(fromAddressRaw, 200)
    : null;
  const fromDisplayName = fromDisplayRaw
    ? sanitizeUntrustedText(fromDisplayRaw, 200)
    : null;

  return {
    providerMessageId: id,
    folderKey,
    subject,
    fromAddress,
    fromDisplayName,
    internetMessageId: stringValue(raw.internetMessageId),
    threadKey: stringValue(raw.conversationId),
    receivedAt,
    textSnippet: text,
    contentHash: hashContent({ subject, fromAddress, receivedAt, text }),
  };
}

type DeltaPageOutcome = {
  items: NormalizedMailItem[];
  cursor: OutlookCursor;
  truncated: boolean;
  invalidMessages: number;
  processedRefs: number;
};

async function fetchDeltaPages(input: {
  accessToken: string;
  cursor: OutlookCursor | null;
  folderKey: string;
  fetchFn: FetchLike;
  maxRefs: number;
}): Promise<DeltaPageOutcome> {
  let url = input.cursor
    ? validateGraphDeltaLink(input.cursor.url)
    : initialOutlookDeltaUrl(new Date(), input.folderKey);
  if (!url) throw new EmailError(EMAIL_ERROR.SYNC_CURSOR_EXPIRED);

  const items: NormalizedMailItem[] = [];
  let processedRefs = 0;
  let invalidMessages = 0;

  while (true) {
    const body = await graphGet(url, input.accessToken, input.fetchFn);
    const value = Array.isArray(body.value) ? body.value : [];
    if (processedRefs + value.length > input.maxRefs) {
      // The Prefer header bounds pages at 50 and 500 is an exact multiple.
      // A server response larger than that contract is treated as invalid
      // rather than silently dropping the unprocessed tail of a page.
      throw new EmailError(EMAIL_ERROR.CONNECT_FAILED, "Graph page exceeds sync cap");
    }

    for (const entry of value) {
      processedRefs++;
      if (!entry || typeof entry !== "object") {
        invalidMessages++;
        continue;
      }
      const record = entry as Record<string, unknown>;
      if (record["@removed"] || record.isDeleted === true) continue;
      try {
        const normalized = normalizeOutlookMessage(record, input.folderKey);
        if (normalized) {
          items.push(normalized);
        } else {
          const body = record.body as Record<string, unknown> | undefined;
          const hasBody =
            typeof body?.content === "string" && body.content.trim() !== "";
          // Bodyless mail is a valid skip, not a parse failure. Malformed
          // non-empty messages are counted so the round reports degradation.
          if (hasBody) invalidMessages++;
        }
      } catch {
        invalidMessages++;
      }
    }

    const deltaLink = stringValue(body["@odata.deltaLink"]);
    if (deltaLink) {
      const validDelta = validateGraphDeltaLink(deltaLink);
      if (!validDelta) throw new EmailError(EMAIL_ERROR.SYNC_CURSOR_EXPIRED);
      return {
        items,
        cursor: { kind: "deltaLink", url: validDelta },
        truncated: false,
        invalidMessages,
        processedRefs,
      };
    }

    const nextLink = stringValue(body["@odata.nextLink"]);
    if (!nextLink) {
      throw new EmailError(EMAIL_ERROR.CONNECT_FAILED, "Graph delta page missing continuation");
    }
    const validNext = validateGraphDeltaLink(nextLink);
    if (!validNext) throw new EmailError(EMAIL_ERROR.SYNC_CURSOR_EXPIRED);
    if (processedRefs >= input.maxRefs) {
      return {
        items,
        cursor: { kind: "nextLink", url: validNext },
        truncated: true,
        invalidMessages,
        processedRefs,
      };
    }
    url = validNext;
  }
}

/**
 * Fetch one bounded manual round. A stale delta token (410/syncStateNotFound)
 * is discarded once and the initial 30-day window is rebuilt; scan rows remain
 * content-deduped, so the rebuild does not duplicate proposals or model spend.
 */
export async function fetchOutlookMessages(input: {
  accessToken: string;
  cursor: OutlookCursor | null;
  folderKey?: string;
  fetchFn?: FetchLike;
  maxRefs?: number;
}): Promise<OutlookFetchResult> {
  const fetchFn = input.fetchFn ?? outlookGraphFetch;
  const maxRefs = input.maxRefs ?? EMAIL_SYNC_POLICY.MAX_MESSAGES_PER_ROUND;
  try {
    const result = await fetchDeltaPages({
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
      const rebuilt = await fetchDeltaPages({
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

function validateGraphFolderCollectionLink(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (
      url.origin !== GRAPH_ORIGIN ||
      url.username ||
      url.password ||
      !url.pathname.toLowerCase().startsWith("/v1.0/me/mailfolders")
    ) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

function outlookFolderFlags(displayName: string): { isSpam: boolean; isTrash: boolean } {
  const lower = displayName.toLowerCase();
  return {
    isSpam: /junk|spam|垃圾邮件/.test(lower),
    isTrash: /deleted|trash|已删除|回收站/.test(lower),
  };
}

/** List provider-controlled mail folders with GET-only calls (depth/cnt bounded). */
export async function listOutlookFolders(
  accessToken: string,
  fetchFn: FetchLike = outlookGraphFetch,
): Promise<EmailFolderDescriptor[]> {
  const descriptors: EmailFolderDescriptor[] = [
    {
      key: "INBOX",
      displayName: "Inbox",
      selectable: true,
      isSystem: true,
      isSpam: false,
      isTrash: false,
    },
  ];
  const seen = new Set(["INBOX"]);
  let count = 0;

  const readPage = async (url: string) => {
    const body = await graphGet(url, accessToken, fetchFn);
    const value = Array.isArray(body.value) ? body.value : [];
    const next = stringValue(body["@odata.nextLink"]);
    return { value, next: next ? validateGraphFolderCollectionLink(next) : null };
  };
  const folderUrl = (path: string) => {
    const url = graphUrl(path);
    url.searchParams.set("$select", "id,displayName,parentFolderId");
    url.searchParams.set("$top", "50");
    return url.toString();
  };

  const visit = async (path: string, depth: number): Promise<void> => {
    if (depth > 3 || count >= 100) return;
    let url: string | null = folderUrl(path);
    while (url && count < 100) {
      const page = await readPage(url);
      for (const entry of page.value) {
        if (!entry || typeof entry !== "object" || count >= 100) continue;
        const record = entry as Record<string, unknown>;
        const id = stringValue(record.id);
        const displayName = stringValue(record.displayName);
        if (!id || !displayName || seen.has(id)) continue;
        // The synthetic INBOX alias above is the stable selection key for the
        // legacy default. Skip the provider's duplicate representation of it.
        if (displayName.toLowerCase() === "inbox") continue;
        seen.add(id);
        count++;
        const flags = outlookFolderFlags(displayName);
        descriptors.push({
          key: id,
          displayName,
          selectable: true,
          isSystem: depth === 0,
          ...flags,
        });
        await visit(
          `/v1.0/me/mailFolders/${encodeURIComponent(id)}/childFolders`,
          depth + 1,
        );
      }
      url = page.next;
    }
  };

  await visit("/v1.0/me/mailFolders", 0);
  return descriptors;
}

/** Verify identity and mailbox access with a minimal /me read. */
export async function fetchOutlookProfile(
  accessToken: string,
  fetchFn: FetchLike = outlookGraphFetch,
): Promise<OutlookProfile> {
  const url = graphUrl(GRAPH_ME_PATH);
  url.searchParams.set("$select", "id,displayName,mail,userPrincipalName");
  const body = await graphGet(url.toString(), accessToken, fetchFn);
  const providerAccountId = stringValue(body.id);
  const emailRaw =
    stringValue(body.mail) ?? stringValue(body.userPrincipalName);
  if (!providerAccountId || !emailRaw || !emailRaw.includes("@")) {
    throw new EmailError(
      EMAIL_ERROR.OAUTH_FAILED,
      "Microsoft profile did not expose a mailbox address",
    );
  }
  return {
    providerAccountId,
    accountEmail: emailRaw.trim().toLowerCase(),
    displayName: stringValue(body.displayName),
  };
}

export type OutlookConnectionCredentialRow = {
  id: string;
  status: string;
  revision: number;
  encryptedCredential: string | null;
  credentialIv: string | null;
};

function isOutlookBundle(
  bundle: unknown,
): bundle is OutlookCredentialBundle {
  return (
    !!bundle &&
    typeof bundle === "object" &&
    (bundle as OutlookCredentialBundle).v === 1 &&
    (bundle as OutlookCredentialBundle).kind === "MICROSOFT_OAUTH" &&
    typeof (bundle as OutlookCredentialBundle).accessToken === "string" &&
    typeof (bundle as OutlookCredentialBundle).clientId === "string"
  );
}

export type OutlookAccessTokenResolution = {
  accessToken: string;
  /** Connection revision after any legitimate token-refresh CAS. */
  revision: number;
};

const refreshLocks = new Map<string, Promise<OutlookAccessTokenResolution>>();

async function markOutlookReauthRequired(
  db: Db,
  row: OutlookConnectionCredentialRow,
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
 * Resolve a usable Microsoft access token. Expired bundles are refreshed
 * single-flight per connection and the rotated bundle is resealed only with a
 * revision+credential CAS: a disconnect or newer OAuth flow can never be
 * overwritten by a late refresh response.
 */
export async function resolveOutlookAccessTokenDetailed(input: {
  connection: OutlookConnectionCredentialRow;
  db: Db;
}): Promise<OutlookAccessTokenResolution> {
  const { connection, db } = input;
  if (connection.status !== "CONNECTED") {
    throw new EmailError(EMAIL_ERROR.NOT_CONNECTED);
  }
  const bundle = await loadCredential(connection);
  if (!bundle || !isOutlookBundle(bundle)) {
    throw new EmailError(EMAIL_ERROR.SECRET_UNREADABLE);
  }
  const expired =
    bundle.expiresAt === undefined ||
    bundle.expiresAt - Date.now() < OUTLOOK_TOKEN_REFRESH_LEEWAY_MS;
  if (!expired) {
    return { accessToken: bundle.accessToken, revision: connection.revision };
  }
  if (!bundle.refreshToken) {
    await markOutlookReauthRequired(db, connection);
    throw new EmailError(EMAIL_ERROR.REAUTH_REQUIRED);
  }

  const inFlight = refreshLocks.get(connection.id);
  if (inFlight) return inFlight;
  const refresh = (async () => {
    try {
      const tokens = await refreshOutlookTokens({
        refreshToken: bundle.refreshToken!,
        clientId: bundle.clientId,
      });
      const next: OutlookCredentialBundle = {
        v: 1,
        kind: "MICROSOFT_OAUTH",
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
        await markOutlookReauthRequired(db, connection);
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
export async function resolveOutlookAccessToken(input: {
  connection: OutlookConnectionCredentialRow;
  db: Db;
}): Promise<string> {
  return (await resolveOutlookAccessTokenDetailed(input)).accessToken;
}
