import "server-only";

/**
 * Sync orchestration for EXT-EMAIL (manual refresh only in v1 — D6).
 * One round: pull normalized items → upsert scan rows → skip unchanged →
 * deterministic prefilter → structured extraction → match → proposal.
 * Per-item failures degrade to FAILED scan rows and never abort the round.
 */
import type { PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import { extractRecruitmentFacts, isRecruitmentCandidate } from "./classify";
import { matchExtraction } from "./match";
import { fetchNeteaseMessages, type NeteaseCursor } from "./neteaseImap";
import { createIntakeProposal } from "./proposal";
import { loadCredential } from "./store";
import {
  EMAIL_ERROR,
  EMAIL_SCAN_STATUS,
  EmailError,
} from "./types";

type Db = Pick<
  PrismaClient,
  "emailConnection" | "emailSyncState" | "emailMessageScan" | "emailIntakeProposal"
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
  if (connection.provider !== "NETEASE") {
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

  const bundle = await loadCredential(input.connection);
  if (!bundle) {
    throw new EmailError(EMAIL_ERROR.SECRET_UNREADABLE);
  }

  const state = await db.emailSyncState.findUnique({
    where: { connectionId: input.connection.id },
  });
  const cursor = state?.cursorJson
    ? (JSON.parse(state.cursorJson) as NeteaseCursor)
    : null;

  await db.emailSyncState.upsert({
    where: { connectionId: input.connection.id },
    create: {
      connectionId: input.connection.id,
      userId: input.userId,
      lastAttemptAt: new Date(),
    },
    update: { lastAttemptAt: new Date() },
  });

  let result;
  try {
    result = await fetchNeteaseMessages(
      bundle,
      input.connection.accountEmail,
      cursor,
    );
  } catch (error) {
    const code =
      error instanceof EmailError ? error.code : EMAIL_ERROR.CONNECT_FAILED;
    await db.emailConnection.updateMany({
      where: { id: input.connection.id },
      data: {
        lastError: code,
        ...(code === EMAIL_ERROR.AUTH_CODE_INVALID
          ? { status: "REAUTH_REQUIRED" }
          : {}),
      },
    });
    await db.emailSyncState.updateMany({
      where: { connectionId: input.connection.id },
      data: { lastError: code, failureCount: { increment: 1 } },
    });
    throw error;
  }

  summary.fetched = result.items.length;
  summary.truncated = result.truncated;

  for (const item of result.items) {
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
          folderKey: item.folderKey,
          subject: item.subject ?? "",
          fromAddress: item.fromAddress ?? "",
          receivedAt: item.receivedAt,
          contentHash: item.contentHash,
          scanStatus: EMAIL_SCAN_STATUS.PENDING,
        },
        update: {
          subject: item.subject ?? "",
          fromAddress: item.fromAddress ?? "",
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
      });
      const proposal = await createIntakeProposal({
        userId: input.userId,
        provider: input.connection.provider,
        accountEmail: input.connection.accountEmail,
        item,
        extraction: facts,
        matches,
      });
      await db.emailMessageScan.updateMany({
        where: { id: scan.id },
        data: {
          scanStatus: EMAIL_SCAN_STATUS.PROPOSED,
          classification: facts.kind,
          scanErrorCode: null,
        },
      });
      if (proposal.created) summary.proposalsCreated++;
    } catch {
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

  // Cursor + bookkeeping commit only after the round completes.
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
              Date.now() - 30 * 86_400_000,
            ),
          }),
    },
  });
  await db.emailConnection.updateMany({
    where: { id: input.connection.id },
    data: { lastSyncAt: new Date(), lastError: null },
  });

  return summary;
}
