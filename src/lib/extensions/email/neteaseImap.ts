import "server-only";

/**
 * NetEase IMAP connector (S1). Read-only by construction:
 * - the mailbox is opened with EXAMINE (readOnly) so the server cannot
 *   mutate flags regardless of fetch shape — we never mark read/archive/delete;
 * - attachments are never downloaded (envelope.size gates the body fetch);
 * - raw MIME exists only transiently in memory for parsing and is never
 *   persisted — the pipeline receives NormalizedMailItem only.
 */
import { ImapFlow } from "imapflow";
import PostalMime from "postal-mime";
import {
  EMAIL_ERROR,
  EMAIL_SYNC_POLICY,
  EmailError,
  type EmailFolderDescriptor,
  type NormalizedMailItem,
} from "./types";
import type { NeteaseCredentialBundle } from "./store";
import {
  bodyTextForModel,
  hashContent,
  htmlToText,
  sanitizeSubject,
  sanitizeUntrustedText,
} from "./sanitize";

/** Per-suffix official IMAP hostnames (no arbitrary host input — D3). */
const NETEASE_HOSTS: Record<string, string> = {
  "163.com": "imap.163.com",
  "126.com": "imap.126.com",
  "yeah.net": "imap.yeah.net",
};
const NETEASE_PORT = 993;

/** Bodies larger than this are not fetched (attachment-heavy mail). */
const MAX_SOURCE_BYTES = 1_000_000;

export function resolveNeteaseHost(
  accountEmail: string,
): { host: string; port: number } {
  const domain = accountEmail.split("@")[1]?.toLowerCase().trim();
  const host = domain ? NETEASE_HOSTS[domain] : undefined;
  if (!host) {
    throw new EmailError(EMAIL_ERROR.UNSUPPORTED_MAILBOX);
  }
  return { host, port: NETEASE_PORT };
}

function buildClient(
  bundle: NeteaseCredentialBundle,
  accountEmail: string,
): ImapFlow {
  return new ImapFlow({
    host: bundle.host,
    port: bundle.port,
    secure: true,
    auth: { user: accountEmail, pass: bundle.authCode },
    logger: false,
    // An auth failure must surface fast; the mailbox scan itself is bounded
    // by the message cap.
    socketTimeout: 30_000,
    greetingTimeout: 15_000,
  });
}

function classifyConnectError(error: unknown): EmailError {
  const text =
    error instanceof Error ? `${error.message} ${error.name}` : String(error);
  if (/authentication|invalid credentials|authfailed|login/i.test(text)) {
    return new EmailError(EMAIL_ERROR.AUTH_CODE_INVALID);
  }
  if (/timed?\s*out|timeout|ETIMEDOUT/i.test(text)) {
    return new EmailError(EMAIL_ERROR.TIMEOUT);
  }
  return new EmailError(EMAIL_ERROR.CONNECT_FAILED);
}

/**
 * Verify credentials with a connect + logout round trip. Throws EmailError
 * with a classified code on failure.
 */
export async function verifyNeteaseCredentials(
  accountEmail: string,
  authCode: string,
): Promise<{ host: string; port: number }> {
  const { host, port } = resolveNeteaseHost(accountEmail);
  const client = buildClient(
    { v: 1, kind: "NETEASE_AUTH_CODE", authCode, host, port },
    accountEmail,
  );
  try {
    await client.connect();
  } catch (error) {
    throw classifyConnectError(error);
  } finally {
    try {
      await client.logout();
    } catch {
      // Logout failure after a verdict is irrelevant.
    }
  }
  return { host, port };
}

function neteaseFolderFlags(input: {
  path: string;
  specialUse?: string;
}): { isSpam: boolean; isTrash: boolean } {
  const text = `${input.specialUse ?? ""} ${input.path}`.toLowerCase();
  return {
    isSpam: /\\junk|spam|junk|垃圾邮件/.test(text),
    isTrash: /\\trash|trash|deleted|已删除|回收站/.test(text),
  };
}

/** LIST is metadata-only and mutates no mailbox state; \Noselect nodes are hidden. */
export async function listNeteaseFolders(
  bundle: NeteaseCredentialBundle,
  accountEmail: string,
): Promise<EmailFolderDescriptor[]> {
  const client = buildClient(bundle, accountEmail);
  try {
    await client.connect();
    const boxes = await client.list();
    return boxes
      .filter((box) => box.listed && !box.flags.has("\\Noselect"))
      .map((box) => {
        const flags = neteaseFolderFlags({
          path: box.path,
          specialUse: box.specialUse,
        });
        return {
          key: box.path,
          displayName: box.path === "INBOX" ? "INBOX" : box.path.split(box.delimiter).join(" / "),
          selectable: true,
          isSystem: box.path.toUpperCase() === "INBOX" || Boolean(box.specialUse),
          ...flags,
        };
      });
  } catch (error) {
    throw classifyConnectError(error);
  } finally {
    try {
      await client.logout();
    } catch {
      // Best-effort close; listing is already complete or failed.
    }
  }
}

export type NeteaseCursor = {
  uidvalidity: number;
  lastUid: number;
};

export type NeteaseFetchResult = {
  items: NormalizedMailItem[];
  cursor: NeteaseCursor;
  /** True when the round hit the message cap — more mail remains. */
  truncated: boolean;
  processedRefs: number;
};

/**
 * Pull the INBOX incrementally. First run: 30-day window capped at 500
 * messages; later runs: UID-incremental from the cursor. UIDVALIDITY change
 * resets the scan (caller wipes scan rows for the connection).
 */
export async function fetchNeteaseMessages(
  bundle: NeteaseCredentialBundle,
  accountEmail: string,
  cursor: NeteaseCursor | null,
  folderKey = "INBOX",
  maxRefs: number = EMAIL_SYNC_POLICY.MAX_MESSAGES_PER_ROUND,
): Promise<NeteaseFetchResult> {
  const client = buildClient(bundle, accountEmail);
  const items: NormalizedMailItem[] = [];
  try {
    await client.connect();
  } catch (error) {
    throw classifyConnectError(error);
  }

  try {
    // EXAMINE — the hard guarantee this connector is read-only.
    const mailbox = await client.mailboxOpen(folderKey, { readOnly: true });
    const uidvalidity = Number(mailbox.uidValidity);
    const incremental =
      cursor !== null && cursor.uidvalidity === uidvalidity && cursor.lastUid > 0;

    // UID SEARCH: incremental by UID range, initial by received window.
    const since = new Date(
      Date.now() - EMAIL_SYNC_POLICY.INITIAL_WINDOW_DAYS * 86_400_000,
    );
    const searchResult = await client.search(
      incremental ? { uid: `${cursor.lastUid + 1}:*` } : { since },
      { uid: true },
    );
    const uids: number[] = Array.isArray(searchResult) ? searchResult : [];
    const selected = uids
      .filter((uid) => !incremental || uid > cursor.lastUid)
      .slice(0, maxRefs);
    const truncated = uids.length > maxRefs;

    let highestUid = incremental ? cursor.lastUid : 0;
    for (const uid of selected) {
      highestUid = Math.max(highestUid, uid);
      const meta = await client.fetchOne(
        uid,
        { envelope: true, size: true },
        { uid: true },
      );
      if (meta === false || !meta.envelope) continue;
      const size = meta.size ?? 0;
      if (size > MAX_SOURCE_BYTES || size === 0) continue;

      const full = await client.fetchOne(uid, { source: true }, { uid: true });
      if (full === false || !full.source) continue;
      const parsed = await new PostalMime().parse(full.source);

      const rawText =
        parsed.text && parsed.text.trim() !== ""
          ? parsed.text
          : parsed.html
            ? htmlToText(parsed.html)
            : "";
      const text = bodyTextForModel(rawText);
      if (text.trim() === "") continue;

      const subject = sanitizeSubject(
        parsed.subject ?? meta.envelope.subject ?? null,
      );
      const fromAddress =
        parsed.from?.address ??
        meta.envelope.from?.[0]?.address ??
        null;
      const dateHeader = parsed.date ?? meta.envelope.date ?? null;
      const receivedAt = dateHeader ? new Date(dateHeader) : new Date();
      if (Number.isNaN(receivedAt.getTime())) continue;

      items.push({
        providerMessageId:
          folderKey === "INBOX"
            ? `${uidvalidity}:${uid}`
            : `${encodeURIComponent(folderKey)}:${uidvalidity}:${uid}`,
        folderKey,
        subject,
        fromAddress: fromAddress ? sanitizeUntrustedText(fromAddress, 200) : null,
        receivedAt,
        textSnippet: text,
        contentHash: hashContent({ subject, fromAddress, receivedAt, text }),
      });
    }

    return {
      items,
      // On the very first sync with an empty window result, anchor the cursor
      // at the mailbox's top UID so we do not rescan the window forever.
      cursor: {
        uidvalidity,
        lastUid:
          highestUid > 0 ? highestUid : Number(mailbox.uidNext ?? 1) - 1,
      },
      truncated,
      processedRefs: selected.length,
    };
  } finally {
    try {
      await client.logout();
    } catch {
      // Best-effort close; the socket drops with the client either way.
    }
  }
}
