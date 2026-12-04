"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  duplicateResumeVariant,
  listResumeTargetJobs,
  listResumeVariants,
} from "@/actions/resumeVariant.actions";
import { toastError, toastSuccess } from "@/lib/toast";
import { useI18n } from "@/i18n";

type VariantOption = {
  id: string;
  name: string;
  isDefault?: boolean;
  updatedAt?: string | Date;
};

type TargetJobOption = {
  id: string;
  title: string;
  company?: { label: string } | null;
};

function targetLabel(job: TargetJobOption | undefined): string {
  if (!job) return "";
  return job.company?.label ? `${job.company.label}·${job.title}` : job.title;
}

function RouterPushOnMount({ href }: { href: string }) {
  const router = useRouter();
  useEffect(() => {
    router.push(href);
  }, [router, href]);
  return null;
}

/** Entry for creating a job-targeted copy through the existing duplicate pipeline. */
export function CustomizeResumeForJobDialog({
  jobOpportunityId,
  sourceMatchAnalysisId,
  triggerClassName,
}: {
  jobOpportunityId: string;
  sourceMatchAnalysisId?: string | null;
  triggerClassName?: string;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [createdResumeId, setCreatedResumeId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [variants, setVariants] = useState<VariantOption[]>([]);
  const [job, setJob] = useState<TargetJobOption | null>(null);
  const [sourceVariantId, setSourceVariantId] = useState("");
  const [name, setName] = useState("");
  const nameTouchedRef = useRef(false);
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    if (!open) return;
    let active = true;
    nameTouchedRef.current = false;
    setSourceVariantId("");
    setName("");
    setLoading(true);
    void Promise.all([listResumeVariants(), listResumeTargetJobs()]).then(([variantResult, jobResult]) => {
      if (!active) return;
      if (!variantResult.success) {
        toastError(variantResult.message);
        setLoading(false);
        return;
      }
      const rows = ((variantResult.data as VariantOption[]) ?? []).filter((row) => row.id);
      const jobs = jobResult.success ? ((jobResult.data as TargetJobOption[]) ?? []) : [];
      const currentJob = jobs.find((row) => row.id === jobOpportunityId) ?? null;
      const preferred = rows.find((row) => row.isDefault) ?? rows[0] ?? null;
      setVariants(rows);
      setJob(currentJob);
      setSourceVariantId((current) => current || preferred?.id || "");
      if (preferred && !nameTouchedRef.current) {
        setName(`${preferred.name} - ${targetLabel(currentJob ?? undefined)}`.trim());
      }
      setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [open, jobOpportunityId]);

  const selected = useMemo(
    () => variants.find((row) => row.id === sourceVariantId) ?? null,
    [variants, sourceVariantId],
  );

  const chooseVariant = (id: string) => {
    setSourceVariantId(id);
    if (nameTouchedRef.current) return;
    const row = variants.find((variant) => variant.id === id);
    if (row) setName(`${row.name} - ${targetLabel(job ?? undefined)}`.trim());
  };

  const create = () => {
    if (!sourceVariantId || !name.trim()) return;
    startTransition(async () => {
      const result = await duplicateResumeVariant({
        sourceVariantId,
        name: name.trim(),
        targetJobOpportunityId: jobOpportunityId,
        sourceMatchAnalysisId: sourceMatchAnalysisId ?? null,
        targetJdVersionId: null,
      });
      if (!result.success) {
        toastError(result.message);
        return;
      }
      const created = result.data as { id?: string } | undefined;
      if (!created?.id) {
        toastError(t("resumeVariants.customizeCreateFailed"));
        return;
      }
      toastSuccess(t("resumeVariants.customizeCreateSuccess"));
      setOpen(false);
      setCreatedResumeId(created.id);
    });
  };

  return (
    <>
    {createdResumeId ? <RouterPushOnMount href={`/dashboard/profile/resumes/${createdResumeId}?leftTab=job`} /> : null}
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" size="sm" variant="outline" className={triggerClassName} data-testid="customize-resume-for-job-trigger">
          {t("resumeVariants.customizeForJob")}
        </Button>
      </DialogTrigger>
      <DialogContent data-testid="customize-resume-for-job-dialog">
        <DialogHeader>
          <DialogTitle>{t("resumeVariants.customizeForJob")}</DialogTitle>
          <DialogDescription>{t("resumeVariants.customizeForJobHint")}</DialogDescription>
        </DialogHeader>
        {variants.length === 0 && !loading ? (
          <p className="text-sm text-muted-foreground">{t("jobs.submitResumeEmptyVariants")}</p>
        ) : (
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="customize-source-resume">{t("resumeVariants.customizeSource")}</Label>
              <select
                id="customize-source-resume"
                className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                value={sourceVariantId}
                disabled={loading}
                onChange={(event) => chooseVariant(event.target.value)}
              >
                {variants.map((variant) => (
                  <option key={variant.id} value={variant.id}>
                    {variant.name}{variant.isDefault ? ` · ${t("jobs.submitDefaultBadge")}` : ""}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="customize-resume-name">{t("resumeVariants.customizeName")}</Label>
              <Input
                id="customize-resume-name"
                value={name}
                disabled={loading}
                onChange={(event) => {
                  nameTouchedRef.current = true;
                  setName(event.target.value);
                }}
              />
            </div>
            <p className="text-xs text-muted-foreground">
              {t("resumeVariants.customizeProvenanceHint", { job: targetLabel(job ?? undefined) || t("common.notAvailable") })}
            </p>
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => setOpen(false)}>
            {t("common.cancel")}
          </Button>
          <Button type="button" onClick={create} disabled={pending || loading || !sourceVariantId || !name.trim()} data-testid="customize-resume-create">
            {pending ? t("common.loading") : t("resumeVariants.customizeCreate")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    </>
  );
}
