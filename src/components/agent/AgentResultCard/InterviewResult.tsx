"use client";

import { useI18n, type TranslateFn } from "@/i18n";
import type {
  AgentInterviewWriteResult,
  AgentListInterviewsResult,
} from "@/models/agent.model";

function Row({ label, value }: { label: string; value?: string | null }) {
  if (!value) return null;
  return (
    <div className="grid grid-cols-[7rem_1fr] gap-2 py-0.5 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className="break-words">{value}</span>
    </div>
  );
}

function statusLabel(t: TranslateFn, status: string) {
  const map: Record<string, string> = {
    PENDING: "agentInterview.st.PENDING",
    IN_PROGRESS: "agentInterview.st.IN_PROGRESS",
    COMPLETED: "agentInterview.st.COMPLETED",
    CANCELLED: "agentInterview.st.CANCELLED",
  };
  return map[status] ? t(map[status]) : status;
}

function timeOf(round: {
  scheduledAt: string | null;
  scheduledAtZone: string | null;
}): string | undefined {
  if (!round.scheduledAt) return undefined;
  const d = new Date(round.scheduledAt);
  if (Number.isNaN(d.getTime())) return undefined;
  try {
    return d.toLocaleString(undefined, {
      timeZone: round.scheduledAtZone ?? undefined,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return round.scheduledAt;
  }
}

export function ListInterviewsResult({
  output,
}: {
  output: AgentListInterviewsResult;
}) {
  const { t } = useI18n();
  if (output.status !== "ok") {
    return (
      <p className="text-sm text-muted-foreground">
        {output.status === "no_job"
          ? t("agentInterview.noInterviews")
          : output.reason}
      </p>
    );
  }
  if (output.interviews.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        {t("agentInterview.noInterviews")}
      </p>
    );
  }
  return (
    <div className="space-y-2">
      {output.jobTitle ? (
        <p className="text-sm font-medium">
          {output.company ? `${output.company} · ` : ""}
          {output.jobTitle}
        </p>
      ) : null}
      <ul className="space-y-1.5">
        {output.interviews.map((round) => (
          <li key={round.stepId} className="text-sm">
            <span className="font-medium">{round.label}</span>
            <span className="text-muted-foreground">
              {round.jobId !== output.jobId && round.jobTitle
                ? ` · ${round.company ? `${round.company} ` : ""}${round.jobTitle}`
                : ""}
              {timeOf(round) ? ` · ${timeOf(round)}` : ""}
              {` · ${statusLabel(t, round.status)}`}
              {round.format ? ` · ${round.format}` : ""}
              {round.reflectionCompletedAt
                ? ` · ${t("agentInterview.reflection")} ✓`
                : ""}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function InterviewWriteResult({
  output,
}: {
  output: AgentInterviewWriteResult;
}) {
  const { t } = useI18n();
  if (output.status !== "ok") {
    return (
      <p className="text-sm">
        {t("agentInterview.failed", { message: output.message })}
      </p>
    );
  }
  const headline =
    output.action === "upsert_round"
      ? output.created
        ? t("agentInterview.savedRound", { label: output.label ?? "" })
        : t("agentInterview.updatedRound", { label: output.label ?? "" })
      : output.action === "save_prep"
        ? t("agentInterview.savedPrep", { count: output.prepCount ?? 0 })
        : t("agentInterview.savedReflection", {
            count: output.reflectionItemCount ?? 0,
          });
  return (
    <div>
      <p className="text-sm font-medium">{headline}</p>
      <div className="mt-1">
        <Row
          label={t("agentInterview.round")}
          value={
            output.jobTitle
              ? `${output.company ? `${output.company} · ` : ""}${output.jobTitle}`
              : undefined
          }
        />
        <Row
          label={t("agentInterview.scheduledAt")}
          value={timeOf({
            scheduledAt: output.scheduledAt ?? null,
            scheduledAtZone: null,
          })}
        />
        <Row
          label={t("agentInterview.status")}
          value={output.roundStatus ? statusLabel(t, output.roundStatus) : undefined}
        />
      </div>
    </div>
  );
}
