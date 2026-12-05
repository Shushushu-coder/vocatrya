import "server-only";

/**
 * EXT-EMAIL connection lifecycle + extension state for the UI.
 * Mailbox secrets cross the action boundary only on connect/OAuth callback
 * and are sealed before this service returns; no credential ever appears in
 * a response payload.
 */
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import { verifyNeteaseCredentials } from "./neteaseImap";
import { fetchOutlookProfile } from "./outlook";
import {
  closeOutlookCallbackListener,
  ensureOutlookCallbackListener,
} from "./outlookCallbackServer";
import {
  OUTLOOK_CALLBACK_HOST,
  OUTLOOK_CALLBACK_PATH,
  OUTLOOK_OAUTH_PENDING_TTL_MS,
  buildOutlookAuthorizationUrl,
  exchangeOutlookAuthorizationCode,
  generateOutlookPkce,
  generateOutlookState,
  hashOutlookPendingState,
  isOutlookAdminConsentText,
  isOutlookConfigured,
  isOutlookUnsupportedAccountText,
  outlookClientId,
} from "./outlookOAuth";
import { listPendingProposals, type ProposalListItem } from "./proposal";
import {
  loadOutlookPendingFlow,
  sealCredential,
  sealOutlookPendingFlow,
  type OutlookPendingFlow,
} from "./store";
import { syncEmailConnection, type EmailSyncSummary } from "./sync";
import { EMAIL_ERROR, EmailError, isEmailError } from "./types";

type Db = Pick<
  PrismaClient,
  | "emailConnection"
  | "emailSyncState"
  | "emailMessageScan"
  | "emailIntakeProposal"
  | "jobOpportunity"
>;

export type EmailConnectionState = {
  id: string;
  provider: string;
  accountEmail: string;
  status: string;
  /** True while a sealed OAuth flow is awaiting its loopback callback. */
  oauthPending: boolean;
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
  pendingCipher: string | null;
  lastSyncAt: Date | null;
  lastVerifiedAt: Date | null;
  lastError: string | null;
  connectedAt: Date | null;
}): EmailConnectionState {
  return {
    id: row.id,
    provider: row.provider,
    accountEmail: row.accountEmail,
    // CONNECTING is derived from a live pending OAuth flow, never persisted.
    status:
      row.pendingCipher && row.status !== "CONNECTED"
        ? "CONNECTING"
        : row.status,
    oauthPending: row.pendingCipher !== null,
    lastSyncAt: row.lastSyncAt?.toISOString() ?? null,
    lastVerifiedAt: row.lastVerifiedAt?.toISOString() ?? null,
    lastError: row.lastError,
    connectedAt: row.connectedAt?.toISOString() ?? null,
  };
}

type EmailConnectionRow = Awaited<
  ReturnType<Db["emailConnection"]["findFirst"]>
> & object;

/**
 * Lazily heal abandoned Outlook OAuth flows. The pending record is TTL-bound
 * and the loopback listener is long gone; without this the UI would stay in
 * CONNECTING forever with no way to restart consent.
 */
async function healExpiredPendingFlows(
  rows: EmailConnectionRow[],
  db: Db,
): Promise<EmailConnectionRow[]> {
  const healed: EmailConnectionRow[] = [];
  for (const row of rows) {
    if (row.provider !== "OUTLOOK" || !row.pendingCipher) {
      healed.push(row);
      continue;
    }
    const pending = await loadOutlookPendingFlow(row);
    if (pending && pending.expiresAt >= Date.now()) {
      healed.push(row);
      continue;
    }
    const cleared = await db.emailConnection.updateMany({
      where: {
        id: row.id,
        revision: row.revision,
        pendingCipher: row.pendingCipher,
        pendingStateHash: row.pendingStateHash,
      },
      data: {
        pendingCipher: null,
        pendingIv: null,
        pendingStateHash: null,
        revision: { increment: 1 },
      },
    });
    if (cleared.count === 1) {
      healed.push({
        ...row,
        pendingCipher: null,
        pendingIv: null,
        pendingStateHash: null,
      });
    } else {
      // A newer flow won the CAS. Re-read rather than reporting its pending
      // state as cleared because this stale snapshot tried to heal it.
      const current = await db.emailConnection.findFirst({ where: { id: row.id } });
      healed.push(current ?? row);
    }
  }
  return healed;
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
  const healedConnections = await healExpiredPendingFlows(connections, db);
  return {
    connections: healedConnections.map(toState),
    pendingProposals,
    capabilities: {
      netease: true,
      outlook: isOutlookConfigured(),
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

function outlookRedirectUri(port: number): string {
  return `http://${OUTLOOK_CALLBACK_HOST}:${port}${OUTLOOK_CALLBACK_PATH}`;
}

/**
 * Start a Microsoft public-client OAuth flow. The client id comes only from
 * deployment configuration (VOCATRYA_OUTLOOK_CLIENT_ID); users never paste
 * application metadata or secrets.
 */
export async function startOutlookConnect(input: {
  userId: string;
  db?: Db;
}): Promise<{ authorizationUrl: string }> {
  const db = input.db ?? prisma;
  const clientId = outlookClientId();
  if (!clientId) throw new EmailError(EMAIL_ERROR.OAUTH_NOT_CONFIGURED);

  const port = await ensureOutlookCallbackListener([0], handleOutlookOAuthCallback);
  const redirectUri = outlookRedirectUri(port);
  const { verifier, challenge } = generateOutlookPkce();
  const state = generateOutlookState();
  const flow: OutlookPendingFlow = {
    v: 1,
    state,
    codeVerifier: verifier,
    redirectUri,
    clientId,
    expiresAt: Date.now() + OUTLOOK_OAUTH_PENDING_TTL_MS,
  };
  const sealed = await sealOutlookPendingFlow(flow);
  const stateHash = hashOutlookPendingState(state);

  // S2 keeps the UI to one Outlook row per user even though the schema already
  // supports multiple accounts. Reconnect/reauth reuses that row so stale
  // pending callbacks cannot create parallel account rows.
  const existing = await db.emailConnection.findFirst({
    where: { userId: input.userId, provider: "OUTLOOK" },
    orderBy: { createdAt: "asc" },
  });
  const pendingData = {
    pendingCipher: sealed.pendingCipher,
    pendingIv: sealed.pendingIv,
    pendingStateHash: stateHash,
    lastError: null,
  };
  if (existing) {
    const updated = await db.emailConnection.updateMany({
      where: { id: existing.id, revision: existing.revision },
      data: { ...pendingData, revision: { increment: 1 } },
    });
    if (updated.count !== 1) {
      throw new EmailError(EMAIL_ERROR.OAUTH_STATE_MISMATCH);
    }
  } else {
    await db.emailConnection.create({
      data: {
        userId: input.userId,
        provider: "OUTLOOK",
        accountEmail: `pending:${randomUUID()}`,
        status: "DISCONNECTED",
        ...pendingData,
      },
    });
  }

  return {
    authorizationUrl: buildOutlookAuthorizationUrl({
      clientId,
      redirectUri,
      state,
      codeChallenge: challenge,
    }),
  };
}

function classifyAuthorizationError(input: {
  error?: string;
  errorDescription?: string;
  errorSubcode?: string;
}): EmailError {
  const text = [input.error, input.errorDescription, input.errorSubcode]
    .filter((value): value is string => typeof value === "string")
    .join(" ");
  if (isOutlookUnsupportedAccountText(text)) {
    return new EmailError(EMAIL_ERROR.OAUTH_UNSUPPORTED_ACCOUNT);
  }
  if (isOutlookAdminConsentText(text)) {
    return new EmailError(EMAIL_ERROR.OAUTH_ADMIN_CONSENT_REQUIRED);
  }
  if (input.error === "access_denied") {
    return new EmailError(EMAIL_ERROR.OAUTH_DENIED);
  }
  return new EmailError(EMAIL_ERROR.OAUTH_FAILED);
}

function scopeIsReadOnlyAndSufficient(scope: string | undefined): boolean {
  if (!scope) return true;
  // Entra sometimes serializes scopes in resource-encoded form
  // (https%3A%2F%2Fgraph.microsoft.com%2Fmail.read). Decode for validation
  // only; the original response string is what we persist as grantedScope.
  let normalized = scope.toLowerCase();
  try {
    normalized = decodeURIComponent(normalized);
  } catch {
    // Keep the undecoded form; the read-only checks below will fail closed.
  }
  if (
    /mail\.readwrite|mail\.send|calendars\./i.test(normalized)
  ) {
    return false;
  }
  return /(?:^|\s)(?:https:\/\/graph\.microsoft\.com\/)?mail\.read(?=\s|$)/i.test(
    normalized,
  );
}

async function clearOutlookPendingWithError(
  db: Db,
  row: EmailConnectionRow,
  code: string,
): Promise<void> {
  await db.emailConnection.updateMany({
    where: {
      id: row.id,
      revision: row.revision,
      pendingCipher: row.pendingCipher,
      pendingStateHash: row.pendingStateHash,
    },
    data: {
      pendingCipher: null,
      pendingIv: null,
      pendingStateHash: null,
      lastError: code,
      revision: { increment: 1 },
    },
  });
}

/**
 * Complete the loopback OAuth callback. Every write is conditional on the
 * exact pending cipher+state+revision read at the start, so a disconnect,
 * a restarted flow, or a duplicate callback cannot be overwritten by a late
 * token endpoint response.
 */
export async function handleOutlookOAuthCallback(input: {
  code?: string;
  state?: string;
  error?: string;
  errorDescription?: string;
  errorSubcode?: string;
  db?: Db;
}): Promise<{ connected: boolean }> {
  const db = input.db ?? prisma;
  if (!input.state) return { connected: false };
  const stateHash = hashOutlookPendingState(input.state);
  const row = await db.emailConnection.findFirst({
    where: { provider: "OUTLOOK", pendingStateHash: stateHash },
  });
  if (!row) return { connected: false };

  try {
    const pending = await loadOutlookPendingFlow(row);
    if (!pending || pending.state !== input.state) {
      await clearOutlookPendingWithError(db, row, EMAIL_ERROR.OAUTH_STATE_MISMATCH);
      return { connected: false };
    }
    if (pending.expiresAt < Date.now()) {
      await clearOutlookPendingWithError(db, row, EMAIL_ERROR.OAUTH_FLOW_EXPIRED);
      return { connected: false };
    }
    if (input.error) {
      const classified = classifyAuthorizationError(input);
      await clearOutlookPendingWithError(db, row, classified.code);
      return { connected: false };
    }
    if (!input.code) {
      await clearOutlookPendingWithError(db, row, EMAIL_ERROR.OAUTH_FAILED);
      return { connected: false };
    }

    try {
      const tokens = await exchangeOutlookAuthorizationCode({
        code: input.code,
        redirectUri: pending.redirectUri,
        codeVerifier: pending.codeVerifier,
        clientId: pending.clientId,
      });
      if (!scopeIsReadOnlyAndSufficient(tokens.scope)) {
        throw new EmailError(EMAIL_ERROR.OAUTH_SCOPE_MISSING);
      }
      // Verify the grant immediately and bind the row to the real mailbox.
      // /me is a GET and uses only the User.Read delegated permission.
      const profile = await fetchOutlookProfile(tokens.accessToken);
      const sealed = await sealCredential({
        v: 1,
        kind: "MICROSOFT_OAUTH",
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
        scope: tokens.scope,
        clientId: pending.clientId,
      });
      const now = new Date();
      // A different Microsoft account on the reused row invalidates the old
      // account's cursor and scan cache. Clean it before the CAS commit so a
      // sync can never observe the new account with the old account cursor;
      // if the CAS later loses a race, losing only derived cache is safe.
      const accountChanged =
        row.accountEmail !== profile.accountEmail ||
        (row.providerAccountId !== null &&
          row.providerAccountId !== profile.providerAccountId);
      if (accountChanged) {
        await db.emailMessageScan.deleteMany({ where: { connectionId: row.id } });
        await db.emailSyncState.deleteMany({ where: { connectionId: row.id } });
      }
      const committed = await db.emailConnection.updateMany({
        where: {
          id: row.id,
          revision: row.revision,
          pendingCipher: row.pendingCipher,
          pendingStateHash: row.pendingStateHash,
        },
        data: {
          accountEmail: profile.accountEmail,
          providerAccountId: profile.providerAccountId,
          displayName: profile.displayName,
          status: "CONNECTED",
          grantedScope: tokens.scope ?? null,
          encryptedCredential: sealed.encryptedCredential,
          credentialIv: sealed.credentialIv,
          connectedAt: now,
          lastVerifiedAt: now,
          lastError: null,
          pendingCipher: null,
          pendingIv: null,
          pendingStateHash: null,
          revision: { increment: 1 },
        },
      });
      if (committed.count !== 1) return { connected: false };
      return { connected: true };
    } catch (error) {
      const code = isEmailError(error) ? error.code : EMAIL_ERROR.OAUTH_FAILED;
      await clearOutlookPendingWithError(db, row, code);
      return { connected: false };
    }
  } finally {
    // A stale callback must not close the listener of a newer pending flow.
    const current = await db.emailConnection.findFirst({
      where: { id: row.id },
      select: { pendingStateHash: true },
    });
    if (!current?.pendingStateHash) closeOutlookCallbackListener();
  }
}

/**
 * Disconnect: wipe the sealed credential, sync cursor and scan cache
 * (connection-local derived state). Proposals survive — they are minimized
 * user decision facts, not credential-bearing data.
 *
 * Microsoft does not expose a public client token-revocation endpoint
 * equivalent to RFC 7009 for these delegated refresh tokens, so remote
 * revocation is necessarily user-account-side; locally the grant is unusable
 * immediately because the only token bundle is erased.
 */
export async function disconnectEmailConnection(input: {
  userId: string;
  connectionId: string;
  db?: Db;
}): Promise<EmailExtensionState> {
  const db = input.db ?? prisma;
  const owned = await db.emailConnection.findFirst({
    where: { id: input.connectionId, userId: input.userId },
    select: { id: true, provider: true },
  });
  if (!owned) {
    throw new EmailError(EMAIL_ERROR.CONNECTION_NOT_FOUND);
  }

  // Mark disconnected first: the revision increment is the CAS token that
  // prevents in-flight OAuth/refresh/sync completions from resealing or
  // re-activating this row while derived state is being wiped.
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
  await db.emailMessageScan.deleteMany({
    where: { connectionId: input.connectionId },
  });
  await db.emailSyncState.deleteMany({
    where: { connectionId: input.connectionId },
  });
  if (owned.provider === "OUTLOOK") closeOutlookCallbackListener();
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
