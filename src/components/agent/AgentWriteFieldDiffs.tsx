"use client";

import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { useI18n } from "@/i18n";
import type { AgentWriteFieldDiff } from "@/lib/agent/writeDiffs";
import { toPlainText } from "@/lib/tasks/description";

const DIFF_COLLAPSE_AT = 160;

function diffValueText(value: unknown, emptyLabel: string): string {
  if (value === null || value === undefined || value === "") return emptyLabel;
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    return (value as string[]).join(", ") || emptyLabel;
  }
  const raw = typeof value === "string" ? value : JSON.stringify(value);
  // Stored long text is HTML (question answers, job descriptions); the user
  // approves content, not markup, so display the visible text. The verbatim
  // stored form remains available in the raw input editor.
  if (/<[a-z][\s\S]*>/i.test(raw)) {
    const plain = toPlainText(raw);
    if (plain) return plain;
  }
  return raw;
}

function DiffValue({
  value,
  emptyLabel,
  className,
}: {
  value: unknown;
  emptyLabel: string;
  className?: string;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const full = diffValueText(value, emptyLabel);
  const collapsible = full.length > DIFF_COLLAPSE_AT && full !== emptyLabel;
  const shown = collapsible && !expanded ? `${full.slice(0, DIFF_COLLAPSE_AT - 3)}…` : full;
  return (
    <span className={className}>
      <span className="whitespace-pre-wrap">{shown}</span>
      {collapsible ? (
        <button
          type="button"
          className="ml-1 text-muted-foreground underline decoration-dotted underline-offset-2 hover:text-foreground"
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setExpanded((prev) => !prev);
          }}
        >
          {expanded ? t("agent.writeDiffShowLess") : t("agent.writeDiffShowMore")}
        </button>
      ) : null}
    </span>
  );
}

export function AgentWriteFieldDiffList({ diffs }: { diffs: AgentWriteFieldDiff[] }) {
  const { t } = useI18n();
  if (diffs.length === 0) return null;
  const emptyLabel = t("agent.writeDiffEmpty");
  return (
    <div className="mt-2 rounded-sm border bg-muted/20 p-2" data-testid="agent-write-field-diffs">
      <p className="text-xs font-medium text-muted-foreground">{t("agent.writeDiffTitle")}</p>
      <div className="mt-1 space-y-1">
        {diffs.map((row) => (
          <div key={row.field} className="grid grid-cols-[7rem_1fr] gap-2 text-xs">
            <span className="break-words font-medium">{row.field}</span>
            <span className="min-w-0 break-words">
              {row.wasUserConfirmed ? (
                <Badge variant="destructive" className="mr-1 align-middle text-[10px]" data-testid="agent-user-confirmed-conflict">
                  {t("agent.writeDiffUserConfirmed")}
                </Badge>
              ) : null}
              <DiffValue
                value={row.before}
                emptyLabel={emptyLabel}
                className="text-red-600 line-through decoration-red-600/60 dark:text-red-400"
              />
              <span className="mx-1 text-muted-foreground">→</span>
              {row.cleared ? (
                <span className="text-emerald-700 dark:text-emerald-400">{t("agent.writeDiffCleared")}</span>
              ) : (
                <DiffValue
                  value={row.after}
                  emptyLabel={emptyLabel}
                  className="text-emerald-700 dark:text-emerald-400"
                />
              )}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
