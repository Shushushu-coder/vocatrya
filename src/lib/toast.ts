import { toast } from "sonner";
import type { ActionResult } from "@/models/action.model";

export interface ToastOptions {
  // A sticky toast does not auto-dismiss; the close button stays available.
  sticky?: boolean;
  // An action button rendered inside the toast (e.g. undo for a destructive
  // operation). Sonner dismisses the toast when the action fires.
  action?: { label: string; onClick: () => void };
}

// Identical notifications share one sonner id, so a repeat updates the
// existing toast in place instead of stacking another copy on top of it.
function dedupeId(kind: string, title: string | undefined, message: string) {
  return `vocatrya:${kind}:${title ?? ""}:${message}`;
}

export function toastSuccess(message: string, title?: string, opts?: ToastOptions) {
  const id = dedupeId("success", title, message);
  const action = opts?.action ? { label: opts.action.label, onClick: opts.action.onClick } : undefined;
  if (title) toast.success(title, { id, description: message, duration: opts?.sticky ? Infinity : undefined, action });
  else toast.success(message, { id, duration: opts?.sticky ? Infinity : undefined, action });
}

export const GENERIC_ERROR_MESSAGE = "Something went wrong. Please try again.";

export function toastError(message?: string, title?: string, opts?: ToastOptions) {
  const text = message ?? GENERIC_ERROR_MESSAGE;
  const id = dedupeId("error", title, text);
  const action = opts?.action ? { label: opts.action.label, onClick: opts.action.onClick } : undefined;
  if (title) toast.error(title, { id, description: text, duration: opts?.sticky ? Infinity : undefined, action });
  else toast.error(text, { id, duration: opts?.sticky ? Infinity : undefined, action });
}

// For outcomes that are neither: a deliberate interruption is not an error.
export function toastInfo(message: string, title?: string, opts?: ToastOptions) {
  const id = dedupeId("info", title, message);
  const action = opts?.action ? { label: opts.action.label, onClick: opts.action.onClick } : undefined;
  if (title) toast.info(title, { id, description: message, duration: opts?.sticky ? Infinity : undefined, action });
  else toast.info(message, { id, duration: opts?.sticky ? Infinity : undefined, action });
}

// Collapses the repeated success/error branch into one call.
export function toastActionResult<T>(
  result: ActionResult<T> | undefined,
  opts: { success: string; onSuccess?: (data: T | undefined) => void; error?: string },
) {
  if (result?.success) {
    toastSuccess(opts.success);
    opts.onSuccess?.(result.data);
  } else {
    toastError(result?.message ?? opts.error);
  }
}
