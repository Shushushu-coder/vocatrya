"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CircleSlash,
  Loader2,
  XCircle,
} from "lucide-react";
import {
  cancelAgentBackgroundTask,
  getAgentBackgroundTask,
  retryAgentBackgroundTask,
} from "@/actions/agentBackgroundTask.actions";
import { Button } from "@/components/ui/button";
import { MatchJobResult } from "@/components/agent/AgentResultCard/MatchJobResult";
import { ReviewResumeResult } from "@/components/agent/AgentResultCard/ReviewResumeResult";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import type {
  AgentBackgroundedToolResult,
  AgentBackgroundTaskDTO,
  AgentCanonicalMatchJobResult,
  AgentReviewResumeResult,
} from "@/models/agent.model";

const ACTIVE = new Set(["QUEUED", "RUNNING", "CANCELLING"]);
const POLL_MS = 2000;

function isActive(status: string | undefined): boolean {
  return !!status && ACTIVE.has(status);
}

function titleOf(task: AgentBackgroundTaskDTO | null, receipt: AgentBackgroundedToolResult): string {
  return (
    task?.target.jobTitle ??
    task?.target.resumeTitle ??
    receipt.jobTitle ??
    receipt.resumeTitle ??
    ""
  );
}

export function AgentBackgroundTaskCard({
  receipt,
}: {
  receipt: AgentBackgroundedToolResult;
}) {
  const { t } = useI18n();
  const mountedRef = useRef(true);
  const [task, setTask] = useState<AgentBackgroundTaskDTO | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState<"cancel" | "retry" | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pollStopped, setPollStopped] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    const result = await getAgentBackgroundTask({ taskId: receipt.taskId });
    if (!mountedRef.current) return;
    if (!result.success) {
      const code = (result as { code?: string }).code;
      setLoadError(result.message || t("agent.backgroundTask.failed"));
      if (code === "TASK_NOT_FOUND") {
        setPollStopped(true);
      }
      return;
    }
    if (result.data) {
      setTask(result.data.task);
      setLoadError(null);
      setPollStopped(false);
    }
  }, [receipt.taskId, t]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const status = task?.status ?? receipt.taskStatus;
  useEffect(() => {
    if (!isActive(status) || pollStopped) return;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [status, pollStopped, refresh]);

  const cancel = async () => {
    setBusy("cancel");
    try {
      await cancelAgentBackgroundTask({ taskId: receipt.taskId });
      if (!mountedRef.current) return;
      await refresh();
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const retry = async () => {
    setBusy("retry");
    try {
      const result = await retryAgentBackgroundTask({ taskId: receipt.taskId });
      if (!mountedRef.current) return;
      if (result.success && result.data) {
        setTask(result.data.task);
        setLoadError(null);
        setPollStopped(false);
      } else {
        await refresh();
      }
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const running = isActive(status);
  const succeeded = status === "SUCCEEDED";
  const failed = status === "FAILED";
  const cancelled = status === "CANCELLED";
  const title = titleOf(task, receipt);
  const kindLabel = t(
    receipt.kind === "AGENT_MATCH_JOB"
      ? "agent.backgroundTask.matchLabel"
      : "agent.backgroundTask.reviewLabel",
  );
  const stepKey = task?.currentStep
    ? `agent.backgroundTask.step.${task.currentStep}`
    : null;
  const statusLabel = running
    ? status === "QUEUED"
      ? t("agent.backgroundTask.queued")
      : status === "CANCELLING"
        ? t("agent.backgroundTask.cancelling")
        : stepKey
          ? t(stepKey)
          : t("agent.backgroundTask.running")
    : succeeded
      ? t("agent.backgroundTask.succeeded")
      : failed
        ? t("agent.backgroundTask.failed")
        : t("agent.backgroundTask.cancelled");

  return (
    <div
      data-testid="agent-background-task-card"
      className={cn(
        "rounded-sm border text-sm",
        succeeded && "border-emerald-500/40 bg-emerald-500/5",
        failed && "border-destructive/40 bg-destructive/5",
      )}
    >
      <div className="flex items-center gap-2 px-2.5 py-2">
        {running ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
        ) : succeeded ? (
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
        ) : cancelled ? (
          <CircleSlash className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <XCircle className="h-3.5 w-3.5 shrink-0 text-destructive" />
        )}
        <span className="shrink-0 font-medium">{kindLabel}</span>
        {title ? (
          <span className="min-w-0 flex-1 truncate text-muted-foreground" title={title}>
            {title}
          </span>
        ) : (
          <span className="flex-1" />
        )}
        <span
          data-testid="agent-background-task-status"
          className="shrink-0 text-xs text-muted-foreground"
        >
          {statusLabel}
        </span>
        {running ? (
          <Button
            data-testid="agent-background-task-cancel"
            className="h-6 px-2 text-xs"
            disabled={busy !== null || status === "CANCELLING"}
            onClick={() => void cancel()}
            size="sm"
            type="button"
            variant="outline"
          >
            {busy === "cancel"
              ? t("agent.backgroundTask.cancelling")
              : t("agent.backgroundTask.cancel")}
          </Button>
        ) : null}
        {succeeded && task?.result ? (
          <Button
            aria-label={expanded ? t("agent.backgroundTask.collapse") : t("agent.backgroundTask.viewResult")}
            aria-expanded={expanded}
            className="h-6 w-6 shrink-0"
            onClick={() => setExpanded((value) => !value)}
            size="icon"
            type="button"
            variant="ghost"
          >
            {expanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
          </Button>
        ) : null}
      </div>
      {loadError && !failed && !cancelled && !succeeded ? (
        <div className="border-t px-2.5 py-2" data-testid="agent-background-task-load-error">
          <p className="text-xs text-destructive">{loadError}</p>
          <Button
            data-testid="agent-background-task-refresh"
            className="mt-2 h-7 px-2 text-xs"
            disabled={busy !== null}
            onClick={() => void refresh()}
            size="sm"
            type="button"
            variant="outline"
          >
            {t("agent.backgroundTask.retry")}
          </Button>
        </div>
      ) : null}
      {failed ? (
        <div className="border-t px-2.5 py-2" data-testid="agent-background-task-failure">
          <p className="text-xs text-muted-foreground">
            {task?.failureDetail ?? task?.failureCode ?? t("agent.backgroundTask.failed")}
          </p>
          <Button
            data-testid="agent-background-task-retry"
            className="mt-2 h-7 px-2 text-xs"
            disabled={busy !== null}
            onClick={() => void retry()}
            size="sm"
            type="button"
            variant="outline"
          >
            {busy === "retry" ? t("agent.backgroundTask.retrying") : t("agent.backgroundTask.retry")}
          </Button>
        </div>
      ) : null}
      {cancelled ? (
        <p className="border-t px-2.5 py-2 text-xs text-muted-foreground">
          {t("agent.backgroundTask.cancelledDetail")}
        </p>
      ) : null}
      {expanded && succeeded && task?.result ? (
        <div className="border-t px-2.5 py-2" data-testid="agent-background-task-result">
          {receipt.kind === "AGENT_MATCH_JOB" ? (
            <MatchJobResult output={task.result as AgentCanonicalMatchJobResult} />
          ) : (
            <ReviewResumeResult output={task.result as AgentReviewResumeResult} />
          )}
        </div>
      ) : null}
    </div>
  );
}
