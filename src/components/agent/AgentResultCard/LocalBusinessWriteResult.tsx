"use client";

import { useI18n } from "@/i18n";

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** Compact receipt for the aggregated local business write tools. These are
 * durable user-visible writes, so even a one-line receipt stays outside the
 * collapsed tool trace whenever it carries undo metadata. */
export function LocalBusinessWriteResult({
  toolName,
  output,
}: {
  toolName: string;
  output: Record<string, unknown>;
}) {
  const { t } = useI18n();
  const title = text(output.title) ?? text(output.jobTitle) ?? text(output.name);
  const error = text(output.displayError) ?? text(output.message) ?? text(output.error);
  if (output.saved !== true || output.status !== "ok") {
    return <p className="text-sm text-destructive">{error ?? t("agent.couldNotComplete")}</p>;
  }

  let line: string;
  if (toolName === "task_write") {
    const action = text(output.action);
    line =
      action === "complete"
        ? t("agent.taskWriteCompleted", { title: title ?? "" })
        : action === "cancel"
          ? t("agent.taskWriteCancelled", { title: title ?? "" })
          : t("agent.taskWriteCreated", { title: title ?? "" });
  } else if (toolName === "job_note_write") {
    line = t("agent.jobNoteAdded", { job: title ?? text(output.jobId) ?? "" });
  } else if (toolName === "reminder_write") {
    line = t("agent.reminderCreated", { title: title ?? "" });
  } else {
    line = title ?? t("agent.approvalExecuted");
  }
  return (
    <div className="space-y-1">
      <p className="text-sm font-medium">{line}</p>
      {text(output.taskStatus) ? <p className="text-xs text-muted-foreground">{text(output.taskStatus)}</p> : null}
      {text(output.fireAt) ? <p className="text-xs text-muted-foreground">{text(output.fireAt)}</p> : null}
    </div>
  );
}
