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

export type EmailCredentialBundle = NeteaseCredentialBundle;

type SealedRow = {
  encryptedCredential: string | null;
  credentialIv: string | null;
};

export async function sealCredential(
  bundle: EmailCredentialBundle,
): Promise<{ encryptedCredential: string; credentialIv: string }> {
  const sealed = await sealApiKeySecret(JSON.stringify(bundle));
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
    return null;
  } catch {
    throw new EmailError(EMAIL_ERROR.SECRET_UNREADABLE);
  }
}
