"use client";

import { useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  FileText,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import type { ParsedResumeImport } from "@/lib/career/resumeImportContract";
import { importItemRef } from "@/lib/career/resumeImportSelection";

export type CanonicalImportPreview = {
  parsed: ParsedResumeImport;
  rawText: string;
  name: string;
  approval: string;
  previewRefs?: string[];
  uncoveredSegments?: string[];
  summary: { created: number; reused: number; conflicts: string[] };
};

type CanonicalResumeImportReviewProps = {
  preview: CanonicalImportPreview;
  excluded: ReadonlySet<string>;
  excludeProfile: boolean;
  active: boolean;
  onToggleItem: (ref: string) => void;
  onExcludeProfileChange: (excluded: boolean) => void;
  onSelectAll: () => void;
  onSelectNone: () => void;
};

function ReviewStat({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-md border bg-background px-3 py-2">
      <div className="text-lg font-semibold leading-none">{value}</div>
      <div className="mt-1 text-xs text-muted-foreground">{label}</div>
    </div>
  );
}

export function CanonicalResumeImportReview({
  preview,
  excluded,
  excludeProfile,
  active,
  onToggleItem,
  onExcludeProfileChange,
  onSelectAll,
  onSelectNone,
}: CanonicalResumeImportReviewProps) {
  const { t } = useI18n();
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const uncoveredSegments = preview.uncoveredSegments ?? [];
  const totalItems = preview.parsed.sections.reduce(
    (count, section) => count + section.items.length,
    0,
  );
  const selectedItems = totalItems - excluded.size;
  const allExcluded = totalItems > 0 && selectedItems <= 0;
  const profileEntries = Object.entries(preview.parsed.profile).filter(([, value]) => value);

  const copySegment = async (segment: string, index: number) => {
    try {
      await navigator.clipboard?.writeText(segment);
      setCopiedIndex(index);
      window.setTimeout(() => {
        setCopiedIndex((current) => (current === index ? null : current));
      }, 1500);
    } catch {
      // Clipboard API may be unavailable in restricted contexts.
    }
  };

  return (
    <div className="space-y-4" data-testid="canonical-import-review">
      <section className="rounded-lg border bg-muted/30 p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-success" />
              <h3 className="font-medium">{t("canonicalImport.parseComplete")}</h3>
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              {excluded.size > 0
                ? t("canonicalImport.selectionSummary", { count: selectedItems, name: preview.name })
                : t("canonicalImport.summary", {
                    count: preview.summary.created,
                    reused: preview.summary.reused,
                    name: preview.name,
                  })}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" disabled={active || excluded.size === 0} onClick={onSelectAll}>
              {t("canonicalImport.selectAll")}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={active || excluded.size === totalItems} onClick={onSelectNone}>
              {t("canonicalImport.selectNone")}
            </Button>
          </div>
        </div>
        <div className="mt-4 grid gap-2 sm:grid-cols-3">
          <ReviewStat label={t("canonicalImport.statSelected")} value={selectedItems} />
          <ReviewStat label={t("canonicalImport.statCreated")} value={preview.summary.created} />
          <ReviewStat label={t("canonicalImport.statReused")} value={preview.summary.reused} />
        </div>
      </section>

      {preview.summary.conflicts.length > 0 && (
        <div className="flex gap-3 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm text-warning">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            <div className="font-medium">{t("canonicalImport.conflictTitle")}</div>
            <p className="mt-0.5">
              {t("canonicalImport.conflicts")}{" "}
              {preview.summary.conflicts.map((field) => t(`canonicalImport.fields.${field}`)).join(" / ")}
            </p>
          </div>
        </div>
      )}

      {uncoveredSegments.length > 0 && (
        <details
          open
          data-testid="canonical-import-uncovered"
          className="group rounded-lg border border-warning/40 bg-warning/10"
        >
          <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-3 text-sm font-medium text-warning [&::-webkit-details-marker]:hidden">
            <ChevronDown className="h-4 w-4 shrink-0 transition-transform group-open:rotate-180" />
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>{t("canonicalImport.uncoveredTitle", { count: uncoveredSegments.length })}</span>
          </summary>
          <div className="space-y-2 border-t border-warning/30 px-4 py-3 text-sm">
            <p className="text-xs text-muted-foreground">
              {t("canonicalImport.uncoveredDescription")}
            </p>
            {uncoveredSegments.map((segment, index) => (
              <div
                key={index}
                className="flex items-start gap-2 rounded-md border bg-background/90 p-2.5"
              >
                <pre className="min-w-0 flex-1 whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground">
                  {segment}
                </pre>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 shrink-0 px-2 text-xs"
                  onClick={() => void copySegment(segment, index)}
                >
                  {copiedIndex === index ? (
                    <>
                      <Check className="h-3.5 w-3.5" />
                      {t("canonicalImport.copied")}
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      {t("canonicalImport.copySegment")}
                    </>
                  )}
                </Button>
              </div>
            ))}
          </div>
        </details>
      )}

      {profileEntries.length > 0 && (
        <>
          <label className="flex items-center gap-2 rounded-lg border bg-card px-4 py-3 text-sm">
            <input
              type="checkbox"
              checked={excludeProfile}
              disabled={active}
              onChange={(event) => onExcludeProfileChange(event.target.checked)}
            />
            <span>{t("canonicalImport.excludeProfile")}</span>
          </label>
          <details className="group rounded-lg border bg-card">
            <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-3 text-sm font-medium [&::-webkit-details-marker]:hidden">
              <ChevronDown className="h-4 w-4 text-muted-foreground transition-transform group-open:rotate-180" />
              <span>{t("canonicalImport.profile")}</span>
              <Badge variant="secondary">{profileEntries.length}</Badge>
            </summary>
            <div className="border-t px-4 py-3">
              <dl className="grid gap-3 text-sm sm:grid-cols-2">
              {profileEntries.map(([field, value]) => (
                <div key={field} className="min-w-0">
                  <dt className="text-xs text-muted-foreground">{t(`canonicalImport.fields.${field}`)}</dt>
                  <dd className="mt-0.5 whitespace-pre-wrap break-words">{value}</dd>
                </div>
              ))}
              </dl>
            </div>
          </details>
        </>
      )}

      <div className="space-y-3">
        {preview.parsed.sections.map((section, sectionIndex) => (
          <details key={`${section.title}-${sectionIndex}`} open className="group rounded-lg border bg-card">
            <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-3 [&::-webkit-details-marker]:hidden">
              <ChevronDown className="h-4 w-4 text-muted-foreground transition-transform group-open:rotate-180" />
              <span className="min-w-0 flex-1 truncate font-medium">{section.title}</span>
              <Badge variant="outline">{t("canonicalImport.itemCount", { count: section.items.length })}</Badge>
            </summary>
            <div className="space-y-3 border-t p-3">
              {section.items.map((item, itemIndex) => ({ item, itemIndex }))
                // Uncertain items pin to the top for proofreading; refs stay bound
                // to the signed-parse position, so display order never moves them.
                .sort((a, b) => Number(Boolean(b.item.uncertainty)) - Number(Boolean(a.item.uncertainty)))
                .map(({ item, itemIndex }) => {
                  const ref = importItemRef(sectionIndex, itemIndex);
                  const isExcluded = excluded.has(ref);
                  const structuredEntries = Object.entries(item.structuredFields).filter(([, value]) => value);
                  return (
                    <article
                      key={ref}
                      className={`rounded-lg border bg-background p-3 text-sm transition-opacity ${
                        isExcluded ? "opacity-55" : ""
                      }`}
                    >
                      <label className="flex min-w-0 items-start gap-2">
                        <input
                          type="checkbox"
                          className="mt-1"
                          checked={!isExcluded}
                          disabled={active}
                          onChange={() => onToggleItem(ref)}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="flex flex-wrap items-center gap-2">
                            <Badge variant="secondary">{t(`canonicalImport.types.${item.type}`)}</Badge>
                            <span className="min-w-0 break-words font-medium">{item.title}</span>
                          </span>
                        </span>
                      </label>

                      {item.uncertainty && (
                        <div className="mt-3 flex gap-2 rounded-md border border-warning/40 bg-warning/10 p-2 text-xs text-warning">
                          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                          <span>{t("canonicalImport.needsReview")}: {item.uncertainty}</span>
                        </div>
                      )}

                      <pre className="mt-3 max-h-36 overflow-y-auto whitespace-pre-wrap rounded-md bg-muted/60 p-3 text-xs leading-relaxed text-muted-foreground">
                        {item.sourceText}
                      </pre>

                      {structuredEntries.length > 0 && (
                        <div className="mt-3 flex flex-wrap gap-1.5">
                          {structuredEntries.map(([field, value]) => (
                            <Badge key={field} variant="outline" className="max-w-full whitespace-normal text-left font-normal">
                              {t(`canonicalImport.fields.${field}`)}: {value}
                            </Badge>
                          ))}
                        </div>
                      )}

                      <details className="group/item mt-3 rounded-md border border-dashed">
                        <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-xs font-medium text-muted-foreground [&::-webkit-details-marker]:hidden">
                          <ChevronDown className="h-3.5 w-3.5 transition-transform group-open/item:rotate-180" />
                          {t("canonicalImport.expressions")}
                        </summary>
                        <div className="space-y-3 border-t px-3 py-3">
                          {item.expressions.map((expression, expressionIndex) => (
                            <div key={expressionIndex} className="border-l-2 border-border pl-3">
                              <p className="whitespace-pre-wrap text-sm">{expression}</p>
                              {item.evidenceCandidates
                                .filter((evidence) => evidence.expressionIndex === expressionIndex)
                                .map((evidence, evidenceIndex) => (
                                  <p key={evidenceIndex} className="mt-1 text-xs text-muted-foreground">
                                    {t(`canonicalImport.evidenceKinds.${evidence.kind}`)}: {evidence.content}
                                  </p>
                                ))}
                            </div>
                          ))}
                        </div>
                      </details>
                    </article>
                  );
                })}
            </div>
          </details>
        ))}
      </div>

      <details className="group rounded-lg border bg-card">
        <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-3 text-sm font-medium [&::-webkit-details-marker]:hidden">
          <ChevronDown className="h-4 w-4 text-muted-foreground transition-transform group-open:rotate-180" />
          <FileText className="h-4 w-4 text-muted-foreground" />
          {t("canonicalImport.source")}
        </summary>
        <pre className="max-h-64 overflow-y-auto whitespace-pre-wrap border-t px-4 py-3 text-xs leading-relaxed text-muted-foreground">
          {preview.rawText}
        </pre>
      </details>

      {allExcluded && (
        <p role="status" className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-warning">
          {t("canonicalImport.errors.IMPORT_EXCLUSION_EMPTY")}
        </p>
      )}
    </div>
  );
}
