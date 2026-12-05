import "server-only";

/**
 * EXT-EMAIL credential persistence. Mirrors the Notion/Feishu sealing
 * pattern: credential material is JSON-sealed with sealApiKeySecret and the
 * plaintext never leaves this module.
 */
import {
  CREDENTIAL_STORE_ERROR_CODES,
  CredentialStoreError,
  resolveApiKeySecret,
  sealApiKeySecret,
} from "@/lib/ai/credential-store";
import { EMAIL_ERROR, EmailError } from "./types";

/** NetEase IMAP credential envelope — the authorization code, never a password. */
export type NeteaseCredentialBundle = {
  v: 1;
  kind: "NETEASE_AUTH_CODE";
  authCode: string;
  host: string;
  port: number;
};

/**
 * Microsoft OAuth token envelope. The client id is public application
 * metadata; access/refresh tokens never exist outside this sealed bundle.
 */
export type OutlookCredentialBundle = {
  v: 1;
  kind: "MICROSOFT_OAUTH";
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  scope?: string;
  clientId: string;
};

/**
 * Google OAuth token envelope. Same contract as the Microsoft bundle — the
 * desktop client id is public application metadata and the tokens never
 * exist outside this sealed bundle.
 */
export type GoogleCredentialBundle = {
  v: 1;
  kind: "GOOGLE_OAUTH";
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  scope?: string;
  clientId: string;
};

export type EmailCredentialBundle =
  | NeteaseCredentialBundle
  | OutlookCredentialBundle
  | GoogleCredentialBundle;

/** In-flight OAuth flow, sealed between authorize redirect and callback. */
export type OAuthPendingFlow = {
  v: 1;
  state: string;
  codeVerifier: string;
  redirectUri: string;
  clientId: string;
  expiresAt: number;
};

/** Backwards-compatible alias from the S2 module layout. */
export type OutlookPendingFlow = OAuthPendingFlow;

type SealedRow = {
  encryptedCredential: string | null;
  credentialIv: string | null;
};

type PendingRow = {
  pendingCipher: string | null;
  pendingIv: string | null;
};

async function sealEmailSecret(plaintext: string) {
  try {
    return await sealApiKeySecret(plaintext);
  } catch (error) {
    if (error instanceof CredentialStoreError) {
      throw new EmailError(EMAIL_ERROR.STORE_UNAVAILABLE);
    }
    throw error;
  }
}

export async function sealCredential(
  bundle: EmailCredentialBundle,
): Promise<{ encryptedCredential: string; credentialIv: string }> {
  const sealed = await sealEmailSecret(JSON.stringify(bundle));
  return { encryptedCredential: sealed.encryptedKey, credentialIv: sealed.iv };
}

/**
 * Unseal the credential bundle.
 * - store unavailable → EMAIL_STORE_UNAVAILABLE (transient; row stays CONNECTED)
 * - undecryptable on this install → EMAIL_SECRET_UNREADABLE (caller flips REAUTH_REQUIRED)
 */
export async function loadCredential(
  row: SealedRow,
): Promise<EmailCredentialBundle | null> {
  if (!row.encryptedCredential || !row.credentialIv) return null;
  let plaintext: string;
  try {
    plaintext = await resolveApiKeySecret({
      encryptedKey: row.encryptedCredential,
      iv: row.credentialIv,
    });
  } catch (error) {
    if (
      error instanceof CredentialStoreError &&
      error.code === CREDENTIAL_STORE_ERROR_CODES.CREDENTIAL_STORE_UNAVAILABLE
    ) {
      throw new EmailError(EMAIL_ERROR.STORE_UNAVAILABLE);
    }
    throw new EmailError(EMAIL_ERROR.SECRET_UNREADABLE);
  }
  try {
    const bundle = JSON.parse(plaintext) as EmailCredentialBundle;
    if (bundle?.v !== 1) return null;
    if (
      bundle.kind === "NETEASE_AUTH_CODE" &&
      typeof bundle.authCode === "string"
    ) {
      return bundle;
    }
    if (
      (bundle.kind === "MICROSOFT_OAUTH" || bundle.kind === "GOOGLE_OAUTH") &&
      typeof bundle.accessToken === "string" &&
      typeof bundle.clientId === "string"
    ) {
      return bundle;
    }
    return null;
  } catch {
    throw new EmailError(EMAIL_ERROR.SECRET_UNREADABLE);
  }
}

export async function sealOAuthPendingFlow(
  flow: OAuthPendingFlow,
): Promise<{ pendingCipher: string; pendingIv: string }> {
  const sealed = await sealEmailSecret(JSON.stringify(flow));
  return { pendingCipher: sealed.encryptedKey, pendingIv: sealed.iv };
}

/** Backwards-compatible alias from the S2 module layout. */
export const sealOutlookPendingFlow = sealOAuthPendingFlow;

/**
 * Unseal an in-flight OAuth flow. An unreadable pending flow is treated as
 * absent: the connection was never established on this install and the user
 * can simply restart authorization. Token bundles use the stricter loader above.
 */
export async function loadOAuthPendingFlow(
  row: PendingRow,
): Promise<OAuthPendingFlow | null> {
  if (!row.pendingCipher || !row.pendingIv) return null;
  try {
    const plaintext = await resolveApiKeySecret({
      encryptedKey: row.pendingCipher,
      iv: row.pendingIv,
    });
    const flow = JSON.parse(plaintext) as OAuthPendingFlow;
    if (
      flow?.v !== 1 ||
      typeof flow.state !== "string" ||
      typeof flow.codeVerifier !== "string" ||
      typeof flow.redirectUri !== "string" ||
      typeof flow.clientId !== "string" ||
      typeof flow.expiresAt !== "number"
    ) {
      return null;
    }
    return flow;
  } catch {
    return null;
  }
}

/** Backwards-compatible alias from the S2 module layout. */
export const loadOutlookPendingFlow = loadOAuthPendingFlow;
