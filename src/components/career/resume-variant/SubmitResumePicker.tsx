"use client";
import { useEffect, useState, useTransition } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { listSubmittableResumeVersions } from "@/actions/resumeVariant.actions";
import { attachAttemptResumeVersion } from "@/actions/application.actions";
import { toastError, toastSuccess } from "@/lib/toast";
import { useI18n } from "@/i18n";

type VersionOption = {
  id: string;
  versionNumber: number;
  status: string;
  frozenAt?: string | Date | null;
  createdAt?: string | Date | null;
  label?: string | null;
  sectionCount?: number;
  currentVersion?: boolean;
};

type VariantOption = {
  id: string;
  name: string;
  targetJobOpportunityId?: string | null;
  currentVersionId?: string | null;
  updatedAt?: string | Date;
  isDefault?: boolean;
  versions: VersionOption[];
};

type SubmitResumePickerProps = {
  attemptId: string;
  jobOpportunityId?: string | null;
  locked: boolean;
  onBound: () => Promise<void> | void;
};

function statusKey(status: string): string {
  if (status === "FROZEN") return "resumeVariants.statusFrozen";
  if (status === "SUBMITTED") return "resumeVariants.statusSubmitted";
  if (status === "ARCHIVED") return "resumeVariants.statusArchived";
  return "resumeVariants.statusDraft";
}

function preferredVersion(variant: VariantOption): VersionOption | null {
  return (
    variant.versions.find((version) => version.currentVersion && version.status === "DRAFT") ??
    variant.versions.find((version) => version.id === variant.currentVersionId && version.status === "DRAFT") ??
    variant.versions.find((version) => version.status === "DRAFT") ??
    variant.versions[0] ??
    null
  );
}

export function SubmitResumePicker({
  attemptId,
  jobOpportunityId = null,
  locked,
  onBound,
}: SubmitResumePickerProps) {
  const { t, formatDateTime } = useI18n();
  const [variants, setVariants] = useState<VariantOption[]>([]);
  const [variantId, setVariantId] = useState("");
  const [versionId, setVersionId] = useState("");
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    if (locked) return;
    let cancelled = false;
    setVariantId("");
    setVersionId("");
    void listSubmittableResumeVersions({ jobOpportunityId }).then((result) => {
      if (cancelled || !result.success) return;
      const rows = (result.data as VariantOption[]) ?? [];
      setVariants(rows);
      const first = rows[0];
      const version = first ? preferredVersion(first) : null;
      if (first && version) {
        setVariantId(first.id);
        setVersionId(version.id);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [locked, jobOpportunityId]);

  if (locked) {
    return (
      <p className="mt-2 text-sm text-muted-foreground">
        {t("jobs.submitResumeLocked")}
      </p>
    );
  }

  const selected = variants.find((variant) => variant.id === variantId);
  const versions = selected?.versions ?? [];
  const selectedVersion = versions.find((version) => version.id === versionId);
  const recommended = Boolean(selected && jobOpportunityId && selected.targetJobOpportunityId === jobOpportunityId);

  const chooseVariant = (id: string) => {
    setVariantId(id);
    const variant = variants.find((row) => row.id === id);
    setVersionId(variant ? preferredVersion(variant)?.id ?? "" : "");
  };

  const onSubmit = () => {
    if (!versionId) return;
    startTransition(async () => {
      const result = await attachAttemptResumeVersion({
        attemptId,
        submittedResumeVersionId: versionId,
      });
      if (!result.success) {
        toastError(result.message);
        return;
      }
      toastSuccess(t("jobs.submitResumeSuccess"));
      await onBound();
    });
  };

  if (variants.length === 0) {
    return (
      <div className="mt-3 space-y-2" data-testid="submit-resume-picker-empty">
        <p className="text-sm font-medium">{t("jobs.bindSubmittedResume")}</p>
        <p className="text-sm text-muted-foreground">
          {t("jobs.submitResumeEmptyVariants")}
        </p>
        <Button size="sm" variant="outline" asChild>
          <Link href="/dashboard/profile/resumes">
            {t("jobs.submitResumeCreateLink")}
          </Link>
        </Button>
      </div>
    );
  }

  return (
    <div className="mt-3 space-y-3" data-testid="submit-resume-picker">
      <p className="text-sm font-medium">{t("jobs.bindSubmittedResume")}</p>
      <div className="flex flex-wrap gap-2">
        <select
          className="h-9 rounded-md border bg-background px-2 text-sm"
          value={variantId}
          onChange={(event) => chooseVariant(event.target.value)}
          aria-label={t("jobs.selectResumeVariant")}
        >
          <option value="">{t("jobs.selectResumeVariant")}</option>
          {variants.map((variant) => (
            <option key={variant.id} value={variant.id}>
              {variant.name}
              {jobOpportunityId && variant.targetJobOpportunityId === jobOpportunityId
                ? ` · ${t("jobs.submitRecommendedBadge")}`
                : variant.isDefault
                  ? ` · ${t("jobs.submitDefaultBadge")}`
                  : ""}
            </option>
          ))}
        </select>
        {selected && versions.length === 0 ? (
          <div data-testid="submit-resume-picker-no-versions">
            <p className="text-sm text-muted-foreground">
              {t("jobs.submitResumeEmptyVersions")}
            </p>
            <Button size="sm" variant="outline" asChild>
              <Link href={`/dashboard/profile/resumes/${selected.id}`}>
                {t("jobs.submitResumeOpenLink")}
              </Link>
            </Button>
          </div>
        ) : (
          <select
            className="h-9 rounded-md border bg-background px-2 text-sm"
            value={versionId}
            onChange={(event) => setVersionId(event.target.value)}
            disabled={!selected}
            aria-label={t("jobs.selectResumeVersion")}
          >
            <option value="">{t("jobs.selectResumeVersion")}</option>
            {versions.map((version) => (
              <option key={version.id} value={version.id}>
                {t("resumeVariants.versionNumber", { number: version.versionNumber })}
                {" · "}
                {t(statusKey(version.status))}
                {version.currentVersion && version.status === "DRAFT" ? ` · ${t("jobs.submitActiveDraft")}` : ""}
              </option>
            ))}
          </select>
        )}
        <Button size="sm" onClick={onSubmit} disabled={!versionId || pending}>
          {t("jobs.submitResumeBind")}
        </Button>
      </div>
      {selected ? (
        <div className="flex flex-wrap gap-1 text-xs" data-testid="submit-resume-badges">
          {recommended ? <span className="rounded-full bg-primary/10 px-2 py-0.5 text-primary">{t("jobs.submitRecommendedBadge")}</span> : null}
          {selected.isDefault ? <span className="rounded-full bg-muted px-2 py-0.5 text-muted-foreground">{t("jobs.submitDefaultBadge")}</span> : null}
        </div>
      ) : null}
      {selected && selectedVersion ? (
        <div className="rounded-md border bg-muted/20 p-2 text-xs text-muted-foreground" data-testid="submit-resume-version-summary">
          <p className="font-medium text-foreground">
            {selected.name}
            {" · "}
            {t("resumeVariants.versionNumber", { number: selectedVersion.versionNumber })}
            {" · "}
            {t(statusKey(selectedVersion.status))}
          </p>
          <p className="mt-1">
            {selectedVersion.label ? `${selectedVersion.label} · ` : ""}
            {t("jobs.submitSummarySections", { count: selectedVersion.sectionCount ?? 0 })}
            {selected.updatedAt ? ` · ${t("jobs.submitSummaryUpdated", { time: formatDateTime(selected.updatedAt) })}` : ""}
            {selectedVersion.frozenAt ? ` · ${t("jobs.submitSummaryFrozen", { time: formatDateTime(selectedVersion.frozenAt) })}` : ""}
          </p>
        </div>
      ) : null}
      {selectedVersion?.status === "DRAFT" ? (
        <p
          className="text-sm text-muted-foreground"
          data-testid="submit-draft-lock-warning"
        >
          {t("jobs.submitDraftSnapshotHint")}
        </p>
      ) : null}
    </div>
  );
}
