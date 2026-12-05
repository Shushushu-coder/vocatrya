import "server-only";

/**
 * Google OAuth for EXT-EMAIL S3. Vocatrya is a public desktop client:
 * authorization-code + PKCE S256, system browser, loopback-IP redirect.
 * Google issues a client secret for desktop clients but treats it as public
 * by design; it is deployment metadata (VOCATRYA_GMAIL_CLIENT_ID /
 * VOCATRYA_GMAIL_CLIENT_SECRET), never a user credential, and never logged.
 *
 * The permission set is deliberately minimal for the read-only intake:
 * openid/email (account identity claims) and gmail.readonly. Do not add
 * gmail.modify, gmail.send, gmail.compose, gmail.insert, mail.google.com,
 * any gmail.settings scope, or any calendar scope here.
 */
import { createHash, randomBytes } from "node:crypto";
import { EMAIL_ERROR, EmailError } from "./types";

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

const DEFAULT_TIMEOUT_MS = 15_000;

export const GMAIL_OAUTH_AUTHORIZE_URL =
  "https://accounts.google.com/o/oauth2/v2/auth";
export const GMAIL_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
export const GMAIL_READONLY_SCOPE =
  "https://www.googleapis.com/auth/gmail.readonly";
export const GMAIL_OAUTH_SCOPES = `openid email ${GMAIL_READONLY_SCOPE}`;
export const GMAIL_OAUTH_PENDING_TTL_MS = 10 * 60 * 1000;
export const GMAIL_TOKEN_REFRESH_LEEWAY_MS = 2 * 60 * 1000;
// Google requires a loopback IP literal (not the localhost hostname) for
// desktop OAuth redirect URIs; the port is ephemeral.
export const GMAIL_CALLBACK_HOST = "127.0.0.1";
export const GMAIL_CALLBACK_PATH = "/extensions/email/gmail/oauth/callback";

const CLIENT_ID_RE = /^[a-z0-9-]+\.apps\.googleusercontent\.com$/i;

function timedFetch(fetchFn: FetchLike): FetchLike {
  return (input, init) =>
    fetchFn(input, {
      ...init,
      signal: init?.signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
}

let gmailOAuthFetch: FetchLike = timedFetch(fetch);

/** Test seam — production never replaces the fetch. */
export function setGmailOAuthFetch(fetchFn: FetchLike) {
  gmailOAuthFetch = timedFetch(fetchFn);
}

/**
 * Public Google desktop-client id. Absence or a malformed value means the
 * Gmail connector is honestly unavailable; it is never a user-credential
 * error.
 */
export function gmailClientId(
  env: Record<string, string | undefined> = process.env as Record<
    string,
    string | undefined
  >,
): string | null {
  const value = env.VOCATRYA_GMAIL_CLIENT_ID?.trim() ?? "";
  return CLIENT_ID_RE.test(value) ? value : null;
}

/**
 * Desktop-client secret when the Google client requires it for token
 * exchange. Google treats installed-app secrets as non-confidential; it is
 * still deployment metadata and is never logged or persisted in plaintext
 * beyond the environment it already lives in.
 */
export function gmailClientSecret(
  env: Record<string, string | undefined> = process.env as Record<
    string,
    string | undefined
  >,
): string | null {
  const value = env.VOCATRYA_GMAIL_CLIENT_SECRET?.trim() ?? "";
  return value === "" ? null : value;
}

export function isGmailConfigured(
  env: Record<string, string | undefined> = process.env as Record<
    string,
    string | undefined
  >,
): boolean {
  return gmailClientId(env) !== null;
}

export function generateGmailPkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function generateGmailState(): string {
  return randomBytes(24).toString("base64url");
}

export function hashGmailPendingState(state: string): string {
  return createHash("sha256").update(`gmail-oauth-state:${state}`).digest("hex");
}

export function buildGmailAuthorizationUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}): string {
  const url = new URL(GMAIL_OAUTH_AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("scope", GMAIL_OAUTH_SCOPES);
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  // offline is required for a refresh token; consent forces Google to return
  // a new refresh token even when the user previously authorized this client,
  // which keeps re-authorization after a disconnect/revoke deterministic.
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  return url.toString();
}

export type GmailTokenResponse = {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  scope?: string;
  idToken?: string;
};

async function readOAuthBody(res: Response): Promise<Record<string, unknown>> {
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function oauthError(
  res: Response,
  body: Record<string, unknown>,
  fallback: string,
): EmailError {
  if (res.status === 429) {
    const retryAfter = Number(res.headers.get("retry-after"));
    return new EmailError(
      EMAIL_ERROR.RATE_LIMITED,
      undefined,
      Number.isFinite(retryAfter) ? retryAfter * 1000 : undefined,
    );
  }
  if (body.error === "invalid_grant") {
    return new EmailError(EMAIL_ERROR.REAUTH_REQUIRED);
  }
  if (body.error === "access_denied") {
    return new EmailError(EMAIL_ERROR.OAUTH_DENIED);
  }
  if (body.error === "invalid_client") {
    return new EmailError(EMAIL_ERROR.OAUTH_NOT_CONFIGURED);
  }
  return new EmailError(
    EMAIL_ERROR.OAUTH_FAILED,
    `${fallback} (${res.status})`,
  );
}

function parseTokenResponse(body: Record<string, unknown>): GmailTokenResponse {
  if (typeof body.access_token !== "string" || body.access_token === "") {
    throw new EmailError(
      EMAIL_ERROR.OAUTH_FAILED,
      "token response missing access_token",
    );
  }
  const expiresIn =
    typeof body.expires_in === "number"
      ? body.expires_in
      : typeof body.expires_in === "string"
        ? Number(body.expires_in)
        : undefined;
  return {
    accessToken: body.access_token,
    refreshToken:
      typeof body.refresh_token === "string" && body.refresh_token !== ""
        ? body.refresh_token
        : undefined,
    expiresAt:
      typeof expiresIn === "number" && Number.isFinite(expiresIn)
        ? Date.now() + expiresIn * 1000
        : undefined,
    scope: typeof body.scope === "string" ? body.scope : undefined,
    idToken:
      typeof body.id_token === "string" && body.id_token !== ""
        ? body.id_token
        : undefined,
  };
}

function clientAuthParams(clientId: string): URLSearchParams {
  const params = new URLSearchParams({ client_id: clientId });
  const secret = gmailClientSecret();
  if (secret) params.set("client_secret", secret);
  return params;
}

async function postTokenRequest(
  params: URLSearchParams,
  fallback: string,
  fetchFn: FetchLike,
): Promise<GmailTokenResponse> {
  let res: Response;
  try {
    res = await fetchFn(GMAIL_OAUTH_TOKEN_URL, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: params.toString(),
    });
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    throw new EmailError(
      /timeout|timed?\s*out|abort/i.test(text)
        ? EMAIL_ERROR.TIMEOUT
        : EMAIL_ERROR.CONNECT_FAILED,
    );
  }
  const body = await readOAuthBody(res);
  if (!res.ok) throw oauthError(res, body, fallback);
  if (typeof body.error === "string") {
    throw oauthError(res, body, fallback);
  }
  return parseTokenResponse(body);
}

export async function exchangeGmailAuthorizationCode(input: {
  code: string;
  redirectUri: string;
  codeVerifier: string;
  clientId: string;
}, fetchFn: FetchLike = gmailOAuthFetch): Promise<GmailTokenResponse> {
  const params = clientAuthParams(input.clientId);
  params.set("grant_type", "authorization_code");
  params.set("code", input.code);
  params.set("redirect_uri", input.redirectUri);
  params.set("code_verifier", input.codeVerifier);
  return postTokenRequest(params, "authorization code exchange failed", fetchFn);
}

export async function refreshGmailTokens(input: {
  refreshToken: string;
  clientId: string;
}, fetchFn: FetchLike = gmailOAuthFetch): Promise<GmailTokenResponse> {
  const params = clientAuthParams(input.clientId);
  params.set("grant_type", "refresh_token");
  params.set("refresh_token", input.refreshToken);
  return postTokenRequest(params, "token refresh failed", fetchFn);
}

/**
 * Best-effort RFC 7009 revocation. Revoking the refresh token invalidates the
 * whole grant. Failures never block the local disconnect — the only local
 * token bundle is already erased, so the grant is unusable here regardless.
 */
export async function revokeGoogleToken(
  token: string,
  fetchFn: FetchLike = gmailOAuthFetch,
): Promise<void> {
  const params = new URLSearchParams({ token });
  try {
    await fetchFn(GOOGLE_REVOKE_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: params.toString(),
    });
  } catch {
    // Best effort by contract; callers swallow the outcome either way.
  }
}

/**
 * Decode the identity claims of a Google id_token. The token arrives directly
 * from Google's token endpoint over TLS in answer to our own PKCE exchange,
 * so transport authenticity is already established; the checks here bind the
 * claims to this client and reject structural garbage rather than re-verifying
 * the signature over the same trust channel.
 */
export function decodeGoogleIdToken(
  idToken: string,
  clientId: string,
): { sub: string; email?: string } | null {
  const parts = idToken.split(".");
  if (parts.length !== 3) return null;
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf8"),
    ) as Record<string, unknown>;
  } catch {
    return null;
  }
  const iss = payload.iss;
  if (iss !== "https://accounts.google.com" && iss !== "accounts.google.com") {
    return null;
  }
  const aud = payload.aud;
  if (aud !== clientId && !(Array.isArray(aud) && aud.includes(clientId))) {
    return null;
  }
  if (
    typeof payload.exp === "number" &&
    payload.exp * 1000 < Date.now() - 60_000
  ) {
    return null;
  }
  if (typeof payload.sub !== "string" || payload.sub === "") return null;
  return {
    sub: payload.sub,
    email: typeof payload.email === "string" ? payload.email : undefined,
  };
}
