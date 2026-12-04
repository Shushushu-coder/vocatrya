"use client";

import { useEffect, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { getResumeTargetJobCompare } from "@/actions/resumeJobCompare.actions";
import { useI18n } from "@/i18n";

type CompareData = {
  job: { id: string; title: string; companyName: string | null; archived: boolean };
  jd: { id: string; versionNumber: number; capturedAt: string | Date; coreSummary: string } | null;
  deepMatch: {
    id: string;
    completedAt: string | Date | null;
    createdAt: string | Date;
    overallScore: number | null;
    gaps: string | null;
    resumeOptimizationOpportunities: string | null;
    resumeLabel: string | null;
  } | null;
};

/** Read-only, lazily loaded target-job comparison for the workspace left rail. */
export function ResumeTargetJobComparePanel({ jobOpportunityId }: { jobOpportunityId: string }) {
  const { t, formatDateTime } = useI18n();
  const [data, setData] = useState<CompareData | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);

  const load = async () => {
    setLoading(true);
    setFailed(false);
    const result = await getResumeTargetJobCompare(jobOpportunityId);
    if (result.success) {
      setData((result.data as CompareData) ?? null);
    } else {
      setFailed(true);
    }
    setLoading(false);
  };

  useEffect(() => {
    setData(null);
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobOpportunityId]);

  if (loading) return <p className="text-sm text-muted-foreground">{t("common.loading")}</p>;
  if (failed) {
    return (
      <div className="space-y-2 text-sm" data-testid="target-job-compare-error">
        <p className="flex items-center gap-1 text-destructive"><AlertTriangle className="h-4 w-4" />{t("resumeVariants.targetJobCompareLoadFailed")}</p>
        <Button type="button" size="sm" variant="outline" onClick={() => void load()}>{t("matchAnalysis.retry")}</Button>
      </div>
    );
  }
  if (!data) return null;

  return (
    <div className="space-y-4" data-testid="target-job-compare-panel">
      <div>
        <h3 className="text-sm font-medium">{t("resumeVariants.targetJobCompareJob")}</h3>
        <p className="mt-1 text-sm">
          {data.job.companyName ? `${data.job.companyName} · ` : ""}{data.job.title}
        </p>
        {data.job.archived ? <p className="mt-1 text-xs text-muted-foreground">{t("resumeVariants.statusArchived")}</p> : null}
      </div>

      <div>
        <h3 className="text-sm font-medium">{t("resumeVariants.targetJobJdCore")}</h3>
        {data.jd ? (
          <>
            <p className="mt-1 text-xs text-muted-foreground">
              {t("resumeVariants.versionNumber", { number: data.jd.versionNumber })}
              {" · "}
              {formatDateTime(data.jd.capturedAt)}
            </p>
            <p className="mt-2 whitespace-pre-wrap break-words rounded-md bg-muted/40 p-2 text-xs leading-5" data-testid="target-job-jd-summary">
              {data.jd.coreSummary || t("resumeVariants.targetJobJdEmpty")}
            </p>
          </>
        ) : (
          <p className="mt-1 text-sm text-muted-foreground">{t("resumeVariants.targetJobJdMissing")}</p>
        )}
      </div>

      <div>
        <h3 className="text-sm font-medium">{t("resumeVariants.targetJobDeepMatch")}</h3>
        {data.deepMatch ? (
          <div className="mt-2 space-y-3" data-testid="target-job-deepmatch">
            <p className="text-xs text-muted-foreground">
              {formatDateTime(data.deepMatch.completedAt ?? data.deepMatch.createdAt)}
              {data.deepMatch.overallScore !== null ? ` · ${t("deepMatch.scoreLabel", { score: data.deepMatch.overallScore })}` : ""}
              {data.deepMatch.resumeLabel ? ` · ${data.deepMatch.resumeLabel}` : ""}
            </p>
            {data.deepMatch.gaps ? (
              <section>
                <h4 className="text-xs font-medium">{t("deepMatch.sections.gaps")}</h4>
                <p className="mt-1 whitespace-pre-wrap break-words text-xs leading-5">{data.deepMatch.gaps}</p>
              </section>
            ) : null}
            {data.deepMatch.resumeOptimizationOpportunities ? (
              <section>
                <h4 className="text-xs font-medium">{t("deepMatch.sections.resumeOptimizationOpportunities")}</h4>
                <p className="mt-1 whitespace-pre-wrap break-words text-xs leading-5">{data.deepMatch.resumeOptimizationOpportunities}</p>
              </section>
            ) : null}
            {!data.deepMatch.gaps && !data.deepMatch.resumeOptimizationOpportunities ? (
              <p className="text-sm text-muted-foreground">{t("resumeVariants.targetJobCompareNoGaps")}</p>
            ) : null}
          </div>
        ) : (
          <p className="mt-1 text-sm text-muted-foreground" data-testid="target-job-deepmatch-empty">
            {t("resumeVariants.targetJobNoDeepMatch")}
          </p>
        )}
      </div>
    </div>
  );
}
