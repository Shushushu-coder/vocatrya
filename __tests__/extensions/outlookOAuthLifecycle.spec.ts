// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeOutlookCallbackListener,
  outlookCallbackListenerPort,
} from "@/lib/extensions/email/outlookCallbackServer";
import {
  OUTLOOK_CALLBACK_PATH,
  OUTLOOK_OAUTH_SCOPES,
  buildOutlookAuthorizationUrl,
  generateOutlookPkce,
  hashOutlookPendingState,
  setOutlookOAuthFetch,
} from "@/lib/extensions/email/outlookOAuth";
import {
  disconnectEmailConnection,
  getEmailExtensionState,
  handleOutlookOAuthCallback,
  startOutlookConnect,
} from "@/lib/extensions/email/service";
import {
  resolveOutlookAccessToken,
  setOutlookGraphFetch,
} from "@/lib/extensions/email/outlook";
import {
  loadCredential,
  loadOutlookPendingFlow,
  sealCredential,
  sealOutlookPendingFlow,
  type OutlookPendingFlow,
} from "@/lib/extensions/email/store";
import { EMAIL_ERROR } from "@/lib/extensions/email/types";

process.env.ENCRYPTION_KEY = "isolated-outlook-lifecycle-test";
process.env.VOCATRYA_OUTLOOK_CLIENT_ID =
  "11111111-2222-4333-8444-555555555555";

type Row = {
  id: string;
  userId: string;
  provider: string;
  accountEmail: string;
  status: string;
  revision: number;
  encryptedCredential: string | null;
  credentialIv: string | null;
  pendingCipher: string | null;
  pendingIv: string | null;
  pendingStateHash: string | null;
  [key: string]: unknown;
};

function clone<T>(value: T): T {
  return structuredClone(value);
}

function project(row: Row, select?: Record<string, true>) {
  const source = clone(row);
  if (!select) return source;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(select)) out[key] = source[key];
  return out;
}

function applyData(row: Row, data: Record<string, unknown>) {
  for (const [key, value] of Object.entries(data)) {
    if (
      value &&
      typeof value === "object" &&
      "increment" in value &&
      typeof (value as { increment?: unknown }).increment === "number"
    ) {
      row[key] = Number(row[key] ?? 0) + (value as { increment: number }).increment;
    } else {
      row[key] = value;
    }
  }
}

function makeDb(row: Row) {
  const matches = (where: Record<string, unknown> = {}) =>
    Object.entries(where).every(([key, value]) => row[key] === value);
  const db = {
    emailConnection: {
      findFirst: vi.fn(
        async ({ where, select }: { where?: Record<string, unknown>; select?: Record<string, true> }) =>
          matches(where) ? project(row, select) : null,
      ),
      findMany: vi.fn(async () => [clone(row)]),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        Object.assign(row, data);
        return clone(row);
      }),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        applyData(row, data);
        return clone(row);
      }),
      updateMany: vi.fn(
        async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
          if (!matches(where)) return { count: 0 };
          applyData(row, data);
          return { count: 1 };
        },
      ),
    },
    emailSyncState: {
      deleteMany: vi.fn(async () => ({ count: 1 })),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    emailMessageScan: {
      deleteMany: vi.fn(async () => ({ count: 1 })),
    },
    emailIntakeProposal: {
      findMany: vi.fn(async () => []),
    },
    jobOpportunity: {},
  };
  return db;
}

async function fixture(options: { expired?: boolean; connected?: boolean } = {}) {
  const flow: OutlookPendingFlow = {
    v: 1,
    state: "flow-state",
    codeVerifier: "test-verifier",
    redirectUri: `http://localhost:43880${OUTLOOK_CALLBACK_PATH}`,
    clientId: process.env.VOCATRYA_OUTLOOK_CLIENT_ID!,
    expiresAt: Date.now() + (options.expired ? -1000 : 60_000),
  };
  const sealed = await sealOutlookPendingFlow(flow);
  const row: Row = {
    id: "outlook-connection-1",
    userId: "oauth-test",
    provider: "OUTLOOK",
    accountEmail: options.connected ? "seeker@outlook.com" : "pending:test",
    providerAccountId: null,
    displayName: null,
    status: options.connected ? "CONNECTED" : "DISCONNECTED",
    revision: 7,
    encryptedCredential: null,
    credentialIv: null,
    grantedScope: null,
    pendingCipher: sealed.pendingCipher,
    pendingIv: sealed.pendingIv,
    pendingStateHash: hashOutlookPendingState(flow.state),
    connectedAt: null,
    lastSyncAt: null,
    lastVerifiedAt: null,
    lastError: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  };
  return { row, flow, db: makeDb(row) };
}

type TokenRequest = { body: URLSearchParams; init?: RequestInit };

function installMicrosoftFetch(input: {
  tokenBody?: Record<string, unknown>;
  tokenStatus?: number;
  gate?: { reached: Promise<void>; waiting: Promise<void>; arrive: () => void };
  onToken?: (request: TokenRequest) => void;
} = {}) {
  const tokenRequests: TokenRequest[] = [];
  const graphCalls: Array<{ url: string; method: string }> = [];
  setOutlookOAuthFetch(async (_url, init) => {
    const request = {
      body: new URLSearchParams(String(init?.body ?? "")),
      init,
    };
    tokenRequests.push(request);
    input.onToken?.(request);
    if (input.gate) {
      input.gate.arrive();
      await input.gate.waiting;
    }
    return Response.json(
      input.tokenBody ?? {
        access_token: "new-access-token",
        refresh_token: "new-refresh-token",
        expires_in: 3600,
        scope: OUTLOOK_OAUTH_SCOPES,
      },
      { status: input.tokenStatus ?? 200 },
    );
  });
  setOutlookGraphFetch(async (url, init) => {
    graphCalls.push({ url: String(url), method: init?.method ?? "GET" });
    return Response.json({
      id: "entra-user-1",
      displayName: "Seeker",
      mail: "Seeker@Outlook.com",
      userPrincipalName: "seeker@example.org",
    });
  });
  return { tokenRequests, graphCalls };
}

function gate() {
  let arrive!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { reached, waiting, arrive, release };
}

afterEach(() => {
  closeOutlookCallbackListener();
});

describe("Outlook OAuth public-client flow", () => {
  it("builds a common-tenant PKCE authorization URL with only read-only scopes", () => {
    const { verifier, challenge } = generateOutlookPkce();
    const url = new URL(
      buildOutlookAuthorizationUrl({
        clientId: process.env.VOCATRYA_OUTLOOK_CLIENT_ID!,
        redirectUri: `http://localhost:43880${OUTLOOK_CALLBACK_PATH}`,
        state: "state-1",
        codeChallenge: challenge,
      }),
    );
    expect(url.origin + url.pathname).toBe(
      "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    );
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBe(challenge);
    expect(verifier).not.toBe(challenge);
    const scopes = (url.searchParams.get("scope") ?? "").split(/\s+/);
    expect(scopes).toContain("Mail.Read");
    expect(scopes).toContain("offline_access");
    expect(scopes).not.toContain("Mail.ReadWrite");
    expect(scopes).not.toContain("Mail.Send");
    expect(scopes.some((scope) => scope.startsWith("Calendars."))).toBe(false);
    expect(url.searchParams.has("client_secret")).toBe(false);
  });

  it("starts a loopback flow, seals state/verifier, and never exposes plaintext in the row", async () => {
    const { row, db } = await fixture();
    row.pendingCipher = null;
    row.pendingIv = null;
    row.pendingStateHash = null;

    const result = await startOutlookConnect({ userId: "oauth-test", db: db as never });

    const url = new URL(result.authorizationUrl);
    const redirect = new URL(url.searchParams.get("redirect_uri")!);
    expect(redirect.hostname).toBe("localhost");
    expect(redirect.pathname).toBe(OUTLOOK_CALLBACK_PATH);
    expect(outlookCallbackListenerPort()).toBe(Number(redirect.port));
    expect(row.pendingCipher).toEqual(expect.any(String));
    expect(row.pendingStateHash).toBe(url.searchParams.get("state") ? hashOutlookPendingState(url.searchParams.get("state")!) : null);
    const pending = await loadOutlookPendingFlow(row);
    expect(pending?.state).toBe(url.searchParams.get("state"));
    expect(pending?.codeVerifier).toEqual(expect.any(String));
    expect(String(row.pendingCipher)).not.toContain(pending!.codeVerifier);
    expect(String(row.pendingCipher)).not.toContain(pending!.state);
  });

  it("completes callback, verifies /me with GET, binds the mailbox and seals the token bundle", async () => {
    const { row, flow, db } = await fixture();
    const fetchState = installMicrosoftFetch();
    const result = await handleOutlookOAuthCallback({
      code: "auth-code",
      state: flow.state,
      db: db as never,
    });

    expect(result).toEqual({ connected: true });
    expect(row.status).toBe("CONNECTED");
    expect(row.accountEmail).toBe("seeker@outlook.com");
    expect(row.providerAccountId).toBe("entra-user-1");
    expect(row.pendingCipher).toBeNull();
    expect(row.pendingStateHash).toBeNull();
    expect(row.encryptedCredential).toEqual(expect.any(String));
    expect(String(row.encryptedCredential)).not.toContain("new-access-token");
    expect(String(row.encryptedCredential)).not.toContain("new-refresh-token");
    expect(row.revision).toBe(8);

    expect(fetchState.tokenRequests).toHaveLength(1);
    const tokenBody = fetchState.tokenRequests[0].body;
    expect(tokenBody.get("grant_type")).toBe("authorization_code");
    expect(tokenBody.get("code_verifier")).toBe(flow.codeVerifier);
    expect(tokenBody.get("redirect_uri")).toBe(flow.redirectUri);
    expect(tokenBody.has("client_secret")).toBe(false);
    expect(fetchState.graphCalls).toHaveLength(1);
    expect(fetchState.graphCalls[0].method).toBe("GET");

    const credential = await loadCredential(row);
    expect(credential).toMatchObject({
      kind: "MICROSOFT_OAUTH",
      accessToken: "new-access-token",
      refreshToken: "new-refresh-token",
    });
  });

  it("accepts Microsoft's resource-encoded Mail.Read scope spelling", async () => {
    const { row, flow, db } = await fixture();
    installMicrosoftFetch({
      tokenBody: {
        access_token: "encoded-scope-access",
        refresh_token: "encoded-scope-refresh",
        expires_in: 3600,
        scope: "openid profile User.Read https%3A%2F%2Fgraph.microsoft.com%2Fmail.read",
      },
    });
    await expect(
      handleOutlookOAuthCallback({ code: "auth-code", state: flow.state, db: db as never }),
    ).resolves.toEqual({ connected: true });
    expect(row.status).toBe("CONNECTED");
  });

  it("same-account reauthorization preserves the derived cursor and scan cache", async () => {
    const { row, flow, db } = await fixture({ connected: true });
    row.providerAccountId = "entra-user-1";
    installMicrosoftFetch();
    await expect(
      handleOutlookOAuthCallback({ code: "auth-code", state: flow.state, db: db as never }),
    ).resolves.toEqual({ connected: true });
    expect(db.emailMessageScan.deleteMany).not.toHaveBeenCalled();
    expect(db.emailSyncState.deleteMany).not.toHaveBeenCalled();
  });

  it("rejects over-privileged or missing Mail.Read scopes without saving credentials", async () => {
    const { row, flow, db } = await fixture();
    installMicrosoftFetch({
      tokenBody: {
        access_token: "over-privileged",
        refresh_token: "refresh",
        expires_in: 3600,
        scope: "openid profile User.Read Mail.ReadWrite Mail.Send",
      },
    });
    await expect(
      handleOutlookOAuthCallback({ code: "auth-code", state: flow.state, db: db as never }),
    ).resolves.toEqual({ connected: false });
    expect(row.status).toBe("DISCONNECTED");
    expect(row.lastError).toBe(EMAIL_ERROR.OAUTH_SCOPE_MISSING);
    expect(row.encryptedCredential).toBeNull();
    expect(row.pendingCipher).toBeNull();
  });

  it.each([
    {
      name: "user denial",
      input: { error: "access_denied", errorDescription: "cancelled" },
      code: EMAIL_ERROR.OAUTH_DENIED,
    },
    {
      name: "admin consent",
      input: { error: "access_denied", errorDescription: "AADSTS65001 admin consent required" },
      code: EMAIL_ERROR.OAUTH_ADMIN_CONSENT_REQUIRED,
    },
    {
      name: "unsupported account",
      input: { error: "unauthorized_client", errorDescription: "AADSTS500200 personal Microsoft accounts are not supported" },
      code: EMAIL_ERROR.OAUTH_UNSUPPORTED_ACCOUNT,
    },
  ])("classifies callback $name and clears pending state", async ({ input, code }) => {
    const { row, flow, db } = await fixture();
    const result = await handleOutlookOAuthCallback({
      state: flow.state,
      ...input,
      db: db as never,
    });
    expect(result).toEqual({ connected: false });
    expect(row.lastError).toBe(code);
    expect(row.pendingCipher).toBeNull();
    expect(row.encryptedCredential).toBeNull();
  });

  it("ignores an unknown state without touching the pending flow", async () => {
    const { row, db } = await fixture();
    const before = String(row.pendingCipher);
    await expect(
      handleOutlookOAuthCallback({ code: "auth-code", state: "wrong-state", db: db as never }),
    ).resolves.toEqual({ connected: false });
    expect(row.pendingCipher).toBe(before);
    expect(row.lastError).toBeNull();
  });

  it("rejects a callback whose state hash matches but whose sealed state differs", async () => {
    const { row, db } = await fixture();
    // The lookup hash is for callback-state, while the sealed verifier belongs
    // to flow-state. This simulates a corrupted/stale pending row.
    row.pendingStateHash = hashOutlookPendingState("callback-state");
    const result = await handleOutlookOAuthCallback({
      code: "auth-code",
      state: "callback-state",
      db: db as never,
    });
    expect(result).toEqual({ connected: false });
    expect(row.lastError).toBe(EMAIL_ERROR.OAUTH_STATE_MISMATCH);
    expect(row.pendingCipher).toBeNull();
    expect(row.encryptedCredential).toBeNull();
  });

  it("rejects an expired callback flow without exchanging the code", async () => {
    const { row, flow, db } = await fixture({ expired: true });
    const fetchState = installMicrosoftFetch();
    const result = await handleOutlookOAuthCallback({
      code: "auth-code",
      state: flow.state,
      db: db as never,
    });
    expect(result).toEqual({ connected: false });
    expect(row.lastError).toBe(EMAIL_ERROR.OAUTH_FLOW_EXPIRED);
    expect(row.pendingCipher).toBeNull();
    expect(fetchState.tokenRequests).toHaveLength(0);
  });
});

describe("Outlook OAuth lifecycle races", () => {
  it("heals an expired pending flow so the account can reconnect", async () => {
    const { row, db } = await fixture({ expired: true });
    const state = await getEmailExtensionState("oauth-test", db as never);
    expect(state.connections[0]?.status).toBe("DISCONNECTED");
    expect(row.pendingCipher).toBeNull();
    expect(row.pendingStateHash).toBeNull();
  });

  it("keeps an active pending flow in CONNECTING", async () => {
    const { row, db } = await fixture();
    const state = await getEmailExtensionState("oauth-test", db as never);
    expect(state.connections[0]?.status).toBe("CONNECTING");
    expect(state.connections[0]?.oauthPending).toBe(true);
    expect(row.pendingCipher).not.toBeNull();
    expect(db.emailConnection.updateMany).not.toHaveBeenCalled();
  });

  it("does not clear a newer flow while healing an abandoned unreadable flow", async () => {
    const { row, db } = await fixture();
    row.pendingCipher = "unreadable-old-flow";
    const update = db.emailConnection.updateMany.getMockImplementation()!;
    db.emailConnection.updateMany.mockImplementationOnce(async (args) => {
      row.pendingCipher = "new-sealed-flow";
      row.pendingIv = "new-iv";
      row.pendingStateHash = "new-state-hash";
      return update(args);
    });
    const state = await getEmailExtensionState("oauth-test", db as never);
    expect(state.connections[0]?.oauthPending).toBe(true);
    expect(row.pendingCipher).toBe("new-sealed-flow");
    expect(row.pendingStateHash).toBe("new-state-hash");
  });

  it("does not restore credentials when disconnect occurs during code exchange", async () => {
    const { row, flow, db } = await fixture();
    const race = gate();
    installMicrosoftFetch({ gate: { reached: race.reached, waiting: race.waiting, arrive: race.arrive } });
    const callback = handleOutlookOAuthCallback({
      code: "auth-code",
      state: flow.state,
      db: db as never,
    });
    await race.reached;
    await disconnectEmailConnection({
      userId: "oauth-test",
      connectionId: row.id as string,
      db: db as never,
    });
    race.release();
    await expect(callback).resolves.toEqual({ connected: false });
    expect(row.status).toBe("DISCONNECTED");
    expect(row.encryptedCredential).toBeNull();
    expect(row.pendingCipher).toBeNull();
  });

  it("does not consume a newer authorization flow when an old callback finishes", async () => {
    const { row, flow, db } = await fixture();
    const race = gate();
    installMicrosoftFetch({ gate: { reached: race.reached, waiting: race.waiting, arrive: race.arrive } });
    const callback = handleOutlookOAuthCallback({
      code: "auth-code",
      state: flow.state,
      db: db as never,
    });
    await race.reached;
    row.pendingCipher = "new-sealed-flow";
    row.pendingIv = "new-iv";
    row.pendingStateHash = "new-state-hash";
    row.revision = 8;
    race.release();
    await expect(callback).resolves.toEqual({ connected: false });
    expect(row.pendingCipher).toBe("new-sealed-flow");
    expect(row.pendingStateHash).toBe("new-state-hash");
    expect(row.encryptedCredential).toBeNull();
  });

  it("refreshes an expired token single-flight and reseals the rotated bundle", async () => {
    const { row, db } = await fixture({ connected: true });
    row.pendingCipher = null;
    row.pendingIv = null;
    row.pendingStateHash = null;
    const sealed = await sealCredential({
      v: 1,
      kind: "MICROSOFT_OAUTH",
      accessToken: "expired-access",
      refreshToken: "old-refresh",
      expiresAt: Date.now() - 1000,
      scope: OUTLOOK_OAUTH_SCOPES,
      clientId: process.env.VOCATRYA_OUTLOOK_CLIENT_ID!,
    });
    row.encryptedCredential = sealed.encryptedCredential;
    row.credentialIv = sealed.credentialIv;
    const fetchState = installMicrosoftFetch();

    const [first, second] = await Promise.all([
      resolveOutlookAccessToken({ connection: row, db: db as never }),
      resolveOutlookAccessToken({ connection: row, db: db as never }),
    ]);

    expect(first).toBe("new-access-token");
    expect(second).toBe("new-access-token");
    expect(fetchState.tokenRequests).toHaveLength(1);
    expect(fetchState.tokenRequests[0].body.get("grant_type")).toBe("refresh_token");
    expect(fetchState.tokenRequests[0].body.get("refresh_token")).toBe("old-refresh");
    expect(fetchState.tokenRequests[0].body.has("client_secret")).toBe(false);
    expect(row.revision).toBe(8);
    await expect(loadCredential(row)).resolves.toMatchObject({
      accessToken: "new-access-token",
      refreshToken: "new-refresh-token",
    });
  });

  it("maps invalid_grant refresh to REAUTH_REQUIRED and erases the grant", async () => {
    const { row, db } = await fixture({ connected: true });
    row.pendingCipher = null;
    row.pendingIv = null;
    row.pendingStateHash = null;
    const sealed = await sealCredential({
      v: 1,
      kind: "MICROSOFT_OAUTH",
      accessToken: "expired-access",
      refreshToken: "revoked-refresh",
      expiresAt: Date.now() - 1000,
      clientId: process.env.VOCATRYA_OUTLOOK_CLIENT_ID!,
    });
    row.encryptedCredential = sealed.encryptedCredential;
    row.credentialIv = sealed.credentialIv;
    installMicrosoftFetch({
      tokenStatus: 400,
      tokenBody: { error: "invalid_grant", error_description: "refresh token revoked" },
    });

    await expect(
      resolveOutlookAccessToken({ connection: row, db: db as never }),
    ).rejects.toMatchObject({ code: EMAIL_ERROR.REAUTH_REQUIRED });
    expect(row.status).toBe("REAUTH_REQUIRED");
    expect(row.encryptedCredential).toBeNull();
    expect(row.credentialIv).toBeNull();
    expect(row.lastError).toBe(EMAIL_ERROR.REAUTH_REQUIRED);
  });

  it("does not reseal a refreshed grant after disconnect", async () => {
    const { row, db } = await fixture({ connected: true });
    row.pendingCipher = null;
    row.pendingIv = null;
    row.pendingStateHash = null;
    const sealed = await sealCredential({
      v: 1,
      kind: "MICROSOFT_OAUTH",
      accessToken: "expired-access",
      refreshToken: "old-refresh",
      expiresAt: Date.now() - 1000,
      clientId: process.env.VOCATRYA_OUTLOOK_CLIENT_ID!,
    });
    row.encryptedCredential = sealed.encryptedCredential;
    row.credentialIv = sealed.credentialIv;
    const race = gate();
    installMicrosoftFetch({ gate: { reached: race.reached, waiting: race.waiting, arrive: race.arrive } });

    const refresh = resolveOutlookAccessToken({ connection: row, db: db as never });
    const rejection = expect(refresh).rejects.toMatchObject({ code: EMAIL_ERROR.NOT_CONNECTED });
    await race.reached;
    await disconnectEmailConnection({
      userId: "oauth-test",
      connectionId: row.id as string,
      db: db as never,
    });
    race.release();
    await rejection;
    expect(row.status).toBe("DISCONNECTED");
    expect(row.encryptedCredential).toBeNull();
  });

  it("classifies undecryptable credential material as unreadable", async () => {
    await expect(
      loadCredential({ encryptedCredential: "not-a-valid-ciphertext", credentialIv: "broken.iv" }),
    ).rejects.toMatchObject({ code: EMAIL_ERROR.SECRET_UNREADABLE });
  });
});
