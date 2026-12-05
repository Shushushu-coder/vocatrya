"use server";

/**
 * EXT-EMAIL server actions — the extension page's only server surface.
 * The NetEase authorization code crosses this boundary only on connect and
 * is sealed before the service layer returns; no credential ever appears in
 * a response payload.
 */
import { requireUser } from "./shared";
import { handleError } from "@/lib/utils";
import {
  connectNetease,
  disconnectEmailConnection,
  getEmailExtensionState,
  startGmailConnect,
  startOutlookConnect,
  triggerEmailSync,
  type EmailExtensionState,
} from "@/lib/extensions/email/service";
import {
  confirmEmailIntakeProposal,
  dismissEmailIntakeProposal,
  type ConfirmEmailIntakeInput,
  type ConfirmEmailIntakeResult,
} from "@/lib/extensions/email/confirm";
import { isEmailError } from "@/lib/extensions/email/types";
import type { EmailSyncSummary } from "@/lib/extensions/email/sync";

type ActionResult<T> =
  | { success: true; data: T }
  | { success: false; code?: string; message?: string };

function fail(error: unknown, fallback: string): ActionResult<never> {
  if (isEmailError(error)) {
    return { success: false, code: error.code };
  }
  const handled = handleError(error, fallback) as { message?: string };
  return { success: false, message: handled?.message ?? fallback };
}

export async function getEmailExtensionStateAction(): Promise<
  ActionResult<EmailExtensionState>
> {
  try {
    const user = await requireUser();
    return { success: true, data: await getEmailExtensionState(user.id) };
  } catch (error) {
    return fail(error, "Failed to read email connection state");
  }
}

export async function connectNeteaseAction(input: {
  accountEmail: string;
  authCode: string;
}): Promise<ActionResult<EmailExtensionState>> {
  try {
    const user = await requireUser();
    return {
      success: true,
      data: await connectNetease({
        userId: user.id,
        accountEmail: input.accountEmail,
        authCode: input.authCode,
      }),
    };
  } catch (error) {
    return fail(error, "Failed to connect the NetEase mailbox");
  }
}

/**
 * Starts the Microsoft public-client OAuth flow. Only the authorization URL
 * is returned; PKCE verifier/state remain sealed server-side in the pending
 * connection row.
 */
export async function startOutlookConnectAction(): Promise<
  ActionResult<{ authorizationUrl: string }>
> {
  try {
    const user = await requireUser();
    return { success: true, data: await startOutlookConnect({ userId: user.id }) };
  } catch (error) {
    return fail(error, "Failed to start Microsoft sign-in");
  }
}

/**
 * Starts the Google public desktop-client OAuth flow. Only the authorization
 * URL is returned; PKCE verifier/state remain sealed server-side in the
 * pending connection row.
 */
export async function startGmailConnectAction(): Promise<
  ActionResult<{ authorizationUrl: string }>
> {
  try {
    const user = await requireUser();
    return { success: true, data: await startGmailConnect({ userId: user.id }) };
  } catch (error) {
    return fail(error, "Failed to start Google sign-in");
  }
}

export async function disconnectEmailConnectionAction(input: {
  connectionId: string;
}): Promise<ActionResult<EmailExtensionState>> {
  try {
    const user = await requireUser();
    return {
      success: true,
      data: await disconnectEmailConnection({
        userId: user.id,
        connectionId: input.connectionId,
      }),
    };
  } catch (error) {
    return fail(error, "Failed to disconnect the mailbox");
  }
}

export async function syncEmailConnectionAction(input: {
  connectionId: string;
}): Promise<
  ActionResult<{ summary: EmailSyncSummary; state: EmailExtensionState }>
> {
  try {
    const user = await requireUser();
    return {
      success: true,
      data: await triggerEmailSync({
        userId: user.id,
        connectionId: input.connectionId,
      }),
    };
  } catch (error) {
    return fail(error, "Failed to sync the mailbox");
  }
}

export async function confirmEmailIntakeProposalAction(input: {
  proposalId: string;
  confirm: ConfirmEmailIntakeInput;
}): Promise<ActionResult<ConfirmEmailIntakeResult>> {
  try {
    const user = await requireUser();
    return {
      success: true,
      data: await confirmEmailIntakeProposal({
        userId: user.id,
        proposalId: input.proposalId,
        confirm: input.confirm,
      }),
    };
  } catch (error) {
    return fail(error, "Failed to confirm the proposal");
  }
}

export async function dismissEmailIntakeProposalAction(input: {
  proposalId: string;
}): Promise<ActionResult<{ dismissed: boolean }>> {
  try {
    const user = await requireUser();
    return {
      success: true,
      data: await dismissEmailIntakeProposal({
        userId: user.id,
        proposalId: input.proposalId,
      }),
    };
  } catch (error) {
    return fail(error, "Failed to dismiss the proposal");
  }
}
