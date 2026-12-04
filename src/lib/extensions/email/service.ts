import "server-only";

/**
 * EXT-EMAIL connection lifecycle + extension state for the UI.
 * The authorization code crosses the action boundary only on connect and is
 * sealed before this service returns.
 */
import type { PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import { verifyNeteaseCredentials } from "./neteaseImap";
import { listPendingProposals, type ProposalListItem } from "./proposal";
import { sealCredential } from "./store";
import { syncEmailConnection, type EmailSyncSummary } from "./sync";
import { EMAIL_ERROR, EmailError } from "./types";

type Db = Pick<
  PrismaClient,
  "emailConnection" | "emailSyncState" | "emailMessageScan" | "emailIntakeProposal"
>;

export type EmailConnectionState = {
  id: string;
  provider: string;
  accountEmail: string;
  status: string;
  lastSyncAt: string | null;
  lastVerifiedAt: string | null;
  lastError: string | null;
  connectedAt: string | null;
};

export type EmailExtensionState = {
  connections: EmailConnectionState[];
  pendingProposals: ProposalListItem[];
  capabilities: {
    netease: boolean;
    outlook: boolean;
    gmail: boolean;
  };
};

function toState(row: {
  id: string;
  provider: string;
  accountEmail: string;
  status: string;
  lastSyncAt: Date | null;
  lastVerifiedAt: Date | null;
  lastError: string | null;
  connectedAt: Date | null;
}): EmailConnectionState {
  return {
    id: row.id,
    provider: row.provider,
    accountEmail: row.accountEmail,
    status: row.status,
    lastSyncAt: row.lastSyncAt?.toISOString() ?? null,
    lastVerifiedAt: row.lastVerifiedAt?.toISOString() ?? null,
    lastError: row.lastError,
    connectedAt: row.connectedAt?.toISOString() ?? null,
  };
}

export async function getEmailExtensionState(
  userId: string,
  db: Db = prisma,
): Promise<EmailExtensionState> {
  const [connections, pendingProposals] = await Promise.all([
    db.emailConnection.findMany({
      where: { userId },
      orderBy: { createdAt: "asc" },
    }),
    listPendingProposals(userId, db),
  ]);
  return {
    connections: connections.map(toState),
    pendingProposals,
    capabilities: {
      netease: true,
      // OAuth connectors land in S2/S3 — the UI shows them as upcoming.
      outlook: false,
      gmail: false,
    },
  };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Connect a NetEase mailbox: validate → verify against the real IMAP server
 * → seal the authorization code → upsert the connection row. A failed
 * verification writes nothing.
 */
export async function connectNetease(input: {
  userId: string;
  accountEmail: string;
  authCode: string;
  db?: Db;
}): Promise<EmailExtensionState> {
  const db = input.db ?? prisma;
  const accountEmail = input.accountEmail.trim().toLowerCase();
  const authCode = input.authCode.trim();
  if (!EMAIL_RE.test(accountEmail) || authCode === "") {
    throw new EmailError(EMAIL_ERROR.AUTH_INVALID);
  }

  // verifyNeteaseCredentials throws a classified EmailError on failure and
  // resolves the official host for the suffix.
  const { host, port } = await verifyNeteaseCredentials(accountEmail, authCode);
  const sealed = await sealCredential({
    v: 1,
    kind: "NETEASE_AUTH_CODE",
    authCode,
    host,
    port,
  });

  const existing = await db.emailConnection.findFirst({
    where: { userId: input.userId, provider: "NETEASE", accountEmail },
    select: { id: true },
  });
  const data = {
    status: "CONNECTED",
    encryptedCredential: sealed.encryptedCredential,
    credentialIv: sealed.credentialIv,
    lastError: null,
    lastVerifiedAt: new Date(),
    connectedAt: new Date(),
  };
  if (existing) {
    await db.emailConnection.update({
      where: { id: existing.id },
      data: { ...data, revision: { increment: 1 } },
    });
    // A reconnect invalidates the old cursor only when the credential
    // identity changed; scan rows stay valid (dedupe is content-based).
    await db.emailSyncState.updateMany({
      where: { connectionId: existing.id },
      data: { lastError: null, failureCount: 0 },
    });
  } else {
    await db.emailConnection.create({
      data: {
        userId: input.userId,
        provider: "NETEASE",
        accountEmail,
        ...data,
      },
    });
  }
  return getEmailExtensionState(input.userId, db);
}

/**
 * Disconnect: wipe the sealed credential, sync cursor and scan cache
 * (connection-local derived state). Proposals survive — they are minimized
 * user decision facts, not credential-bearing data.
 */
export async function disconnectEmailConnection(input: {
  userId: string;
  connectionId: string;
  db?: Db;
}): Promise<EmailExtensionState> {
  const db = input.db ?? prisma;
  const owned = await db.emailConnection.findFirst({
    where: { id: input.connectionId, userId: input.userId },
    select: { id: true },
  });
  if (!owned) {
    throw new EmailError(EMAIL_ERROR.CONNECTION_NOT_FOUND);
  }
  await db.emailMessageScan.deleteMany({
    where: { connectionId: input.connectionId },
  });
  await db.emailSyncState.deleteMany({
    where: { connectionId: input.connectionId },
  });
  await db.emailConnection.update({
    where: { id: input.connectionId },
    data: {
      status: "DISCONNECTED",
      encryptedCredential: null,
      credentialIv: null,
      pendingCipher: null,
      pendingIv: null,
      pendingStateHash: null,
      lastError: null,
      revision: { increment: 1 },
    },
  });
  return getEmailExtensionState(input.userId, db);
}

export async function triggerEmailSync(input: {
  userId: string;
  connectionId: string;
  db?: Db;
}): Promise<{ summary: EmailSyncSummary; state: EmailExtensionState }> {
  const db = input.db ?? prisma;
  const summary = await syncEmailConnection({
    userId: input.userId,
    connectionId: input.connectionId,
    db,
  });
  const state = await getEmailExtensionState(input.userId, db);
  return { summary, state };
}
