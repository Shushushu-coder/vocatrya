import "server-only";

/**
 * Sync orchestration for EXT-EMAIL (manual refresh only in v1 — D6).
 * One round: pull normalized items → upsert scan rows → skip unchanged →
 * deterministic prefilter → structured extraction → match → proposal.
 * Per-item failures degrade to FAILED scan rows and never abort the round.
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
import { loadCredential } from "./store";
import {
  EMAIL_ERROR,
  EMAIL_SCAN_STATUS,
  EMAIL_SYNC_POLICY,
  EmailError,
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

// In-process single-flight per connection: a double-clicked refresh can
// never overlap itself. The cursor commits only at the end of a round, so
// a crashed round replays the same messages idempotently.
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
      },
    });
  } finally {
    inflightSyncs.delete(connection.id);
  }
}

async function runSyncRound(
  db: Db,
  input: {
    userId: string;
    connection: {
      id: string;
      provider: string;
      accountEmail: string;
      status: string;
      revision: number;
      encryptedCredential: string | null;
      credentialIv: string | null;
    };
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

  const state = await db.emailSyncState.findUnique({
    where: { connectionId: input.connection.id },
  });

  await assertConnectionActive(db, input.connection.id, input.connection.revision);
  if (state) {
    await db.emailSyncState.updateMany({
      where: { connectionId: input.connection.id },
      data: { lastAttemptAt: new Date() },
    });
  } else {
    await db.emailSyncState.create({
      data: {
        connectionId: input.connection.id,
        userId: input.userId,
        lastAttemptAt: new Date(),
      },
    });
  }

  let result: FetchRoundResult;
  let connectionRevision = input.connection.revision;
  try {
    if (input.connection.provider === "OUTLOOK") {
      const resolved = await resolveOutlookAccessTokenDetailed({
        connection: input.connection,
        db,
      });
      // A legitimate refresh increments the revision exactly once through its
      // CAS. Any later increment means reauth/disconnect and must abort writes.
      connectionRevision = resolved.revision;
      result = await fetchOutlookMessages({
        accessToken: resolved.accessToken,
        cursor: parseOutlookCursor(state?.cursorJson),
      });
    } else if (input.connection.provider === "GMAIL") {
      const resolved = await resolveGmailAccessTokenDetailed({
        connection: input.connection,
        db,
      });
      connectionRevision = resolved.revision;
      result = await fetchGmailMessages({
        accessToken: resolved.accessToken,
        cursor: parseGmailCursor(state?.cursorJson),
      });
    } else {
      const bundle = await loadCredential(input.connection);
      if (!bundle || bundle.kind !== "NETEASE_AUTH_CODE") {
        throw new EmailError(EMAIL_ERROR.SECRET_UNREADABLE);
      }
      result = await fetchNeteaseMessages(
        bundle,
        input.connection.accountEmail,
        parseNeteaseCursor(state?.cursorJson),
      );
    }
  } catch (error) {
    const code =
      error instanceof EmailError ? error.code : EMAIL_ERROR.CONNECT_FAILED;
    const reauth =
      code === EMAIL_ERROR.AUTH_CODE_INVALID ||
      code === EMAIL_ERROR.REAUTH_REQUIRED ||
      code === EMAIL_ERROR.SECRET_UNREADABLE ||
      code === EMAIL_ERROR.OAUTH_ADMIN_CONSENT_REQUIRED;
    const updated = await db.emailConnection.updateMany({
      where: {
        id: input.connection.id,
        status: "CONNECTED",
        revision: connectionRevision,
      },
      data: {
        lastError: code,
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
      await db.emailSyncState.updateMany({
        where: { connectionId: input.connection.id },
        data: { lastError: code, failureCount: { increment: 1 } },
      });
    }
    throw error;
  }

  // Disconnect/reauth during the network round increments the revision and
  // aborts before any scan row or proposal can be recreated. A legitimate
  // token refresh is already reflected in connectionRevision.
  await assertConnectionActive(db, input.connection.id, connectionRevision);
  const activeRevision = connectionRevision;

  summary.fetched = result.items.length;
  summary.truncated = result.truncated;
  summary.errors += result.invalidMessages ?? 0;

  for (const item of result.items) {
    await assertConnectionActive(db, input.connection.id, activeRevision);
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
      await assertConnectionActive(db, input.connection.id, activeRevision);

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

  await assertConnectionActive(db, input.connection.id, activeRevision);

  // Cursor + bookkeeping commit only after the round completes. Both writes
  // are conditional/no-op after disconnect: the sync-state row is gone and the
  // connection revision no longer matches.
  await db.emailSyncState.updateMany({
    where: { connectionId: input.connection.id },
    data: {
      cursorJson: JSON.stringify(result.cursor),
      lastSuccessAt: new Date(),
      lastError: null,
      failureCount: 0,
      ...(state?.initialSyncCompletedAt
        ? {}
        : {
            initialSyncCompletedAt: new Date(),
            syncWindowStartAt: new Date(
              Date.now() - EMAIL_SYNC_POLICY.INITIAL_WINDOW_DAYS * 86_400_000,
            ),
          }),
    },
  });
  await db.emailConnection.updateMany({
    where: {
      id: input.connection.id,
      status: "CONNECTED",
      revision: activeRevision,
    },
    data: { lastSyncAt: new Date(), lastError: null },
  });

  return summary;
}
