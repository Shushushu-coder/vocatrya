"use client";

import { getToolName, type ToolUIPart } from "ai";
import { AgentStatusRow } from "@/components/agent/AgentStatusRow";
import { useI18n } from "@/i18n";

const RUNNING_LABEL_KEYS: Record<string, string> = {
  add_job: "agent.preparingAddJob",
  update_job: "agent.updatingJob",
  update_application_status: "agent.updatingApplicationStatus",
  list_jobs: "agent.listingJobs",
  list_questions: "agent.listingQuestions",
  questions_write: "agent.writingQuestions",
  list_interviews: "agent.listingInterviews",
  interview_write: "agent.updatingInterview",
  get_job: "agent.readingJob",
  read_webpage: "agent.readingWebpage",
  get_resume: "agent.readingResume",
  review_resume: "agent.reviewingResume",
  match_job: "agent.matchingResume",
  generate_cover_letter: "agent.writingCoverLetter",
  list_decks: "agent.listingDecks",
  get_deck: "agent.readingDeck",
  deck_write: "agent.writingDeck",
};

// Confirmation renders null for these states, so this is not redundant with
// it. On a local 8B, deciding on a tool call is the longest phase of a turn.
export function AgentToolRunningCard({ part }: { part: ToolUIPart }) {
  const { t } = useI18n();
  const toolName = getToolName(part);
  return (
    <AgentStatusRow
      label={t(RUNNING_LABEL_KEYS[toolName] ?? "agent.working")}
    />
  );
}
