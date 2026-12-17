"use client";

import { getToolName, type ToolUIPart } from "ai";
import { AddJobResult } from "./AddJobResult";
import {
  UpdateApplicationStatusResult,
  UpdateJobResult,
} from "./JobUpdateResult";
import { GetJobResult, ListJobsResult } from "./JobReadResult";
import { InterviewWriteResult, ListInterviewsResult } from "./InterviewResult";
import {
  ListQuestionsResult,
  QuestionsWriteResult,
} from "./QuestionResult";
import {
  DeckWriteResult,
  GetDeckResult,
  ListDecksResult,
} from "./DeckResult";
import { GetResumeResult } from "./GetResumeResult";
import { ReviewResumeResult } from "./ReviewResumeResult";
import { MatchJobResult } from "./MatchJobResult";
import { CoverLetterResult } from "./CoverLetterResult";
import {
  NotionReadResultCard,
  NotionSearchResultCard,
  NotionWriteResultCard,
} from "./NotionResult";
import {
  FeishuReadResultCard,
  FeishuSearchResultCard,
  FeishuWriteResultCard,
} from "./FeishuResult";
import { SuggestRoleResult } from "./SuggestRoleResult";
import { TodayPlanReadResult, TodayPlanWriteResult } from "./TodayPlanResult";
import { LocalBusinessWriteResult } from "./LocalBusinessWriteResult";
import { UserMemoryResult } from "./UserMemoryResult";
import { WebpageResult } from "./WebpageResult";
import type {
  AgentAddJobResult,
  AgentUpdateApplicationStatusResult as AgentUpdateApplicationStatusResultType,
  AgentUpdateJobResult as AgentUpdateJobResultType,
  AgentCanonicalMatchJobResult,
  AgentCoverLetterResult,
  AgentDeckWriteResult as AgentDeckWriteResultType,
  AgentGetDeckResult,
  AgentGetJobResult,
  AgentGetResumeResult,
  AgentInterviewWriteResult as AgentInterviewWriteResultType,
  AgentListDecksResult,
  AgentListInterviewsResult,
  AgentListJobsResult,
  AgentListQuestionsResult,
  AgentMatchJobResult,
  AgentQuestionsWriteResult,
  AgentNotionReadResult,
  AgentNotionSearchResult,
  AgentNotionWriteResult,
  AgentFeishuReadDocResult,
  AgentFeishuSearchDocsResult,
  AgentFeishuWriteResult,
  AgentReadWebpageResult,
  AgentReviewResumeResult,
  AgentSuggestRoleResult as AgentSuggestRoleResultType,
  AgentTodayPlanReadResult,
  AgentTodayPlanWriteResult,
} from "@/models/agent.model";
import { useI18n } from "@/i18n";
import { Button } from "@/components/ui/button";
import { useAgentChat } from "@/components/agent/AgentChatProvider";
import { AgentOptimisticUndoButton } from "@/components/agent/AgentOptimisticUndoButton";
import { AgentBackgroundTaskCard } from "@/components/agent/AgentBackgroundTaskCard";
import type { AgentBackgroundedToolResult } from "@/models/agent.model";

// A queued detached-write stub is a placeholder, not an outcome — the
// approval card's hydrated proposal status narrates the real lifecycle
// beside it, and rendering it as a result reads as a false "write failed".
function isQueuedWriteStub(output: unknown): boolean {
  return (
    typeof output === "object" &&
    output !== null &&
    (output as { saved?: unknown }).saved === false &&
    (output as { status?: unknown }).status === "queued"
  );
}

export function AgentResultCard({ part }: { part: ToolUIPart }) {
  const { t } = useI18n();
  const { regenerate } = useAgentChat();
  const toolName = getToolName(part);
  if (part.state === "output-denied") {
    return (
      <div className="rounded-sm border p-3 text-sm text-muted-foreground">
        {toolName === "add_job"
          ? t("agent.addJobCancelled")
          : t("agent.cancelledNothingSaved")}
      </div>
    );
  }

  if (part.state === "output-error") {
    if (toolName === "add_job") {
      return (
        <div className="rounded-sm border p-3 text-sm">
          <p>{t("agent.addJobNotAdded")}</p>
          <Button
            className="mt-2 h-7 px-2 text-xs"
            onClick={() => void regenerate?.()}
            size="sm"
            type="button"
            variant="outline"
          >
            {t("agent.retry")}
          </Button>
        </div>
      );
    }
    return (
      <div className="rounded-sm border p-3 text-sm">
        {t("agent.couldNotComplete")}
      </div>
    );
  }

  if (part.state !== "output-available") return null;

  if ((part.output as { status?: unknown } | undefined)?.status === "backgrounded") {
    return <AgentBackgroundTaskCard receipt={part.output as AgentBackgroundedToolResult} />;
  }

  const body =
    toolName === "add_job" ? (
      <AddJobResult
        output={part.output as AgentAddJobResult}
        input={(part.input ?? {}) as Record<string, unknown>}
      />
    ) : toolName === "update_job" ? (
      <UpdateJobResult output={part.output as AgentUpdateJobResultType} />
    ) : toolName === "update_application_status" ? (
      <UpdateApplicationStatusResult
        output={part.output as AgentUpdateApplicationStatusResultType}
      />
    ) : toolName === "list_jobs" ? (
      <ListJobsResult output={part.output as AgentListJobsResult} />
    ) : toolName === "list_interviews" ? (
      <ListInterviewsResult
        output={part.output as AgentListInterviewsResult}
      />
    ) : toolName === "interview_write" ? (
      isQueuedWriteStub(part.output) ? null : (
        <InterviewWriteResult
          output={part.output as AgentInterviewWriteResultType}
        />
      )
    ) : toolName === "list_questions" ? (
      <ListQuestionsResult output={part.output as AgentListQuestionsResult} />
    ) : toolName === "questions_write" ? (
      isQueuedWriteStub(part.output) ? null : (
        <QuestionsWriteResult
          output={part.output as AgentQuestionsWriteResult}
        />
      )
    ) : toolName === "list_decks" ? (
      <ListDecksResult output={part.output as AgentListDecksResult} />
    ) : toolName === "get_deck" ? (
      <GetDeckResult output={part.output as AgentGetDeckResult} />
    ) : toolName === "deck_write" ? (
      isQueuedWriteStub(part.output) ? null : (
        <DeckWriteResult
          output={part.output as AgentDeckWriteResultType}
        />
      )
    ) : toolName === "task_write" ||
      toolName === "job_note_write" ||
      toolName === "reminder_write" ? (
      <LocalBusinessWriteResult
        toolName={toolName}
        output={(part.output ?? {}) as Record<string, unknown>}
      />
    ) : toolName === "user_memory" ? (
      <UserMemoryResult output={(part.output ?? {}) as Record<string, unknown>} />
    ) : toolName === "get_job" ? (
      <GetJobResult output={part.output as AgentGetJobResult} />
    ) : toolName === "read_webpage" ? (
      <WebpageResult output={part.output as AgentReadWebpageResult} />
    ) : toolName === "get_resume" ? (
      <GetResumeResult output={part.output as AgentGetResumeResult} />
    ) : toolName === "review_resume" ? (
      <ReviewResumeResult output={part.output as AgentReviewResumeResult} />
    ) : toolName === "match_job" ? (
      <MatchJobResult
        output={part.output as AgentMatchJobResult | AgentCanonicalMatchJobResult}
      />
    ) : toolName === "generate_cover_letter" ? (
      <CoverLetterResult output={part.output as AgentCoverLetterResult} />
    ) : toolName === "notion_search" ? (
      <NotionSearchResultCard output={part.output as AgentNotionSearchResult} />
    ) : toolName === "notion_read" ? (
      <NotionReadResultCard output={part.output as AgentNotionReadResult} />
    ) : toolName === "notion_create_page" ||
      toolName === "notion_append_content" ||
      toolName === "notion_update_record" ||
      toolName === "notion_update_content" ||
      toolName === "notion_delete_pages" ? (
      isQueuedWriteStub(part.output) ? null : (
        <NotionWriteResultCard output={part.output as AgentNotionWriteResult} />
      )
    ) : toolName === "feishu_search_docs" ? (
      <FeishuSearchResultCard
        output={part.output as AgentFeishuSearchDocsResult}
      />
    ) : toolName === "feishu_read_doc" ? (
      <FeishuReadResultCard
        output={part.output as AgentFeishuReadDocResult}
      />
    ) : toolName === "feishu_create_doc" ||
      toolName === "feishu_append_content" ||
      toolName === "feishu_update_content" ? (
      isQueuedWriteStub(part.output) ? null : (
        <FeishuWriteResultCard
          output={part.output as AgentFeishuWriteResult}
        />
      )
    ) : toolName === "today_plan_read" ? (
      <TodayPlanReadResult
        output={part.output as AgentTodayPlanReadResult}
      />
    ) : toolName === "today_plan" ? (
      <TodayPlanWriteResult
        output={part.output as AgentTodayPlanWriteResult}
      />
    ) : toolName === "suggest_role" ? (
      <SuggestRoleResult
        output={part.output as AgentSuggestRoleResultType}
        toolCallId={part.toolCallId}
      />
    ) : null;

  return body ? (
    <div className="rounded-sm border p-3">
      {body}
      <AgentOptimisticUndoButton output={part.output} toolCallId={part.toolCallId} />
    </div>
  ) : null;
}
