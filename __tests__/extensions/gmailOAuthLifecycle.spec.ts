// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeGmailCallbackListener,
  gmailCallbackListenerPort,
} from "@/lib/extensions/email/gmailCallbackServer";
import {
  GMAIL_CALLBACK_PATH,
  GMAIL_OAUTH_SCOPES,
  GMAIL_READONLY_SCOPE,
  buildGmailAuthorizationUrl,
  decodeGoogleIdToken,
  generateGmailPkce,
  hashGmailPendingState,
  setGmailOAuthFetch,
} from "@/lib/extensions/email/gmailOAuth";
import {
  disconnectEmailConnection,
  getEmailExtensionState,
  gmailScopeIsReadOnlyAndSufficient,
  handleGmailOAuthCallback,
  startGmailConnect,
} from "@/lib/extensions/email/service";
import {
  resolveGmailAccessToken,
  setGmailApiFetch,
} from "@/lib/extensions/email/gmail";
import {
  loadCredential,
  loadOAuthPendingFlow,
  sealCredential,
  sealOAuthPendingFlow,
  type OAuthPendingFlow,
} from "@/lib/extensions/email/store";
import { EMAIL_ERROR } from "@/lib/extensions/email/types";

process.env.ENCRYPTION_KEY = "isolated-gmail-lifecycle-test";
const CLIENT_ID =
  "123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com";
process.env.VOCATRYA_GMAIL_CLIENT_ID = CLIENT_ID;
delete process.env.VOCATRYA_GMAIL_CLIENT_SECRET;

function mintIdToken(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.signature`;
}

function googleIdentity(overrides: Record<string, unknown> = {}) {
  return mintIdToken({
    iss: "https://accounts.google.com",
    aud: CLIENT_ID,
    sub: "google-user-1",
    email: "seeker@gmail.com",
    exp: Math.floor(Date.now() / 1000) + 600,
    ...overrides,
  });
}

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
  const flow: OAuthPendingFlow = {
    v: 1,
    state: "flow-state",
    codeVerifier: "test-verifier",
    redirectUri: `http://127.0.0.1:43880${GMAIL_CALLBACK_PATH}`,
    clientId: CLIENT_ID,
    expiresAt: Date.now() + (options.expired ? -1000 : 60_000),
  };
  const sealed = await sealOAuthPendingFlow(flow);
  const row: Row = {
    id: "gmail-connection-1",
    userId: "oauth-test",
    provider: "GMAIL",
    accountEmail: options.connected ? "seeker@gmail.com" : "pending:test",
    providerAccountId: null,
    displayName: null,
    status: options.connected ? "CONNECTED" : "DISCONNECTED",
    revision: 7,
    encryptedCredential: null,
    credentialIv: null,
    grantedScope: null,
    pendingCipher: sealed.pendingCipher,
    pendingIv: sealed.pendingIv,
    pendingStateHash: hashGmailPendingState(flow.state),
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

function installGoogleFetch(input: {
  tokenBody?: Record<string, unknown>;
  tokenStatus?: number;
  gate?: { reached: Promise<void>; waiting: Promise<void>; arrive: () => void };
  onToken?: (request: TokenRequest) => void;
} = {}) {
  const tokenRequests: TokenRequest[] = [];
  const apiCalls: Array<{ url: string; method: string }> = [];
  const revokeCalls: Array<{ url: string; body: URLSearchParams }> = [];
  setGmailOAuthFetch(async (url, init) => {
    if (String(url).includes("revoke")) {
      revokeCalls.push({
        url: String(url),
        body: new URLSearchParams(String(init?.body ?? "")),
      });
      return new Response(null, { status: 200 });
    }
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
        scope: GMAIL_OAUTH_SCOPES,
        id_token: googleIdentity(),
      },
      { status: input.tokenStatus ?? 200 },
    );
  });
  setGmailApiFetch(async (url, init) => {
    apiCalls.push({ url: String(url), method: init?.method ?? "GET" });
    return Response.json({
      emailAddress: "Seeker@Gmail.com",
      messagesTotal: 10,
      threadsTotal: 8,
      historyId: "7700",
    });
  });
  return { tokenRequests, apiCalls, revokeCalls };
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
  closeGmailCallbackListener();
  delete process.env.VOCATRYA_GMAIL_CLIENT_SECRET;
});

describe("Gmail OAuth public desktop-client flow", () => {
  it("builds a loopback-IP PKCE authorization URL with only read-only scopes", () => {
    const { verifier, challenge } = generateGmailPkce();
    const url = new URL(
      buildGmailAuthorizationUrl({
        clientId: CLIENT_ID,
        redirectUri: `http://127.0.0.1:43880${GMAIL_CALLBACK_PATH}`,
        state: "state-1",
        codeChallenge: challenge,
      }),
    );
    expect(url.origin + url.pathname).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth",
    );
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBe(challenge);
    expect(verifier).not.toBe(challenge);
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
    const scopes = (url.searchParams.get("scope") ?? "").split(/\s+/);
    expect(scopes).toContain(GMAIL_READONLY_SCOPE);
    expect(scopes).toContain("openid");
    expect(scopes).not.toContain("https://www.googleapis.com/auth/gmail.modify");
    expect(scopes).not.toContain("https://www.googleapis.com/auth/gmail.send");
    expect(scopes).not.toContain("https://www.googleapis.com/auth/gmail.compose");
    expect(scopes).not.toContain("https://mail.google.com/");
    expect(scopes.some((scope) => scope.includes("calendar"))).toBe(false);
    expect(url.searchParams.has("client_secret")).toBe(false);
  });

  it("starts a loopback flow, seals state/verifier, and never exposes plaintext in the row", async () => {
    const { row, db } = await fixture();
    row.pendingCipher = null;
    row.pendingIv = null;
    row.pendingStateHash = null;

    const result = await startGmailConnect({ userId: "oauth-test", db: db as never });

    const url = new URL(result.authorizationUrl);
    const redirect = new URL(url.searchParams.get("redirect_uri")!);
    // Google desktop clients redirect to a loopback IP literal, never a hostname.
    expect(redirect.hostname).toBe("127.0.0.1");
    expect(redirect.pathname).toBe(GMAIL_CALLBACK_PATH);
    expect(gmailCallbackListenerPort()).toBe(Number(redirect.port));
    expect(row.pendingCipher).toEqual(expect.any(String));
    expect(row.pendingStateHash).toBe(
      hashGmailPendingState(url.searchParams.get("state")!),
    );
    const pending = await loadOAuthPendingFlow(row);
    expect(pending?.state).toBe(url.searchParams.get("state"));
    expect(pending?.codeVerifier).toEqual(expect.any(String));
    expect(String(row.pendingCipher)).not.toContain(pending!.codeVerifier);
    expect(String(row.pendingCipher)).not.toContain(pending!.state);
  });

  it("completes callback, verifies profile with GET, binds the mailbox and seals the token bundle", async () => {
    const { row, flow, db } = await fixture();
    const fetchState = installGoogleFetch();
    const result = await handleGmailOAuthCallback({
      code: "auth-code",
      state: flow.state,
      db: db as never,
    });

    expect(result).toEqual({ connected: true });
    expect(row.status).toBe("CONNECTED");
    expect(row.accountEmail).toBe("seeker@gmail.com");
    expect(row.providerAccountId).toBe("google-user-1");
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
    // No client secret is configured in this environment: the exchange must
    // still be a well-formed public-client PKCE exchange.
    expect(tokenBody.has("client_secret")).toBe(false);
    expect(fetchState.apiCalls).toHaveLength(1);
    expect(fetchState.apiCalls[0].method).toBe("GET");
    expect(fetchState.apiCalls[0].url).toContain("/gmail/v1/users/me/profile");

    const credential = await loadCredential(row);
    expect(credential).toMatchObject({
      kind: "GOOGLE_OAUTH",
      accessToken: "new-access-token",
      refreshToken: "new-refresh-token",
    });
  });

  it("includes the configured desktop client secret in token exchange without ever logging it", async () => {
    process.env.VOCATRYA_GMAIL_CLIENT_SECRET = "desktop-client-secret";
    const { row, flow, db } = await fixture();
    const fetchState = installGoogleFetch();
    await expect(
      handleGmailOAuthCallback({ code: "auth-code", state: flow.state, db: db as never }),
    ).resolves.toEqual({ connected: true });
    expect(fetchState.tokenRequests[0].body.get("client_secret")).toBe("desktop-client-secret");
    expect(String(row.encryptedCredential)).not.toContain("desktop-client-secret");
  });

  it("same-account reauthorization preserves the derived cursor and scan cache", async () => {
    const { row, flow, db } = await fixture({ connected: true });
    row.providerAccountId = "google-user-1";
    installGoogleFetch();
    await expect(
      handleGmailOAuthCallback({ code: "auth-code", state: flow.state, db: db as never }),
    ).resolves.toEqual({ connected: true });
    expect(db.emailMessageScan.deleteMany).not.toHaveBeenCalled();
    expect(db.emailSyncState.deleteMany).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "gmail.modify write scope",
      scope: `openid email ${GMAIL_READONLY_SCOPE} https://www.googleapis.com/auth/gmail.modify`,
    },
    {
      name: "full mail.google.com scope",
      scope: "openid email https://mail.google.com/",
    },
    {
      name: "calendar scope",
      scope: `openid email ${GMAIL_READONLY_SCOPE} https://www.googleapis.com/auth/calendar.readonly`,
    },
    {
      name: "missing gmail.readonly",
      scope: "openid email",
    },
  ])("rejects over-privileged or insufficient scopes ($name) without saving credentials", async ({ scope }) => {
    const { row, flow, db } = await fixture();
    installGoogleFetch({
      tokenBody: {
        access_token: "over-privileged",
        refresh_token: "refresh",
        expires_in: 3600,
        scope,
        id_token: googleIdentity(),
      },
    });
    await expect(
      handleGmailOAuthCallback({ code: "auth-code", state: flow.state, db: db as never }),
    ).resolves.toEqual({ connected: false });
    expect(row.status).toBe("DISCONNECTED");
    expect(row.lastError).toBe(EMAIL_ERROR.OAUTH_SCOPE_MISSING);
    expect(row.encryptedCredential).toBeNull();
    expect(row.pendingCipher).toBeNull();
  });

  it("accepts scope reordering and userinfo identity spellings", async () => {
    const { row, flow, db } = await fixture();
    installGoogleFetch({
      tokenBody: {
        access_token: "reordered",
        refresh_token: "refresh",
        expires_in: 3600,
        scope: `${GMAIL_READONLY_SCOPE} openid https://www.googleapis.com/auth/userinfo.email`,
        id_token: googleIdentity(),
      },
    });
    await expect(
      handleGmailOAuthCallback({ code: "auth-code", state: flow.state, db: db as never }),
    ).resolves.toEqual({ connected: true });
    expect(row.status).toBe("CONNECTED");
  });

  it("rejects a grant whose id_token email contradicts the Gmail profile", async () => {
    const { row, flow, db } = await fixture();
    installGoogleFetch({
      tokenBody: {
        access_token: "mismatched",
        refresh_token: "refresh",
        expires_in: 3600,
        scope: GMAIL_OAUTH_SCOPES,
        id_token: googleIdentity({ email: "someone-else@gmail.com" }),
      },
    });
    await expect(
      handleGmailOAuthCallback({ code: "auth-code", state: flow.state, db: db as never }),
    ).resolves.toEqual({ connected: false });
    expect(row.encryptedCredential).toBeNull();
    expect(row.lastError).toBe(EMAIL_ERROR.OAUTH_FAILED);
  });

  it("classifies access_denied and clears pending state", async () => {
    const { row, flow, db } = await fixture();
    const result = await handleGmailOAuthCallback({
      state: flow.state,
      error: "access_denied",
      errorDescription: "user cancelled or app in testing mode",
      db: db as never,
    });
    expect(result).toEqual({ connected: false });
    expect(row.lastError).toBe(EMAIL_ERROR.OAUTH_DENIED);
    expect(row.pendingCipher).toBeNull();
    expect(row.encryptedCredential).toBeNull();
  });

  it("ignores an unknown state without touching the pending flow", async () => {
    const { row, db } = await fixture();
    const before = String(row.pendingCipher);
    await expect(
      handleGmailOAuthCallback({ code: "auth-code", state: "wrong-state", db: db as never }),
    ).resolves.toEqual({ connected: false });
    expect(row.pendingCipher).toBe(before);
    expect(row.lastError).toBeNull();
  });

  it("rejects a callback whose state hash matches but whose sealed state differs", async () => {
    const { row, db } = await fixture();
    row.pendingStateHash = hashGmailPendingState("callback-state");
    const result = await handleGmailOAuthCallback({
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
    const fetchState = installGoogleFetch();
    const result = await handleGmailOAuthCallback({
      code: "auth-code",
      state: flow.state,
      db: db as never,
    });
    expect(result).toEqual({ connected: false });
    expect(row.lastError).toBe(EMAIL_ERROR.OAUTH_FLOW_EXPIRED);
    expect(row.pendingCipher).toBeNull();
    expect(fetchState.tokenRequests).toHaveLength(0);
  });

  it("fails closed with OAUTH_NOT_CONFIGURED when the client id is absent", async () => {
    const { db } = await fixture();
    const original = process.env.VOCATRYA_GMAIL_CLIENT_ID;
    delete process.env.VOCATRYA_GMAIL_CLIENT_ID;
    try {
      await expect(
        startGmailConnect({ userId: "oauth-test", db: db as never }),
      ).rejects.toMatchObject({ code: EMAIL_ERROR.OAUTH_NOT_CONFIGURED });
    } finally {
      process.env.VOCATRYA_GMAIL_CLIENT_ID = original;
    }
  });
});

describe("Gmail OAuth lifecycle races", () => {
  it("heals an expired pending flow so the account can reconnect", async () => {
    const { row, db } = await fixture({ expired: true });
    const state = await getEmailExtensionState("oauth-test", db as never);
    expect(state.connections[0]?.status).toBe("DISCONNECTED");
    expect(row.pendingCipher).toBeNull();
    expect(row.pendingStateHash).toBeNull();
  });

  it("keeps an active pending flow in CONNECTING and reports gmail capability", async () => {
    const { row, db } = await fixture();
    const state = await getEmailExtensionState("oauth-test", db as never);
    expect(state.connections[0]?.status).toBe("CONNECTING");
    expect(state.connections[0]?.oauthPending).toBe(true);
    expect(state.capabilities.gmail).toBe(true);
    expect(row.pendingCipher).not.toBeNull();
  });

  it("does not restore credentials when disconnect occurs during code exchange", async () => {
    const { row, flow, db } = await fixture();
    const race = gate();
    installGoogleFetch({ gate: { reached: race.reached, waiting: race.waiting, arrive: race.arrive } });
    const callback = handleGmailOAuthCallback({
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
    installGoogleFetch({ gate: { reached: race.reached, waiting: race.waiting, arrive: race.arrive } });
    const callback = handleGmailOAuthCallback({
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
      kind: "GOOGLE_OAUTH",
      accessToken: "expired-access",
      refreshToken: "old-refresh",
      expiresAt: Date.now() - 1000,
      scope: GMAIL_OAUTH_SCOPES,
      clientId: CLIENT_ID,
    });
    row.encryptedCredential = sealed.encryptedCredential;
    row.credentialIv = sealed.credentialIv;
    const fetchState = installGoogleFetch({
      tokenBody: {
        access_token: "rotated-access",
        expires_in: 3600,
        scope: GMAIL_OAUTH_SCOPES,
      },
    });

    const [first, second] = await Promise.all([
      resolveGmailAccessToken({ connection: row, db: db as never }),
      resolveGmailAccessToken({ connection: row, db: db as never }),
    ]);

    expect(first).toBe("rotated-access");
    expect(second).toBe("rotated-access");
    expect(fetchState.tokenRequests).toHaveLength(1);
    expect(fetchState.tokenRequests[0].body.get("grant_type")).toBe("refresh_token");
    expect(fetchState.tokenRequests[0].body.get("refresh_token")).toBe("old-refresh");
    expect(row.revision).toBe(8);
    // Google does not rotate the refresh token on refresh: the old one is kept.
    await expect(loadCredential(row)).resolves.toMatchObject({
      accessToken: "rotated-access",
      refreshToken: "old-refresh",
    });
  });

  it("maps invalid_grant refresh to REAUTH_REQUIRED and erases the grant", async () => {
    const { row, db } = await fixture({ connected: true });
    row.pendingCipher = null;
    row.pendingIv = null;
    row.pendingStateHash = null;
    const sealed = await sealCredential({
      v: 1,
      kind: "GOOGLE_OAUTH",
      accessToken: "expired-access",
      refreshToken: "revoked-refresh",
      expiresAt: Date.now() - 1000,
      clientId: CLIENT_ID,
    });
    row.encryptedCredential = sealed.encryptedCredential;
    row.credentialIv = sealed.credentialIv;
    installGoogleFetch({
      tokenStatus: 400,
      tokenBody: { error: "invalid_grant", error_description: "refresh token revoked" },
    });

    await expect(
      resolveGmailAccessToken({ connection: row, db: db as never }),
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
      kind: "GOOGLE_OAUTH",
      accessToken: "expired-access",
      refreshToken: "old-refresh",
      expiresAt: Date.now() - 1000,
      clientId: CLIENT_ID,
    });
    row.encryptedCredential = sealed.encryptedCredential;
    row.credentialIv = sealed.credentialIv;
    const race = gate();
    installGoogleFetch({ gate: { reached: race.reached, waiting: race.waiting, arrive: race.arrive } });

    const refresh = resolveGmailAccessToken({ connection: row, db: db as never });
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

  it("revokes the Google grant best-effort on disconnect after the local wipe", async () => {
    const { row, db } = await fixture({ connected: true });
    row.pendingCipher = null;
    row.pendingIv = null;
    row.pendingStateHash = null;
    const sealed = await sealCredential({
      v: 1,
      kind: "GOOGLE_OAUTH",
      accessToken: "live-access",
      refreshToken: "live-refresh",
      expiresAt: Date.now() + 3_600_000,
      clientId: CLIENT_ID,
    });
    row.encryptedCredential = sealed.encryptedCredential;
    row.credentialIv = sealed.credentialIv;
    const fetchState = installGoogleFetch();

    await disconnectEmailConnection({
      userId: "oauth-test",
      connectionId: row.id as string,
      db: db as never,
    });

    expect(row.status).toBe("DISCONNECTED");
    expect(row.encryptedCredential).toBeNull();
    expect(fetchState.revokeCalls).toHaveLength(1);
    expect(fetchState.revokeCalls[0].url).toBe("https://oauth2.googleapis.com/revoke");
    // The refresh token carries the whole grant; it is what gets revoked.
    expect(fetchState.revokeCalls[0].body.get("token")).toBe("live-refresh");
  });

  it("still disconnects locally when the revoke endpoint fails", async () => {
    const { row, db } = await fixture({ connected: true });
    row.pendingCipher = null;
    row.pendingIv = null;
    row.pendingStateHash = null;
    const sealed = await sealCredential({
      v: 1,
      kind: "GOOGLE_OAUTH",
      accessToken: "live-access",
      refreshToken: "live-refresh",
      expiresAt: Date.now() + 3_600_000,
      clientId: CLIENT_ID,
    });
    row.encryptedCredential = sealed.encryptedCredential;
    row.credentialIv = sealed.credentialIv;
    setGmailOAuthFetch(async () => {
      throw new Error("network down");
    });

    await expect(
      disconnectEmailConnection({
        userId: "oauth-test",
        connectionId: row.id as string,
        db: db as never,
      }),
    ).resolves.toBeTruthy();
    expect(row.status).toBe("DISCONNECTED");
    expect(row.encryptedCredential).toBeNull();
  });
});

describe("google oauth helpers", () => {
  it("scope whitelist accepts only the exact read-only identity set", () => {
    expect(gmailScopeIsReadOnlyAndSufficient(undefined)).toBe(true);
    expect(gmailScopeIsReadOnlyAndSufficient(GMAIL_OAUTH_SCOPES)).toBe(true);
    expect(
      gmailScopeIsReadOnlyAndSufficient(
        `${GMAIL_READONLY_SCOPE} https://www.googleapis.com/auth/gmail.send`,
      ),
    ).toBe(false);
    expect(
      gmailScopeIsReadOnlyAndSufficient(
        `${GMAIL_READONLY_SCOPE} https://www.googleapis.com/auth/gmail.settings.basic`,
      ),
    ).toBe(false);
    expect(gmailScopeIsReadOnlyAndSufficient("openid email")).toBe(false);
  });

  it("id_token claims bind issuer/audience/expiry and reject garbage", () => {
    expect(decodeGoogleIdToken(googleIdentity(), CLIENT_ID)).toEqual({
      sub: "google-user-1",
      email: "seeker@gmail.com",
    });
    expect(decodeGoogleIdToken(googleIdentity({ iss: "https://evil.example.com" }), CLIENT_ID)).toBeNull();
    expect(decodeGoogleIdToken(googleIdentity({ aud: "other-client" }), CLIENT_ID)).toBeNull();
    expect(
      decodeGoogleIdToken(
        googleIdentity({ exp: Math.floor(Date.now() / 1000) - 3600 }),
        CLIENT_ID,
      ),
    ).toBeNull();
    expect(decodeGoogleIdToken("not-a-jwt", CLIENT_ID)).toBeNull();
    expect(decodeGoogleIdToken("a.b.c", CLIENT_ID)).toBeNull();
  });
});
