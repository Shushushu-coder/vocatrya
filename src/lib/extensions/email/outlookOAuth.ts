import "server-only";

/**
 * Microsoft Entra OAuth for EXT-EMAIL S2. Vocatrya is a public desktop
 * client: authorization-code + PKCE S256, system browser, loopback redirect,
 * and never an embedded client secret.
 *
 * The permission set is deliberately minimal for the read-only intake:
 * offline_access (refresh), openid/profile (account identity), User.Read
 * (/me identity metadata) and Mail.Read (read-only message access). Do not
 * add Mail.ReadWrite, Mail.Send, or any calendar scope here.
 */
import { createHash, randomBytes } from "node:crypto";
import { EMAIL_ERROR, EmailError } from "./types";

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

const DEFAULT_TIMEOUT_MS = 15_000;

export const OUTLOOK_OAUTH_AUTHORIZE_URL =
  "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
export const OUTLOOK_OAUTH_TOKEN_URL =
  "https://login.microsoftonline.com/common/oauth2/v2.0/token";
export const OUTLOOK_OAUTH_SCOPES =
  "offline_access openid profile User.Read Mail.Read";
export const OUTLOOK_OAUTH_PENDING_TTL_MS = 10 * 60 * 1000;
export const OUTLOOK_TOKEN_REFRESH_LEEWAY_MS = 2 * 60 * 1000;
export const OUTLOOK_CALLBACK_HOST = "localhost";
export const OUTLOOK_CALLBACK_PATH = "/extensions/email/outlook/oauth/callback";

const CLIENT_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function timedFetch(fetchFn: FetchLike): FetchLike {
  return (input, init) =>
    fetchFn(input, {
      ...init,
      signal: init?.signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
}

let outlookOAuthFetch: FetchLike = timedFetch(fetch);

/** Test seam — production never replaces the fetch. */
export function setOutlookOAuthFetch(fetchFn: FetchLike) {
  outlookOAuthFetch = timedFetch(fetchFn);
}

/**
 * Public Entra application id. Absence or a malformed value means the Outlook
 * connector is honestly unavailable; it is never a user-credential error.
 */
export function outlookClientId(
  env: Record<string, string | undefined> = process.env as Record<
    string,
    string | undefined
  >,
): string | null {
  const value = env.VOCATRYA_OUTLOOK_CLIENT_ID?.trim() ?? "";
  return CLIENT_ID_RE.test(value) ? value : null;
}

export function isOutlookConfigured(
  env: Record<string, string | undefined> = process.env as Record<
    string,
    string | undefined
  >,
): boolean {
  return outlookClientId(env) !== null;
}

export function generateOutlookPkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function generateOutlookState(): string {
  return randomBytes(24).toString("base64url");
}

export function hashOutlookPendingState(state: string): string {
  return createHash("sha256").update(`outlook-oauth-state:${state}`).digest("hex");
}

export function buildOutlookAuthorizationUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}): string {
  const url = new URL(OUTLOOK_OAUTH_AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("response_mode", "query");
  url.searchParams.set("scope", OUTLOOK_OAUTH_SCOPES);
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

export type OutlookTokenResponse = {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  scope?: string;
};

async function readOAuthBody(res: Response): Promise<Record<string, unknown>> {
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function bodyText(body: Record<string, unknown>): string {
  return [body.error, body.error_description, body.error_subcode, body.message]
    .filter((value): value is string => typeof value === "string")
    .join(" ");
}

export function isOutlookAdminConsentText(text: string): boolean {
  return /AADSTS(?:65001|90094|900941|900942)|admin(?:istrator)? consent|consent required/i.test(
    text,
  );
}

export function isOutlookUnsupportedAccountText(text: string): boolean {
  return /AADSTS500200|personal microsoft accounts are not supported|unsupported account type/i.test(
    text,
  );
}

function oauthError(
  res: Response,
  body: Record<string, unknown>,
  fallback: string,
): EmailError {
  const text = bodyText(body);
  if (isOutlookUnsupportedAccountText(text)) {
    return new EmailError(EMAIL_ERROR.OAUTH_UNSUPPORTED_ACCOUNT);
  }
  if (isOutlookAdminConsentText(text)) {
    return new EmailError(EMAIL_ERROR.OAUTH_ADMIN_CONSENT_REQUIRED);
  }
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

function parseTokenResponse(body: Record<string, unknown>): OutlookTokenResponse {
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
  };
}

async function postTokenRequest(
  params: URLSearchParams,
  fallback: string,
  fetchFn: FetchLike,
): Promise<OutlookTokenResponse> {
  let res: Response;
  try {
    res = await fetchFn(OUTLOOK_OAUTH_TOKEN_URL, {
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

export async function exchangeOutlookAuthorizationCode(input: {
  code: string;
  redirectUri: string;
  codeVerifier: string;
  clientId: string;
}, fetchFn: FetchLike = outlookOAuthFetch): Promise<OutlookTokenResponse> {
  const params = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    redirect_uri: input.redirectUri,
    code_verifier: input.codeVerifier,
    client_id: input.clientId,
  });
  return postTokenRequest(params, "authorization code exchange failed", fetchFn);
}

export async function refreshOutlookTokens(input: {
  refreshToken: string;
  clientId: string;
}, fetchFn: FetchLike = outlookOAuthFetch): Promise<OutlookTokenResponse> {
  const params = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: input.refreshToken,
    client_id: input.clientId,
  });
  return postTokenRequest(params, "token refresh failed", fetchFn);
}
