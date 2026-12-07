import "server-only";

/**
 * Redacted EXT-EMAIL diagnostics export. This module deliberately reads only
 * metadata/control columns and never parses sourceJson/extractionJson. It must
 * never emit message bodies, attachments, raw MIME, provider cursors/delta
 * links, tokens, authorization codes, credential ciphertext, account email
 * addresses, subjects, senders, or folder display names.
 */
import { createHash, randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import { EMAIL_AUTO_REFRESH_POLICY, EMAIL_SYNC_POLICY, parseEmailFolderSelection } from "./types";

type Db = Pick<
  PrismaClient,
  "emailConnection" | "emailSyncState" | "emailMessageScan" | "emailIntakeProposal"
>;

function redact(value: string, salt: string): string {
  return createHash("sha256").update(salt).update("\0").update(value).digest("hex").slice(0, 16);
}

function folderRef(key: string, salt: string): string {
  const upper = key.toUpperCase();
  if (upper === "INBOX" || upper === "SPAM" || upper === "TRASH") return upper;
  return `folder:${redact(key, salt)}`;
}

export type EmailDiagnosticsExport = {
  schemaVersion: 1;
  generatedAt: string;
  policy: {
    initialWindowDays: number;
    maxMessagesPerRound: number;
    autoRefreshMinutes: [number, number];
  };
  connections: Array<{
    connectionRef: string;
    provider: string;
    accountRef: string;
    status: string;
    lastError: string | null;
    lastSyncAt: string | null;
    lastVerifiedAt: string | null;
    autoRefreshEnabled: boolean;
    nextAutoRefreshAt: string | null;
    selectedFolders: Array<{ folderRef: string; systemWellKnown: boolean }>;
    syncStates: Array<{
      folderRef: string;
      hasCursor: boolean;
      initialSyncCompleted: boolean;
      failureCount: number;
      lastError: string | null;
      lastAttemptAt: string | null;
      lastSuccessAt: string | null;
    }>;
    scanCounts: Record<string, number>;
    proposalCounts: Record<string, number>;
  }>;
  totals: {
    connections: number;
    scans: number;
    proposals: number;
  };
};

function increment(target: Record<string, number>, key: string): void {
  target[key] = (target[key] ?? 0) + 1;
}

export async function exportEmailDiagnostics(input: {
  userId: string;
  connectionId?: string | null;
  db?: Db;
}): Promise<EmailDiagnosticsExport> {
  const db = input.db ?? prisma;
  const connections = await db.emailConnection.findMany({
    where: {
      userId: input.userId,
      ...(input.connectionId ? { id: input.connectionId } : {}),
    },
    orderBy: { createdAt: "asc" },
  });
  const connectionIds = connections.map((connection) => connection.id);
  // The salt never leaves this process: references stay joinable inside one
  // export but low-entropy mailbox addresses are not dictionary-reversible
  // from the exported artifact or comparable across separate exports.
  const redactionSalt = randomBytes(16).toString("hex");
  const accountRefs = new Map(connections.map((c) => [c.accountEmail, redact(c.accountEmail, redactionSalt)]));
  const [syncStates, scans, proposals] = await Promise.all([
    db.emailSyncState.findMany({ where: { connectionId: { in: connectionIds } } }),
    db.emailMessageScan.findMany({
      where: { connectionId: { in: connectionIds } },
      select: { connectionId: true, scanStatus: true },
    }),
    db.emailIntakeProposal.findMany({
      where: {
        userId: input.userId,
        provider: { in: connections.map((connection) => connection.provider) },
      },
      select: { provider: true, accountEmail: true, kind: true, status: true },
    }),
  ]);

  const exportConnections = connections.map((connection) => {
    const scanCounts: Record<string, number> = {};
    for (const scan of scans.filter((row) => row.connectionId === connection.id)) {
      increment(scanCounts, scan.scanStatus);
    }
    const proposalCounts: Record<string, number> = {};
    const accountRef = accountRefs.get(connection.accountEmail) ?? redact(connection.accountEmail, redactionSalt);
    for (const proposal of proposals.filter(
      (row) =>
        row.provider === connection.provider &&
        redact(row.accountEmail, redactionSalt) === accountRef,
    )) {
      increment(proposalCounts, `${proposal.status}:${proposal.kind}`);
    }
    return {
      connectionRef: redact(connection.id, redactionSalt),
      provider: connection.provider,
      accountRef,
      status: connection.status,
      lastError: connection.lastError,
      lastSyncAt: connection.lastSyncAt?.toISOString() ?? null,
      lastVerifiedAt: connection.lastVerifiedAt?.toISOString() ?? null,
      autoRefreshEnabled: connection.autoRefreshEnabled,
      nextAutoRefreshAt: connection.nextAutoRefreshAt?.toISOString() ?? null,
      selectedFolders: parseEmailFolderSelection(connection.folderSelectionJson).map((key) => ({
        folderRef: folderRef(key, redactionSalt),
        systemWellKnown: ["INBOX", "SPAM", "TRASH"].includes(key.toUpperCase()),
      })),
      syncStates: syncStates
        .filter((state) => state.connectionId === connection.id)
        .map((state) => ({
          folderRef: folderRef(state.folderKey, redactionSalt),
          hasCursor: Boolean(state.cursorJson),
          initialSyncCompleted: state.initialSyncCompletedAt !== null,
          failureCount: state.failureCount,
          lastError: state.lastError,
          lastAttemptAt: state.lastAttemptAt?.toISOString() ?? null,
          lastSuccessAt: state.lastSuccessAt?.toISOString() ?? null,
        })),
      scanCounts,
      proposalCounts,
    };
  });

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    policy: {
      initialWindowDays: EMAIL_SYNC_POLICY.INITIAL_WINDOW_DAYS,
      maxMessagesPerRound: EMAIL_SYNC_POLICY.MAX_MESSAGES_PER_ROUND,
      autoRefreshMinutes: [
        EMAIL_AUTO_REFRESH_POLICY.MIN_DELAY_MS / 60_000,
        EMAIL_AUTO_REFRESH_POLICY.MAX_DELAY_MS / 60_000,
      ],
    },
    connections: exportConnections,
    totals: {
      connections: connections.length,
      scans: scans.length,
      proposals: proposals.length,
    },
  };
}
