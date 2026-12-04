"use client";

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { ChevronDown, History, Settings2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SaveStatusIndicator } from "@/components/SaveStatusIndicator";
import { useI18n } from "@/i18n";
import type { ResumeLayoutConfig } from "@/lib/career/resumeLayoutConfig";

export function ResumeWorkspaceToolbar({
  variantName,
  nameEditable,
  onRename,
  targetJob,
  jobs,
  targetDisabled,
  onTargetJobChange,
  layout,
  layoutEditable,
  onLayoutChange,
  historyVersionNumber,
  onOpenHistory,
  snapshotLabel,
  onSnapshotLabelChange,
  onSaveSnapshot,
  snapshotEditable,
  exportControl,
  statusAction,
  dangerAction,
}: {
  variantName: string;
  nameEditable: boolean;
  onRename: (name: string) => void;
  targetJob: string;
  jobs: { id: string; title: string; company: { label: string } | null }[];
  targetDisabled: boolean;
  onTargetJobChange: (jobId: string | null) => void;
  layout: ResumeLayoutConfig;
  layoutEditable: boolean;
  onLayoutChange: (patch: Partial<ResumeLayoutConfig>) => void;
  historyVersionNumber: number;
  onOpenHistory: () => void;
  snapshotLabel: string;
  onSnapshotLabelChange: (value: string) => void;
  onSaveSnapshot: () => void;
  snapshotEditable: boolean;
  exportControl: ReactNode;
  statusAction?: ReactNode;
  dangerAction?: ReactNode;
}) {
  const { t } = useI18n();
  const [nameDraft, setNameDraft] = useState(variantName);
  useEffect(() => setNameDraft(variantName), [variantName]);
  return (
    <div className="flex flex-nowrap items-center gap-2 overflow-x-auto rounded-lg border bg-card px-3 py-2" data-testid="resume-workspace-toolbar">
      <Link className="shrink-0 text-sm text-primary underline" href="/dashboard/profile/resumes">
        {t("resumeVariants.backToList")}
      </Link>
      {nameEditable ? (
        <Input
          aria-label={t("resumeBuilder.resumeName")}
          value={nameDraft}
          className="h-8 min-w-36 max-w-64 border-transparent bg-transparent px-1 font-semibold shadow-none focus-visible:ring-1"
          onChange={(event) => setNameDraft(event.target.value)}
          onBlur={(event) => onRename(event.target.value.trim())}
        />
      ) : (
        <span className="max-w-64 truncate px-1 text-base font-semibold">{variantName}</span>
      )}
      <label className="flex shrink-0 items-center gap-1 rounded-full border bg-muted/40 px-2 py-1 text-xs">
        <span className="text-muted-foreground">{t("resumeBuilder.targetJob")}</span>
        <select
          aria-label={t("resumeBuilder.targetJob")}
          className="max-w-44 bg-transparent outline-none"
          value={targetJob}
          disabled={targetDisabled}
          onChange={(event) => onTargetJobChange(event.target.value || null)}
        >
          <option value="">{t("resumeBuilder.noTargetJob")}</option>
          {targetJob && !jobs.some((job) => job.id === targetJob) && <option value={targetJob}>{t("resumeBuilder.unavailableJob")}</option>}
          {jobs.map((job) => <option key={job.id} value={job.id}>{job.company?.label ? `${job.company.label} · ` : ""}{job.title}</option>)}
        </select>
      </label>
      <div className="shrink-0"><SaveStatusIndicator /></div>
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        <Popover>
          <PopoverTrigger asChild>
            <Button type="button" size="sm" variant="outline">
              <Settings2 className="h-4 w-4" />{t("resumeBuilder.layoutSettings")}
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-80 space-y-3">
            <div className="grid gap-2">
              <label className="text-sm">{t("resumeBuilder.template")}
                <select className="mt-1 w-full rounded border bg-background p-2" value={layout.template} disabled={!layoutEditable} onChange={(e) => onLayoutChange({ template: e.target.value === "compact-cn" ? "compact-cn" : "standard" })}>
                  <option value="compact-cn">{t("resumeBuilder.compactCnTemplate")}</option><option value="standard">{t("resumeBuilder.standardTemplate")}</option>
                </select>
              </label>
              <label className="text-sm">{t("resumeBuilder.density")}
                <select className="mt-1 w-full rounded border bg-background p-2" value={layout.density} disabled={!layoutEditable} onChange={(e) => onLayoutChange({ density: e.target.value === "compact" ? "compact" : e.target.value === "comfortable" ? "comfortable" : "normal" })}>
                  <option value="compact">{t("resumeBuilder.densityCompact")}</option><option value="normal">{t("resumeBuilder.densityNormal")}</option><option value="comfortable">{t("resumeBuilder.densityComfortable")}</option>
                </select>
              </label>
              <div className="grid grid-cols-2 gap-2">
                <label className="text-sm">{t("resumeBuilder.marginMm")}
                  <select className="mt-1 w-full rounded border bg-background p-2" value={layout.marginMm} disabled={!layoutEditable} onChange={(e) => onLayoutChange({ marginMm: Number(e.target.value) === 10 ? 10 : Number(e.target.value) === 12 ? 12 : 15 })}>
                    <option value="10">10mm</option><option value="12">12mm</option><option value="15">15mm</option>
                  </select>
                </label>
                <label className="text-sm">{t("resumeBuilder.pageTarget")}
                  <select className="mt-1 w-full rounded border bg-background p-2" value={layout.pageTarget ?? ""} disabled={!layoutEditable} onChange={(e) => onLayoutChange({ pageTarget: e.target.value === "1" ? 1 : e.target.value === "2" ? 2 : null })}>
                    <option value="">{t("resumeBuilder.unlimitedPages")}</option><option value="1">1</option><option value="2">2</option>
                  </select>
                </label>
              </div>
              <label className="text-sm">{t("resumeBuilder.exportFileNamePattern")}
                <Input key={layout.exportFileNamePattern ?? ""} className="mt-1" defaultValue={layout.exportFileNamePattern ?? ""} placeholder={t("resumeBuilder.exportFileNamePatternHint")} disabled={!layoutEditable} onBlur={(e) => {
                  const value = e.target.value.trim() || null;
                  if (value !== layout.exportFileNamePattern) onLayoutChange({ exportFileNamePattern: value });
                }} />
              </label>
            </div>
            {dangerAction ? <div className="border-t pt-3">{dangerAction}</div> : null}
          </PopoverContent>
        </Popover>

        <Button type="button" size="sm" variant="outline" onClick={onOpenHistory}>
          <History className="h-4 w-4" />{t("resumeBuilder.historySnapshotsWithVersion", { number: historyVersionNumber })}
        </Button>

        {snapshotEditable ? (
          <Popover>
            <PopoverTrigger asChild>
              <Button type="button" size="sm" variant="outline">{t("resumeVariants.saveSnapshot")}<ChevronDown className="h-3.5 w-3.5" /></Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-72 space-y-3">
              <p className="text-xs text-muted-foreground">{t("resumeBuilder.snapshotDialogHint")}</p>
              <Input
                aria-label={t("resumeVariants.snapshotLabel")}
                value={snapshotLabel}
                maxLength={120}
                placeholder={t("resumeVariants.snapshotLabelPlaceholder")}
                onChange={(event) => onSnapshotLabelChange(event.target.value)}
              />
              <Button type="button" size="sm" onClick={onSaveSnapshot}>{t("resumeVariants.saveSnapshot")}</Button>
            </PopoverContent>
          </Popover>
        ) : null}
        {statusAction}
        {exportControl}
      </div>
    </div>
  );
}
