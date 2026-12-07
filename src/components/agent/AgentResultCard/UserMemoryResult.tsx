"use client";

import { useI18n } from "@/i18n";

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** Hot-path long-term memory receipt. Keeping this body non-empty is what
 * lets the reversible-write undo action stay outside the collapsed tool trace. */
export function UserMemoryResult({ output }: { output: Record<string, unknown> }) {
  const { t } = useI18n();
  const content = text(output.content);
  if (output.saved !== true) {
    return <p className="text-sm text-muted-foreground">{t("agent.userMemoryNotSaved")}</p>;
  }
  const deleted = output.deleted === true || output.action === "delete";
  return (
    <div className="space-y-1">
      <p className="text-sm font-medium">
        {deleted ? t("agent.userMemoryDeleted") : t("agent.userMemoryWritten")}
      </p>
      {content ? <p className="whitespace-pre-wrap text-xs text-muted-foreground">{content}</p> : null}
    </div>
  );
}
