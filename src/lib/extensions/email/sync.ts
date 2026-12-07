import "server-only";

/**
 * Sync orchestration for EXT-EMAIL. One round: pull normalized items →
 * upsert scan rows → skip unchanged → deterministic prefilter → structured
 * extraction → match → proposal. Per-item failures degrade to FAILED scan
 * rows and never abort the round. S4 sync cursors are per connection+folder;
 * folders are scanned serially inside the same 500-ref round budget.
 */
import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import { extractRecruitmentFacts, isRecruitmentCandidate } from "./classify";
import {
  fetchGmailMessages,
  resolveGmailAccessTokenDetailed,
  type GmailCursor,
} from "./gmail";
import { matchExtraction } from "./match";
import { fetchNeteaseMessages, type NeteaseCursor } from "./neteaseImap";
import {
  fetchOutlookMessages,
  resolveOutlookAccessTokenDetailed,
  type OutlookCursor,
} from "./outlook";
import { createIntakeProposal } from "./proposal";
import { loadCredential, type EmailCredentialBundle } from "./store";
import {
  EMAIL_ERROR,
  EMAIL_SCAN_STATUS,
  EMAIL_SYNC_POLICY,
  EmailError,
  emailAutoRefreshDelayMs,
  parseEmailFolderSelection,
  type NormalizedMailItem,
} from "./types";

type Db = Pick<
  PrismaClient,
  | "emailConnection"
  | "emailSyncState"
  | "emailMessageScan"
  | "emailIntakeProposal"
  | "jobOpportunity"
>;

// In-process single-flight per connection: a double-clicked refresh or an
// automatic/manual overlap can never overlap itself. The cursor commits only
// at the end of a folder round, so a crashed round replays idempotently.
const inflightSyncs = new Set<string>();

export type EmailSyncSummary = {
  fetched: number;
  skippedUnchanged: number;
  skippedNoise: number;
  extracted: number;
  proposalsCreated: number;
  errors: number;
  truncated: boolean;
  aiUnavailable: boolean;
};

type FetchRoundResult = {
  items: NormalizedMailItem[];
  cursor: unknown;
  truncated: boolean;
  invalidMessages?: number;
  processedRefs?: number;
};

function parseNeteaseCursor(raw: string | null | undefined): NeteaseCursor | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as NeteaseCursor;
    return typeof parsed?.uidvalidity === "number" &&
      typeof parsed?.lastUid === "number"
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function parseOutlookCursor(raw: string | null | undefined): OutlookCursor | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as OutlookCursor;
    return (parsed?.kind === "nextLink" || parsed?.kind === "deltaLink") &&
      typeof parsed?.url === "string"
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function parseGmailCursor(raw: string | null | undefined): GmailCursor | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as GmailCursor;
    if (parsed?.kind === "history" && typeof parsed.startHistoryId === "string") {
      return parsed;
    }
    if (
      parsed?.kind === "fullList" &&
      typeof parsed.anchorHistoryId === "string" &&
      (typeof parsed.pageToken === "string" || parsed.pageToken === null)
    ) {
      return parsed;
    }
    if (
      parsed?.kind === "historyList" &&
      typeof parsed.startHistoryId === "string" &&
      typeof parsed.pageToken === "string"
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function internetMessageIdHash(value: string | null | undefined): string | null {
  if (!value) return null;
  return createHash("sha256").update(value).digest("hex");
}

async function liveConnectionRevision(
  db: Db,
  connectionId: string,
): Promise<number | null> {
  const row = await db.emailConnection.findFirst({
    where: { id: connectionId, status: "CONNECTED" },
    select: { revision: true },
  });
  return row?.revision ?? null;
}

async function assertConnectionActive(
  db: Db,
  connectionId: string,
  expectedRevision: number,
): Promise<void> {
  if ((await liveConnectionRevision(db, connectionId)) !== expectedRevision) {
    throw new EmailError(EMAIL_ERROR.NOT_CONNECTED);
  }
}

export async function syncEmailConnection(input: {
  userId: string;
  connectionId: string;
  db?: Db;
}): Promise<EmailSyncSummary> {
  const db = input.db ?? prisma;
  const connection = await db.emailConnection.findFirst({
    where: { id: input.connectionId, userId: input.userId },
  });
  if (!connection) {
    throw new EmailError(EMAIL_ERROR.CONNECTION_NOT_FOUND);
  }
  if (connection.status !== "CONNECTED") {
    throw new EmailError(EMAIL_ERROR.NOT_CONNECTED);
  }
  if (
    connection.provider !== "NETEASE" &&
    connection.provider !== "OUTLOOK" &&
    connection.provider !== "GMAIL"
  ) {
    throw new EmailError(EMAIL_ERROR.PROVIDER_NOT_IMPLEMENTED);
  }
  if (inflightSyncs.has(connection.id)) {
    throw new EmailError(EMAIL_ERROR.SYNC_IN_PROGRESS);
  }

  inflightSyncs.add(connection.id);
  try {
    return await runSyncRound(db, {
      userId: input.userId,
      connection: {
        id: connection.id,
        provider: connection.provider,
        accountEmail: connection.accountEmail,
        status: connection.status,
        revision: connection.revision,
        encryptedCredential: connection.encryptedCredential,
        credentialIv: connection.credentialIv,
        folderSelectionJson: connection.folderSelectionJson,
        autoRefreshEnabled: connection.autoRefreshEnabled,
      },
    });
  } finally {
    inflightSyncs.delete(connection.id);
  }
}

type SyncConnectionInput = {
  id: string;
  provider: string;
  accountEmail: string;
  status: string;
  revision: number;
  encryptedCredential: string | null;
  credentialIv: string | null;
  folderSelectionJson: string | null;
  autoRefreshEnabled: boolean;
};

async function recordFetchFailure(input: {
  db: Db;
  connectionId: string;
  revision: number;
  code: string;
  folderKey?: string;
}) {
  const reauth =
    input.code === EMAIL_ERROR.AUTH_CODE_INVALID ||
    input.code === EMAIL_ERROR.REAUTH_REQUIRED ||
    input.code === EMAIL_ERROR.SECRET_UNREADABLE ||
    input.code === EMAIL_ERROR.OAUTH_ADMIN_CONSENT_REQUIRED;
  const updated = await input.db.emailConnection.updateMany({
    where: {
      id: input.connectionId,
      status: "CONNECTED",
      revision: input.revision,
    },
    data: {
      lastError: input.code,
      ...(reauth
        ? {
            status: "REAUTH_REQUIRED",
            encryptedCredential: null,
            credentialIv: null,
            revision: { increment: 1 },
          }
        : {}),
    },
  });
  if (updated.count === 1) {
    await input.db.emailSyncState.updateMany({
      where: {
        connectionId: input.connectionId,
        ...(input.folderKey ? { folderKey: input.folderKey } : {}),
      },
      data: { lastError: input.code, failureCount: { increment: 1 } },
    });
  }
}

async function processFetchedItems(input: {
  db: Db;
  userId: string;
  connection: SyncConnectionInput;
  activeRevision: number;
  items: NormalizedMailItem[];
  seenProviderMessageIds: Set<string>;
  summary: EmailSyncSummary;
}): Promise<void> {
  const { db, summary } = input;
  for (const item of input.items) {
    await assertConnectionActive(db, input.connection.id, input.activeRevision);
    if (input.seenProviderMessageIds.has(item.providerMessageId)) {
      // Gmail labels can surface the same message through several selected
      // labels. One scan row/model call per message is the isolation contract.
      summary.skippedUnchanged++;
      continue;
    }
    input.seenProviderMessageIds.add(item.providerMessageId);
    try {
      const scan = await db.emailMessageScan.upsert({
        where: {
          connectionId_providerMessageId: {
            connectionId: input.connection.id,
            providerMessageId: item.providerMessageId,
          },
        },
        create: {
          userId: input.userId,
          connectionId: input.connection.id,
          providerMessageId: item.providerMessageId,
          internetMessageIdHash: internetMessageIdHash(item.internetMessageId),
          threadKey: item.threadKey ?? null,
          folderKey: item.folderKey,
          subject: item.subject ?? "",
          fromAddress: item.fromAddress ?? "",
          fromDisplayName: item.fromDisplayName ?? null,
          receivedAt: item.receivedAt,
          contentHash: item.contentHash,
          scanStatus: EMAIL_SCAN_STATUS.PENDING,
        },
        update: {
          internetMessageIdHash: internetMessageIdHash(item.internetMessageId),
          threadKey: item.threadKey ?? null,
          folderKey: item.folderKey,
          subject: item.subject ?? "",
          fromAddress: item.fromAddress ?? "",
          fromDisplayName: item.fromDisplayName ?? null,
          receivedAt: item.receivedAt,
          // Deliberately not updated here: the returned row must expose the
          // previously committed hash so unchanged-terminal detection can
          // compare old vs new. Terminal outcomes below commit the new hash.
        },
      });

      const unchangedTerminal =
        scan.contentHash === item.contentHash &&
        (scan.scanStatus === EMAIL_SCAN_STATUS.PROPOSED ||
          scan.scanStatus === EMAIL_SCAN_STATUS.NOT_HR ||
          scan.scanStatus === EMAIL_SCAN_STATUS.SKIPPED);
      if (unchangedTerminal) {
        summary.skippedUnchanged++;
        continue;
      }

      if (!isRecruitmentCandidate(item)) {
        await db.emailMessageScan.updateMany({
          where: { id: scan.id },
          data: {
            scanStatus: EMAIL_SCAN_STATUS.NOT_HR,
            classification: "NOT_HR",
            contentHash: item.contentHash,
            scanErrorCode: null,
          },
        });
        summary.skippedNoise++;
        continue;
      }

      const extraction = await extractRecruitmentFacts({
        userId: input.userId,
        scanId: scan.id,
        item,
      });
      await assertConnectionActive(db, input.connection.id, input.activeRevision);

      if (extraction.status === "NOT_CONFIGURED") {
        await db.emailMessageScan.updateMany({
          where: { id: scan.id },
          data: {
            scanStatus: EMAIL_SCAN_STATUS.FAILED,
            scanErrorCode: EMAIL_ERROR.AI_NOT_CONFIGURED,
          },
        });
        summary.aiUnavailable = true;
        continue;
      }
      if (extraction.status === "FAILED") {
        await db.emailMessageScan.updateMany({
          where: { id: scan.id },
          data: {
            scanStatus: EMAIL_SCAN_STATUS.FAILED,
            scanErrorCode: extraction.code,
          },
        });
        summary.errors++;
        continue;
      }

      const facts = extraction.extraction;
      if (!facts.isRecruitmentRelated || facts.kind === null) {
        await db.emailMessageScan.updateMany({
          where: { id: scan.id },
          data: {
            scanStatus: EMAIL_SCAN_STATUS.NOT_HR,
            classification: "NOT_HR",
            contentHash: item.contentHash,
            scanErrorCode: null,
          },
        });
        summary.skippedNoise++;
        continue;
      }

      summary.extracted++;
      const matches = await matchExtraction({
        userId: input.userId,
        extraction: facts,
        db,
      });
      const proposal = await createIntakeProposal({
        userId: input.userId,
        provider: input.connection.provider,
        accountEmail: input.connection.accountEmail,
        item,
        extraction: facts,
        matches,
        db,
      });
      await db.emailMessageScan.updateMany({
        where: { id: scan.id },
        data: {
          scanStatus: EMAIL_SCAN_STATUS.PROPOSED,
          classification: facts.kind,
          contentHash: item.contentHash,
          scanErrorCode: null,
        },
      });
      if (proposal.created) summary.proposalsCreated++;
    } catch (error) {
      if (error instanceof EmailError && error.code === EMAIL_ERROR.NOT_CONNECTED) {
        throw error;
      }
      summary.errors++;
      try {
        await db.emailMessageScan.updateMany({
          where: {
            connectionId: input.connection.id,
            providerMessageId: item.providerMessageId,
          },
          data: { scanStatus: EMAIL_SCAN_STATUS.FAILED },
        });
      } catch {
        // Even the error write failing must not abort the round.
      }
    }
  }
}

async function runSyncRound(
  db: Db,
  input: {
    userId: string;
    connection: SyncConnectionInput;
  },
): Promise<EmailSyncSummary> {
  const summary: EmailSyncSummary = {
    fetched: 0,
    skippedUnchanged: 0,
    skippedNoise: 0,
    extracted: 0,
    proposalsCreated: 0,
    errors: 0,
    truncated: false,
    aiUnavailable: false,
  };

  await assertConnectionActive(db, input.connection.id, input.connection.revision);

  let connectionRevision = input.connection.revision;
  let outlookAccessToken: string | null = null;
  let gmailAccessToken: string | null = null;
  let neteaseBundle: EmailCredentialBundle | null = null;
  try {
    if (input.connection.provider === "OUTLOOK") {
      const resolved = await resolveOutlookAccessTokenDetailed({
        connection: input.connection,
        db,
      });
      connectionRevision = resolved.revision;
      outlookAccessToken = resolved.accessToken;
    } else if (input.connection.provider === "GMAIL") {
      const resolved = await resolveGmailAccessTokenDetailed({
        connection: input.connection,
        db,
      });
      connectionRevision = resolved.revision;
      gmailAccessToken = resolved.accessToken;
    } else {
      neteaseBundle = await loadCredential(input.connection);
      if (!neteaseBundle || neteaseBundle.kind !== "NETEASE_AUTH_CODE") {
        throw new EmailError(EMAIL_ERROR.SECRET_UNREADABLE);
      }
    }
  } catch (error) {
    const code = error instanceof EmailError ? error.code : EMAIL_ERROR.CONNECT_FAILED;
    await recordFetchFailure({
      db,
      connectionId: input.connection.id,
      revision: connectionRevision,
      code,
    });
    throw error;
  }

  const activeRevision = connectionRevision;
  const folders = parseEmailFolderSelection(input.connection.folderSelectionJson);
  const seenProviderMessageIds = new Set<string>();
  let consumedRefs = 0;

  for (const folderKey of folders) {
    const remainingRefs = EMAIL_SYNC_POLICY.MAX_MESSAGES_PER_ROUND - consumedRefs;
    if (remainingRefs <= 0) {
      summary.truncated = true;
      break;
    }
    await assertConnectionActive(db, input.connection.id, activeRevision);

    const state = await db.emailSyncState.upsert({
      where: {
        connectionId_folderKey: {
          connectionId: input.connection.id,
          folderKey,
        },
      },
      create: {
        connectionId: input.connection.id,
        userId: input.userId,
        folderKey,
        lastAttemptAt: new Date(),
      },
      update: { lastAttemptAt: new Date() },
    });

    let result: FetchRoundResult;
    try {
      if (input.connection.provider === "OUTLOOK") {
        result = await fetchOutlookMessages({
          accessToken: outlookAccessToken!,
          cursor: parseOutlookCursor(state.cursorJson),
          folderKey,
          maxRefs: remainingRefs,
        });
      } else if (input.connection.provider === "GMAIL") {
        result = await fetchGmailMessages({
          accessToken: gmailAccessToken!,
          cursor: parseGmailCursor(state.cursorJson),
          folderKey,
          maxRefs: remainingRefs,
        });
      } else {
        result = await fetchNeteaseMessages(
          neteaseBundle as Extract<EmailCredentialBundle, { kind: "NETEASE_AUTH_CODE" }>,
          input.connection.accountEmail,
          parseNeteaseCursor(state.cursorJson),
          folderKey,
          remainingRefs,
        );
      }
    } catch (error) {
      const code = error instanceof EmailError ? error.code : EMAIL_ERROR.CONNECT_FAILED;
      await recordFetchFailure({
        db,
        connectionId: input.connection.id,
        revision: activeRevision,
        code,
        folderKey,
      });
      throw error;
    }

    // Disconnect/reauth during the network round increments the revision and
    // aborts before any scan row or proposal can be recreated.
    await assertConnectionActive(db, input.connection.id, activeRevision);

    consumedRefs += result.processedRefs ?? result.items.length;
    summary.fetched += result.items.length;
    summary.truncated = summary.truncated || result.truncated;
    summary.errors += result.invalidMessages ?? 0;

    await processFetchedItems({
      db,
      userId: input.userId,
      connection: input.connection,
      activeRevision,
      items: result.items,
      seenProviderMessageIds,
      summary,
    });

    await assertConnectionActive(db, input.connection.id, activeRevision);

    // Folder cursor + bookkeeping commit only after that folder completes.
    // Both writes are conditional/no-op after disconnect: the sync-state row
    // is gone and the connection revision no longer matches.
    await db.emailSyncState.updateMany({
      where: { connectionId: input.connection.id, folderKey },
      data: {
        cursorJson: JSON.stringify(result.cursor),
        lastSuccessAt: new Date(),
        lastError: null,
        failureCount: 0,
        ...(state.initialSyncCompletedAt
          ? {}
          : {
              initialSyncCompletedAt: new Date(),
              syncWindowStartAt: new Date(
                Date.now() - EMAIL_SYNC_POLICY.INITIAL_WINDOW_DAYS * 86_400_000,
              ),
            }),
      },
    });

    if (result.truncated) break;
  }

  await db.emailConnection.updateMany({
    where: {
      id: input.connection.id,
      status: "CONNECTED",
      revision: activeRevision,
    },
    data: {
      lastSyncAt: new Date(),
      lastError: null,
      ...(input.connection.autoRefreshEnabled
        ? { nextAutoRefreshAt: new Date(Date.now() + emailAutoRefreshDelayMs()) }
        : {}),
    },
  });

  return summary;
}
