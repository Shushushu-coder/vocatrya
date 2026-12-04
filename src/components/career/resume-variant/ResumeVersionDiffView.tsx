"use client";

import { useMemo } from "react";
import { useI18n } from "@/i18n";
import {
  buildResumeDiffModel,
  type DiffGraph,
  type InlineDiffSegment,
  type ResumeDiffChange,
  type ResumeReadableDiffChange,
} from "@/lib/career/resumeVersionDiff";

const META_FIELD_KEYS: Record<string, string> = {
  "itemMeta.primaryTitle": "resumeBuilder.diffItemMetaPrimaryTitle",
  "itemMeta.secondaryTitle": "resumeBuilder.diffItemMetaSecondaryTitle",
  "itemMeta.dateRangeText": "resumeBuilder.diffItemMetaDateRange",
  "itemMeta.locationText": "resumeBuilder.diffItemMetaLocation",
  "itemMeta.summaryLine": "resumeBuilder.diffItemMetaSummaryLine",
};

function InlineDiff({ segments }: { segments: InlineDiffSegment[] }) {
  return (
    <p className="whitespace-pre-wrap break-words rounded-md bg-muted/30 p-3 text-sm leading-6" data-testid="inline-word-diff">
      {segments.map((segment, index) => {
        if (segment.type === "removed") {
          return <del key={index} className="bg-red-500/15 text-red-700 decoration-red-600/70 decoration-2 dark:text-red-300">{segment.text}</del>;
        }
        if (segment.type === "added") {
          return <ins key={index} className="bg-emerald-500/15 text-emerald-700 no-underline dark:text-emerald-300">{segment.text}</ins>;
        }
        return <span key={index}>{segment.text}</span>;
      })}
    </p>
  );
}

function ChangeValue({ label, value, tone }: { label: string; value: string; tone?: "removed" | "added" }) {
  return (
    <div className="min-w-0">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className={`mt-1 whitespace-pre-wrap break-words rounded-md p-2 text-sm ${tone === "removed" ? "bg-red-500/10 text-red-800 dark:text-red-200" : tone === "added" ? "bg-emerald-500/10 text-emerald-800 dark:text-emerald-200" : "bg-muted/30"}`}>
        {value || "—"}
      </p>
    </div>
  );
}

function entryFieldKey(entry: ResumeReadableDiffChange): string {
  if (META_FIELD_KEYS[entry.field]) return META_FIELD_KEYS[entry.field];
  if (entry.field === "order") return "resumeBuilder.diffOrder";
  if (["header", "layout", "hidden", "title", "kind", "material", "content", "evidence"].includes(entry.field)) return `resumeBuilder.diff${entry.field}`;
  return "resumeBuilder.diffentry";
}

function entryLabel(entry: ResumeReadableDiffChange, emptyItemLabel: string): string {
  if (entry.entityKind === "expression") return entry.label;
  if (entry.entityKind === "item") return entry.itemTitle || emptyItemLabel;
  return entry.label;
}

export function ResumeVersionDiffView({ changes, before, after }: {
  changes: ResumeDiffChange[];
  before?: DiffGraph | null;
  after?: DiffGraph | null;
}) {
  const { t } = useI18n();
  const model = useMemo(() => buildResumeDiffModel(changes, before, after), [changes, before, after]);
  if (!changes.length) return <p className="text-sm text-muted-foreground">{t("resumeBuilder.noChanges")}</p>;

  return (
    <div className="space-y-4" data-testid="resume-version-diff-view">
      {model.map((group) => (
        <section key={group.key} className="rounded-lg border bg-card p-4 shadow-sm">
          <header className="mb-3">
            <h3 className="text-sm font-semibold">{group.sectionTitle ?? t("resumeBuilder.versionChanges")}</h3>
            {group.itemTitle ? <p className="mt-0.5 text-xs text-muted-foreground">{group.itemTitle}</p> : null}
          </header>
          <div className="space-y-3">
            {group.entries.map((entry, index) => {
              const typeLabel = t(`resumeBuilder.change${entry.type}`);
              const fieldLabel = t(entryFieldKey(entry));
              const label = entryLabel(entry, t("resumeBuilder.untitledItem"));
              return (
                <article key={`${entry.field}-${index}`} className="rounded-md border border-border/70 p-3" data-diff-field={entry.field}>
                  <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
                    <span className="rounded-full bg-muted px-2 py-0.5 font-medium">{typeLabel}</span>
                    <span className="text-muted-foreground">{fieldLabel}</span>
                    {entry.entityKind !== "version" && entry.field !== "content" ? <span className="min-w-0 truncate text-muted-foreground">· {label}</span> : null}
                  </div>

                  {entry.field === "order" ? (
                    <p className="text-sm">{t("resumeBuilder.movedDescription", { label, from: entry.fromPosition ?? "?", to: entry.toPosition ?? "?" })}</p>
                  ) : entry.field === "hidden" ? (
                    <p className="text-sm">{label} · {t(entry.hiddenAfter ? "resumeBuilder.setHiddenDescription" : "resumeBuilder.setVisibleDescription")}</p>
                  ) : entry.field === "evidence" ? (
                    <p className="text-sm">{t("resumeBuilder.evidenceCountChanged", { before: entry.evidenceBeforeCount ?? 0, after: entry.evidenceAfterCount ?? 0 })}</p>
                  ) : entry.inlineSegments ? (
                    <InlineDiff segments={entry.inlineSegments} />
                  ) : entry.type === "added" ? (
                    <ChangeValue label={t("resumeBuilder.after")} value={entry.afterText} tone="added" />
                  ) : entry.type === "removed" ? (
                    <ChangeValue label={t("resumeBuilder.before")} value={entry.beforeText} tone="removed" />
                  ) : (
                    <div className="grid gap-3 sm:grid-cols-2">
                      <ChangeValue label={t("resumeBuilder.before")} value={entry.beforeText} tone="removed" />
                      <ChangeValue label={t("resumeBuilder.after")} value={entry.afterText} tone="added" />
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}
