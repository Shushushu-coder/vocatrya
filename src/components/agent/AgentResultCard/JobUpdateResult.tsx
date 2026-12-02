"use client";

import Link from "next/link";
import type {
  AgentUpdateApplicationStatusResult,
  AgentUpdateJobResult,
} from "@/models/agent.model";
import { useI18n } from "@/i18n";
import type { TranslateFn } from "@/i18n/types";

function failure(output: { validationError?: string; unavailable?: string; archived?: boolean }, t: TranslateFn) {
  const reason = output.unavailable ?? output.validationError;
  if (!reason) return null;
  return (
    <p className="text-sm">
      {output.archived
        ? t("agent.updateArchivedJob")
        : t("agent.couldNotUpdateJob", { error: reason })}
    </p>
  );
}

export function UpdateJobResult({ output }: { output: AgentUpdateJobResult }) {
  const { t } = useI18n();
  const failed = failure(output, t);
  if (failed) return failed;
  const fields = output.changedFields ?? [];
  return (
    <div className="text-sm">
      <p>
        {output.noChanges
          ? t("agent.jobAlreadyUpToDate")
          : t("agent.jobUpdated")}
      </p>
      {(output.company || output.title) && (
        <p className="text-muted-foreground">
          {[output.company, output.title].filter(Boolean).join(" · ")}
        </p>
      )}
      {fields.length > 0 && (
        <p className="mt-1 text-xs text-muted-foreground">
          {t("agent.changedFields", { fields: fields.join(", ") })}
        </p>
      )}
      {output.jobId && (
        <Link className="text-xs underline" href={`/dashboard/myjobs/${output.jobId}`}>
          {t("agent.openTheJob")}
        </Link>
      )}
    </div>
  );
}

export function UpdateApplicationStatusResult({
  output,
}: {
  output: AgentUpdateApplicationStatusResult;
}) {
  const { t } = useI18n();
  const failed = failure(output, t);
  if (failed) return failed;
  return (
    <div className="text-sm">
      <p>
        {output.noChanges
          ? t("agent.applicationAlreadyUpToDate")
          : t("agent.applicationUpdated")}
      </p>
      {output.status && (
        <p className="text-muted-foreground">
          {t("agent.applicationStatusNow", { status: output.status })}
        </p>
      )}
      {output.stepLabel && (
        <p className="mt-1 text-xs text-muted-foreground">
          {t("agent.processStepRecorded", {
            label: output.stepLabel,
            result: output.stepResult ?? t("agent.stepPending"),
          })}
        </p>
      )}
      {output.jobId && (
        <Link className="text-xs underline" href={`/dashboard/myjobs/${output.jobId}`}>
          {t("agent.openTheJob")}
        </Link>
      )}
    </div>
  );
}
