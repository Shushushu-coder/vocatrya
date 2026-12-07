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
  listEmailConnectionFolders,
  updateEmailAutoRefresh,
  updateEmailFolderSelection,
  type EmailExtensionState,
} from "@/lib/extensions/email/service";
import {
  confirmEmailIntakeProposal,
  dismissEmailIntakeProposal,
  dismissEmailIntakeProposals,
  type ConfirmEmailIntakeInput,
  type ConfirmEmailIntakeResult,
} from "@/lib/extensions/email/confirm";
import { isEmailError } from "@/lib/extensions/email/types";
import type { EmailSyncSummary } from "@/lib/extensions/email/sync";
import type { EmailFolderDescriptor } from "@/lib/extensions/email/types";
import type { EmailDiagnosticsExport } from "@/lib/extensions/email/diagnostics";
import { exportEmailDiagnostics } from "@/lib/extensions/email/diagnostics";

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
export async function startOutlookConnectAction(input?: {
  connectionId?: string | null;
}): Promise<
  ActionResult<{ authorizationUrl: string }>
> {
  try {
    const user = await requireUser();
    return {
      success: true,
      data: await startOutlookConnect({
        userId: user.id,
        connectionId: input?.connectionId ?? null,
      }),
    };
  } catch (error) {
    return fail(error, "Failed to start Microsoft sign-in");
  }
}

/**
 * Starts the Google public desktop-client OAuth flow. Only the authorization
 * URL is returned; PKCE verifier/state remain sealed server-side in the
 * pending connection row.
 */
export async function startGmailConnectAction(input?: {
  connectionId?: string | null;
}): Promise<
  ActionResult<{ authorizationUrl: string }>
> {
  try {
    const user = await requireUser();
    return {
      success: true,
      data: await startGmailConnect({
        userId: user.id,
        connectionId: input?.connectionId ?? null,
      }),
    };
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

export async function listEmailConnectionFoldersAction(input: {
  connectionId: string;
}): Promise<ActionResult<EmailFolderDescriptor[]>> {
  try {
    const user = await requireUser();
    return {
      success: true,
      data: await listEmailConnectionFolders({
        userId: user.id,
        connectionId: input.connectionId,
      }),
    };
  } catch (error) {
    return fail(error, "Failed to list mailbox folders");
  }
}

export async function updateEmailFolderSelectionAction(input: {
  connectionId: string;
  folderKeys: string[];
}): Promise<ActionResult<EmailExtensionState>> {
  try {
    const user = await requireUser();
    return {
      success: true,
      data: await updateEmailFolderSelection({
        userId: user.id,
        connectionId: input.connectionId,
        folderKeys: input.folderKeys,
      }),
    };
  } catch (error) {
    return fail(error, "Failed to save folder selection");
  }
}

export async function updateEmailAutoRefreshAction(input: {
  connectionId: string;
  enabled: boolean;
}): Promise<ActionResult<EmailExtensionState>> {
  try {
    const user = await requireUser();
    return {
      success: true,
      data: await updateEmailAutoRefresh({
        userId: user.id,
        connectionId: input.connectionId,
        enabled: input.enabled,
      }),
    };
  } catch (error) {
    return fail(error, "Failed to update automatic refresh");
  }
}

export async function exportEmailDiagnosticsAction(input?: {
  connectionId?: string | null;
}): Promise<ActionResult<EmailDiagnosticsExport>> {
  try {
    const user = await requireUser();
    return {
      success: true,
      data: await exportEmailDiagnostics({
        userId: user.id,
        connectionId: input?.connectionId ?? null,
      }),
    };
  } catch (error) {
    return fail(error, "Failed to export email diagnostics");
  }
}

export async function dismissEmailIntakeProposalsAction(input: {
  proposalIds: string[];
}): Promise<ActionResult<{ dismissedCount: number }>> {
  try {
    const user = await requireUser();
    return {
      success: true,
      data: await dismissEmailIntakeProposals({
        userId: user.id,
        proposalIds: input.proposalIds,
      }),
    };
  } catch (error) {
    return fail(error, "Failed to dismiss proposals");
  }
}
