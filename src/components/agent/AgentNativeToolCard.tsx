"use client";

import { ClockIcon, Loader2, ShieldAlert, Wrench } from "lucide-react";
import { useI18n } from "@/i18n";
import { Badge } from "@/components/ui/badge";
import { AgentProposalInputBody } from "@/components/agent/AgentApprovalCard";
import { AgentProposalStatus } from "@/components/agent/AgentProposalStatus";
import {
  operationProposalDerivedLabelKey,
  useOperationProposal,
} from "@/components/agent/operationProposalState";
import { TodayPlanWriteResult } from "@/components/agent/AgentResultCard/TodayPlanResult";
import {
  safeActionInputSummary,
  safeActionResultSummary,
} from "@/lib/agent/actionSummaries";
import type { AgentNativeToolPartData } from "@/models/agent.model";

export const NATIVE_TOOL_LABEL_KEYS: Record<string, string> = {
  list_jobs: "nativeSession.tool.listJobs",
  list_questions: "nativeSession.tool.listQuestions",
  query_workspace_sql: "nativeSession.tool.queryWorkspaceSql",
  questions_write: "nativeSession.tool.questionsWrite",
  get_job: "nativeSession.tool.getJob",
  get_resume: "nativeSession.tool.getResume",
  today_plan_read: "nativeSession.tool.todayPlanRead",
  read_webpage: "nativeSession.tool.readWebpage",
  add_job: "nativeSession.tool.addJob",
  update_job: "nativeSession.tool.updateJob",
  update_application_status: "nativeSession.tool.updateApplicationStatus",
  today_plan: "nativeSession.tool.todayPlan",
  list_interviews: "nativeSession.tool.listInterviews",
  interview_write: "nativeSession.tool.interviewWrite",
  review_resume: "nativeSession.tool.reviewResume",
  match_job: "nativeSession.tool.matchJob",
  notion_search: "nativeSession.tool.notionSearch",
  notion_read: "nativeSession.tool.notionRead",
  notion_create_page: "nativeSession.tool.notionCreatePage",
  notion_append_content: "nativeSession.tool.notionAppendContent",
  notion_update_record: "nativeSession.tool.notionUpdateRecord",
  notion_update_content: "nativeSession.tool.notionUpdateContent",
  notion_delete_pages: "nativeSession.tool.notionDeletePages",
  feishu_search_docs: "nativeSession.tool.feishuSearchDocs",
  feishu_read_doc: "nativeSession.tool.feishuReadDoc",
  feishu_create_doc: "nativeSession.tool.feishuCreateDoc",
  feishu_append_content: "nativeSession.tool.feishuAppendContent",
  feishu_update_content: "nativeSession.tool.feishuUpdateContent",
};

export function AgentNativeToolCard({
  data,
}: {
  data: AgentNativeToolPartData;
}) {
  const { t } = useI18n();
  const proposalSnapshot = useOperationProposal({
    proposalId: data.proposalId,
    approvalId: data.approvalId,
  });
  const liveProposal = proposalSnapshot.proposal;
  const labelKey = NATIVE_TOOL_LABEL_KEYS[data.tool];
  const label = labelKey ? t(labelKey) : data.tool;
  const argumentsSummary = safeActionInputSummary(data.argumentsSummary);
  const resultSummary = safeActionResultSummary(data.resultSummary);

  // Non-blocking approval proposal or queued external write: NEVER render as
  // "Completed" / "Saved". Hydrate authoritative state from AgentProposalStatus
  // so approve/reject/withdraw/poll/terminal receipt stay consistent with the
  // hosted AI approval flow across refreshes and restarts.
  if (data.status === "approval_required" || data.status === "queued") {
    // The outer badge is the same durable derived state rendered by the inner
    // detail card. The frozen transcript status is only the pre-hydration
    // fallback, so approval -> queued/running/terminal can never split here.
    const derived = liveProposal?.derived ?? null;
    const outerStatus = derived ?? data.status;
    const pendingLike = derived === "pending" || (!derived && data.status === "approval_required");
    const queuedLike = derived ? derived === "queued" : data.status === "queued";
    const activeLike = derived === "running" || derived === "cancelling";
    const failureLike = derived
      ? ["failed", "rejected", "expired", "uncertain", "unverified"].includes(derived)
      : false;
    const outerLabel = derived
      ? t(`agentProposal.${operationProposalDerivedLabelKey(data.tool, derived)}`)
      : t(
          queuedLike
            ? "nativeSession.tool.queued"
            : "nativeSession.tool.approvalRequired",
        );
    return (
      <div
        data-testid="agent-native-tool-card"
        data-status={outerStatus}
        data-tool={data.tool}
        data-proposal-id={data.proposalId ?? ""}
        data-proposal-derived={derived ?? ""}
        className="rounded-sm border bg-muted/20 p-3 text-xs text-muted-foreground"
      >
        <div className="flex items-center gap-2 font-medium text-foreground">
          {activeLike ? (
            <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden />
          ) : queuedLike ? (
            <ClockIcon className="size-3.5 shrink-0" aria-hidden />
          ) : pendingLike ? (
            <ShieldAlert className="size-3.5 shrink-0" aria-hidden />
          ) : (
            <Wrench className="size-3.5 shrink-0" aria-hidden />
          )}
          <Badge variant={failureLike ? "destructive" : "secondary"}>
            {outerLabel}
          </Badge>
          <span className="text-sm font-semibold">{label}</span>
        </div>

        {data.proposalId || data.approvalId ? (
          <AgentProposalStatus
            proposalId={data.proposalId}
            approvalId={data.approvalId}
            renderInput={(dto) => (
              <AgentProposalInputBody
                toolName={dto.toolName}
                input={dto.input}
                writeTarget={dto.writeTarget}
                createItems={dto.createItems}
              />
            )}
          />
        ) : argumentsSummary ? (
          <p className="mt-1.5 break-words text-xs text-muted-foreground">
            {t("nativeSession.tool.arguments", {
              arguments: argumentsSummary,
            })}
          </p>
        ) : null}
      </div>
    );
  }

  const statusKey =
    data.status === "running"
      ? "nativeSession.tool.running"
      : data.status === "completed"
        ? "nativeSession.tool.completed"
        : "nativeSession.tool.failed";

  return (
    <div
      data-testid="agent-native-tool-card"
      data-status={data.status}
      data-tool={data.tool}
      className="rounded-md border bg-muted/20 px-3 py-2 text-xs text-muted-foreground"
    >
      <div className="flex items-center gap-1.5 font-medium text-foreground">
        {data.status === "running" ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden />
        ) : (
          <Wrench className="size-3.5 shrink-0" aria-hidden />
        )}
        <span>{label}</span>
        <span className="font-normal text-muted-foreground">
          {t(statusKey)}
        </span>
      </div>

      {argumentsSummary ? (
        <p className="mt-1 break-words text-xs text-muted-foreground">
          {t("nativeSession.tool.arguments", {
            arguments: argumentsSummary,
          })}
        </p>
      ) : null}

      {data.tool === "today_plan" && data.status === "completed" && data.todayPlanReceipt ? (
        <TodayPlanWriteResult output={data.todayPlanReceipt} />
      ) : resultSummary ? (
        <p className="mt-1 break-words whitespace-pre-wrap text-xs text-muted-foreground">
          {resultSummary}
        </p>
      ) : null}
    </div>
  );
}
