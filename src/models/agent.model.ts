import type { DescriptionCompleteness } from "@/models/job.model";
import type { JobMatchScores, ResumeScores } from "@/models/ai.schemas";
import type {
  TodayPlanBuckets as AgentTodayPlanBuckets,
  TodayPlanUndoResult as AgentTodayPlanUndoResult,
  TodayPlanWriteResult as AgentTodayPlanWriteResult,
} from "@/lib/todayPlan/types";

// Dependency-free by design: client components import these types, so nothing
// here may pull in Prisma or server-only code. Type-only imports are erased.

export type PageContext = {
  route?: string;
  jobId?: string;
  resumeId?: string;
};

// Custom data part, not a FileUIPart: a file part is a standard type that
// convertToModelMessages would carry to the model in full, defeating head
// truncation. Data parts are dropped, which is why the head is injected.
export const AGENT_PASTE_PART_TYPE = "data-paste";

export type AgentPastePartData = {
  id: string;
  text: string;
  chars: number;
  truncated: boolean;
  consumed?: boolean;
};

export type AgentPastePart = {
  type: typeof AGENT_PASTE_PART_TYPE;
  id?: string;
  data: AgentPastePartData;
};

export function isAgentPastePart(part: unknown): part is AgentPastePart {
  const candidate = part as AgentPastePart | undefined;
  return (
    !!candidate &&
    candidate.type === AGENT_PASTE_PART_TYPE &&
    typeof candidate.data?.text === "string"
  );
}

// A picked-and-extracted local file (AWU-FILES). Same custom-data-part rule
// as the paste chip: a FileUIPart would be carried whole into the model
// context, so the wire part is custom and the route injects the extracted
// text itself on the turn it arrived. `text` is the server-extracted text —
// the persisted part doubles as the preview (what the card shows is what the
// model was sent).
export const AGENT_FILE_PART_TYPE = "data-file";

export type AgentFilePartData = {
  id: string;
  name: string;
  mediaType: string;
  size: number;
  chars: number;
  truncated: boolean;
  text: string;
};

export type AgentFilePart = {
  type: typeof AGENT_FILE_PART_TYPE;
  id?: string;
  data: AgentFilePartData;
};

export function isAgentFilePart(part: unknown): part is AgentFilePart {
  const candidate = part as AgentFilePart | undefined;
  return (
    !!candidate &&
    candidate.type === AGENT_FILE_PART_TYPE &&
    typeof candidate.data?.name === "string" &&
    typeof candidate.data?.text === "string"
  );
}

// A user-attached image for any multimodal AI step. The PERSISTED part is
// metadata only — name/mediaType/size, no bytes. On the send wire only,
// `dataUrl` rides inside `data` as a transient field that conversationRequest
// validates and strips before anything is written; backups, D08 cross-role
// sync and history therefore can never carry raw media bytes.
export const AGENT_IMAGE_PART_TYPE = "data-image";

export type AgentImagePartData = {
  id: string;
  name: string;
  mediaType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  size: number;
  /** Wire-only base64 data URL; never persisted. */
  dataUrl?: string;
};

export type AgentImagePart = {
  type: typeof AGENT_IMAGE_PART_TYPE;
  id?: string;
  data: AgentImagePartData;
};

export function isAgentImagePart(part: unknown): part is AgentImagePart {
  const candidate = part as AgentImagePart | undefined;
  return (
    !!candidate &&
    candidate.type === AGENT_IMAGE_PART_TYPE &&
    typeof candidate.data?.name === "string" &&
    typeof candidate.data?.mediaType === "string" &&
    typeof candidate.data?.size === "number"
  );
}

// A user-attached audio or video clip for multimodal AI paths. Same transient
// wire contract as `data-image`: `dataUrl` rides on send only and is stripped
// at admission so persisted history holds metadata only.
export const AGENT_MEDIA_PART_TYPE = "data-media";

export type AgentMediaPartData = {
  id: string;
  name: string;
  kind: "audio" | "video";
  mediaType: string;
  size: number;
  /** Wire-only base64 data URL; never persisted. */
  dataUrl?: string;
};

export type AgentMediaPart = {
  type: typeof AGENT_MEDIA_PART_TYPE;
  id?: string;
  data: AgentMediaPartData;
};

export function isAgentMediaPart(part: unknown): part is AgentMediaPart {
  const candidate = part as AgentMediaPart | undefined;
  return (
    !!candidate &&
    candidate.type === AGENT_MEDIA_PART_TYPE &&
    (candidate.data?.kind === "audio" || candidate.data?.kind === "video") &&
    typeof candidate.data?.name === "string" &&
    typeof candidate.data?.mediaType === "string" &&
    typeof candidate.data?.size === "number"
  );
}

export type AgentResolvedEntity = {
  id: string;
  label: string;
  created: boolean;
};

// What add_job returns to the model AND to the result card. The card composes
// its own copy from these fields — never from createJobFromNames' message,
// which is MCP-facing protocol text naming tools the chat does not expose.
export type AgentAddJobResult = {
  created: boolean;
  jobId?: string;
  /** Canonical JobOpportunity id. Same value as jobId on the canonical path. */
  jobOpportunityId?: string;
  company?: string;
  title?: string;
  duplicateOf?: { id: string; title: string; company: string };
  resolutions: AgentResolvedEntity[];
  descriptionSource?: "pasted" | "model";
  descriptionChars?: number;
  descriptionCompleteness?: DescriptionCompleteness;
  validationError?: string;
  // The card renders validationError verbatim, so a recovery instruction
  // written at the model reaches the user as prose about itself. Set this
  // wherever the two audiences need different words; Zod's own messages name
  // the field and its values and read fine unaided, so they leave it unset.
  displayError?: string;
};

// What update_job returns to the model AND to the result card. updated is
// true whenever the write committed — including a repeat call whose supplied
// values already matched (noChanges marks that no-op honestly).
export type AgentUpdateJobResult = {
  updated: boolean;
  jobId?: string;
  /** Canonical JobOpportunity id. Same value as jobId on the canonical path. */
  jobOpportunityId?: string;
  company?: string;
  title?: string;
  /** Field names that actually changed on the record. */
  changedFields?: string[];
  /** True when every supplied field already matched — nothing was written. */
  noChanges?: boolean;
  fieldDiffs?: { field: string; before: unknown; after: unknown; cleared?: boolean }[];
  resolutions?: AgentResolvedEntity[];
  /** The job exists but is archived — the write was refused, not applied. */
  archived?: boolean;
  validationError?: string;
  displayError?: string;
  /** Runtime family was blocked — jobs are not writable in this mode. */
  unavailable?: string;
};

// What update_application_status returns to the model AND to the result card.
// `status` echoes the overall pipeline state after the write; the step fields
// report the recorded process step. A repeat of the same status/round is a
// no-op, never a duplicate record — replayed marks that honestly.
export type AgentUpdateApplicationStatusResult = {
  updated: boolean;
  jobId?: string;
  status?: string;
  appliedDate?: string;
  stepId?: string;
  stepLabel?: string;
  stepResult?: string | null;
  /** True when this call created the step row (false when it matched an existing one). */
  stepCreated?: boolean;
  /** True when nothing changed — the job already had this status/step state. */
  noChanges?: boolean;
  changedFields?: string[];
  replayed?: boolean;
  fieldDiffs?: { field: string; before: unknown; after: unknown; cleared?: boolean }[];
  archived?: boolean;
  validationError?: string;
  displayError?: string;
  unavailable?: string;
};

// Which rule picked the resume. Surfaced so the result card can say "your
// default resume" instead of leaving the user guessing which one was read.
export type AgentResumeSource = "named" | "page" | "default" | "only";

export type AgentJobLatestMatch = {
  analysisType: "fast_screening" | "deep_match" | "legacy";
  verdict?: string | null;
  score?: number | null;
  summary?: string | null;
  isStale?: boolean;
  analyzedAt?: string | null;
};

// What get_resume returns to the model AND to the result card. resumeText is
// the only large field; the card must never render it.
export type AgentJobSummary = {
  id: string;
  title: string | null;
  company: string | null;
  status: string | null;
  location: string | null;
  salaryRange?: string | null;
  workplaceType?: string | null;
  jobType?: string | null;
  /** "YYYY-MM-DD" calendar-day deadline carrier, when the position has one. */
  deadlineOn?: string | null;
  /** Normalized: "dateOnly" | "minute" | "fullInstant" | "unknown" | null. */
  deadlinePrecision?: string | null;
  latestMatch?: AgentJobLatestMatch | null;
  createdAt: string | null;
  updatedAt: string | null;
};

export type AgentListJobsResult =
  | {
      status: "ok";
      jobs: AgentJobSummary[];
      total: number;
      truncated: boolean;
      offset?: number;
      hasMore?: boolean;
    }
  | { status: "unavailable"; reason: string };

// ─── QUESTIONS ──────────────────────────────────────────────────────────
// What list_questions returns to the model AND to the result card. Full
// answers are opt-in (includeAnswers=true or questionIds) so routine browsing
// stays compact while answer analysis reads the complete text.
export type AgentQuestionFolderSummary = {
  id: string;
  name: string;
  questionCount: number;
};

export type AgentQuestionSummary = {
  id: string;
  question: string;
  hasAnswer: boolean;
  /** Plain-text excerpt of the stored answer, bounded by getDescriptionExcerpt. */
  answerPreview: string | null;
  /** Full plain-text answer (bounded), returned when includeAnswers or questionIds is requested. */
  answer?: string | null;
  answerTruncated?: boolean;
  folder: { id: string; name: string } | null;
  tags: { id: string; label: string }[];
  category: string | null;
  createdAt: string | null;
};

export type AgentListQuestionsResult =
  | {
      status: "ok";
      questions: AgentQuestionSummary[];
      folders?: AgentQuestionFolderSummary[];
      total: number;
      truncated: boolean;
      offset?: number;
      hasMore?: boolean;
    }
  | { status: "tag_not_found"; tag: string; availableTags: string[] }
  | { status: "folder_not_found"; folder: string; availableFolders: string[] }
  | { status: "unavailable"; reason: string };

export type AgentQuestionsWriteItemResult = {
  index: number;
  question: string;
  status: "created" | "duplicate" | "failed";
  questionId?: string;
  /** Present on duplicates: the existing row that already carries the text. */
  existingQuestionId?: string;
  detail?: string;
};

// What questions_write returns to the model AND to the result card. The card
// composes its own copy from these fields — per-item outcomes stay visible
// even when the batch partially succeeded.
export type AgentQuestionsWriteResult =
  | {
      action: "create";
      status: "ok" | "partial" | "failed";
      saved: boolean;
      createdCount: number;
      duplicateCount: number;
      failedCount: number;
      items: AgentQuestionsWriteItemResult[];
      /** Labels of tags created (not matched) while writing. */
      newTags: string[];
      validationError?: string;
      displayError?: string;
    }
  | {
      action: "update";
      status: "ok" | "failed";
      saved: boolean;
      questionId?: string;
      /** Question stem the write targeted — user-facing positioning, so the
       * receipt and card never have to lean on the bare UUID. */
      question?: string;
      /** Field names that actually changed on the record. */
      changedFields?: string[];
      /** True when every supplied field already matched — nothing was written. */
      noChanges?: boolean;
      fieldDiffs?: { field: string; before: unknown; after: unknown; cleared?: boolean }[];
      /** Fields whose stored value drifted from the proposal-frozen original
       * during the approval wait — the write was refused, not applied. */
      conflictFields?: string[];
      /** Conflicted fields whose freeze-time original-value evidence itself
       * was unavailable; the write failed closed rather than re-basing. */
      evidenceMissingFields?: string[];
      /** Current stored truth for conflicted fields, so the model can align
       * and re-propose without guessing. */
      latestSnapshot?: Record<string, { value: unknown }>;
      newTags?: string[];
      detail?: string;
      validationError?: string;
      displayError?: string;
    };

// ─── DECK-STUDIO-S3 presentation decks ─────────────────────────────────────
// What list_decks / get_deck / deck_write return to the model AND to the
// result card. slidesHash is the CAS watermark fingerprint of the canonical
// slide array; archived decks are physically invisible to every variant.
export type AgentDeckListItem = {
  id: string;
  title: string;
  category: string;
  themeId: string;
  updatedAt: string;
  createdAt: string;
  pinnedAt: string | null;
  sourceType: string | null;
  sourceId: string | null;
  slidesHash: string;
  slideCount: number;
  firstSlideTitle: string;
  layouts: string[];
};

export type AgentListDecksResult =
  | {
      status: "ok";
      total: number;
      offset: number;
      hasMore: boolean;
      truncated: boolean;
      decks: AgentDeckListItem[];
    }
  | { status: "unavailable"; reason: string };

export type AgentDeckDetail = {
  id: string;
  title: string;
  category: string;
  themeId: string;
  slides: {
    id: string;
    layout: string;
    title: string;
    takeaway: string;
    speakerNotes?: string;
    defenseNotes?: string;
  }[];
  slideCount: number;
  sourceType: string | null;
  sourceId: string | null;
  pinnedAt: string | null;
  createdAt: string;
  updatedAt: string;
  slidesHash: string;
};

export type AgentGetDeckResult =
  | { status: "ok"; deck: AgentDeckDetail }
  | { status: "not_found"; deckId: string; message: string }
  | { status: "unavailable"; deckId?: string; message?: string; reason?: string }
  | { status: "failed"; validationError: string };

export type AgentDeckWriteResult = {
  action: "create" | "update";
  status: "ok" | "failed";
  saved: boolean;
  deckId?: string;
  title?: string;
  category?: string;
  themeId?: string;
  updatedAt?: string;
  slidesHash?: string;
  slideCount?: number;
  updated?: boolean;
  /** True when every supplied field already matched — nothing was written. */
  noChanges?: boolean;
  changedFields?: string[];
  fieldDiffs?: { field: string; before: unknown; after: unknown; cleared?: boolean }[];
  /** Fields whose stored value drifted from the proposal-frozen original
   * during the approval wait — the write was refused, not applied. */
  conflictFields?: string[];
  /** Conflicted fields whose freeze-time original-value evidence itself was
   * unavailable; the write failed closed rather than re-basing. */
  evidenceMissingFields?: string[];
  /** Current stored truth for conflicted fields, so the model can align and
   * re-propose without guessing. */
  latestSnapshot?: Record<string, { value: unknown }>;
  staleWrite?: boolean;
  entityKey?: string;
  validationError?: string;
};

// What suggest_role returns to the result card: which sibling fits the
// request and the text to prefill in its composer. The card writes nothing
// — the user reviews the draft and presses send in the target role.
export type AgentSuggestRoleResult = {
  role: "insight" | "pilot" | "reflect";
  question: string;
};

export type AgentGetJobDetail = AgentJobSummary & {
  source: string | null;
  jobUrl: string | null;
  appliedDate: string | null;
  dueDate: string | null;
  jobDescription: string;
  descriptionChars: number;
  descriptionTruncated: boolean;
};

export type AgentGetJobResult =
  | {
      status: "ok";
      job: AgentGetJobDetail;
    }
  | {
      status: "ok_batch";
      jobs: AgentGetJobDetail[];
      missingJobIds?: string[];
    }
  | { status: "no_job" }
  | { status: "unavailable"; reason: string };

// One interview round = one INTERVIEW ApplicationProcessStep. Reflection
// fields come from its 1:1 ApplicationInterviewDetail; prepPoints ride the
// detail's structuredData "prep" key. All text is bounded for the model.
export type AgentInterviewRound = {
  stepId: string;
  attemptId: string;
  jobId: string;
  jobTitle: string | null;
  company: string | null;
  label: string;
  /** PENDING | IN_PROGRESS | COMPLETED | CANCELLED */
  status: string;
  scheduledAt: string | null;
  scheduledAtPrecision: string | null;
  scheduledAtZone: string | null;
  completedAt: string | null;
  result: string | null;
  notes: string | null;
  format: string | null;
  prepPoints: string[] | null;
  reflectionCompletedAt: string | null;
  reflectionItemCount: number;
  /** Bounded debrief text (may be truncated). */
  reflectionText: string | null;
  reflectionTruncated?: boolean;
  /** Bounded preview of per-question notes. */
  reflectionItems?: { questionText: string; answerNotes: string | null }[];
};

export type AgentListInterviewsResult =
  | {
      status: "ok";
      jobId: string | null;
      jobTitle?: string | null;
      company?: string | null;
      interviews: AgentInterviewRound[];
      total: number;
      truncated: boolean;
    }
  | { status: "no_job" }
  | { status: "unavailable"; reason: string };

// What interview_write returns to the model AND to the result card.
export type AgentInterviewWriteResult =
  | {
      status: "ok";
      action: "upsert_round" | "save_prep" | "save_reflection";
      saved: true;
      created?: boolean;
      stepId: string;
      jobId: string;
      jobTitle?: string | null;
      company?: string | null;
      label?: string;
      roundStatus?: string;
      scheduledAt?: string | null;
      prepCount?: number;
      reflectionCompletedAt?: string | null;
      reflectionItemCount?: number;
      noChanges?: boolean;
      changedFields?: string[];
      fieldDiffs?: { field: string; before: unknown; after: unknown; cleared?: boolean }[];
    }
  | {
      status: "failed";
      action: string;
      saved: false;
      code?: string;
      message: string;
    };

export type AgentGetResumeResult =
  | {
      status: "ok";
      resumeId: string;
      title: string;
      resumeText: string;
      chars: number;
      truncated: boolean;
      source: AgentResumeSource;
      ambiguousTitle?: boolean;
    }
  | { status: "needs_selection"; resumes: { id: string; title: string }[] }
  | { status: "no_resumes" }
  | { status: "unreadable"; title: string; reason: string }
  | { status: "unavailable"; reason: string };

// Transient stream part carrying a nested generation's tokens. It is never
// persisted: the finished artifact lands in the tool result, and keeping both
// would duplicate it in storage and in model context. Shared by review_resume
// and match_job — the toolCallId key is what keeps two of them apart.
export const AGENT_NESTED_STREAM_PART_TYPE = "data-nested-stream";

export type AgentNestedStreamData = { delta: string };

// Lightweight receipt returned immediately when a heavy analysis moves onto
// the durable harness runner. It carries only user-facing target metadata and
// the task identity — never prompts, material text, credentials, or raw rows.
export type AgentBackgroundedToolResult = {
  status: "backgrounded";
  taskId: string;
  kind: "AGENT_MATCH_JOB" | "AGENT_REVIEW_RESUME";
  taskStatus: "QUEUED" | "RUNNING";
  jobId?: string;
  jobTitle?: string;
  company?: string;
  resumeId?: string;
  resumeTitle?: string;
  sourceLabel?: string;
};

export type AgentBackgroundTaskDTO = {
  id: string;
  kind: "AGENT_MATCH_JOB" | "AGENT_REVIEW_RESUME" | string;
  status: "QUEUED" | "RUNNING" | "CANCELLING" | "SUCCEEDED" | "FAILED" | "CANCELLED" | string;
  currentStep: string | null;
  failureCode: string | null;
  failureDetail: string | null;
  cancelRequested: boolean;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  target: {
    jobId?: string;
    jobTitle?: string;
    company?: string;
    resumeId?: string;
    resumeTitle?: string;
    sourceLabel?: string;
  };
  result?: unknown;
};

// What review_resume returns to the model AND to the result card. The resume
// text is deliberately absent — follow-ups answer from `body`, not from the
// serialization.
export type AgentReviewResumeResult =
  | {
      status: "ok";
      resumeId: string;
      title: string;
      scores: ResumeScores;
      body: string;
      saved: boolean;
      saveError?: string;
    }
  | { status: "needs_selection"; resumes: { id: string; title: string }[] }
  | { status: "no_resumes" }
  | { status: "unreadable"; title: string; reason: string }
  | { status: "generation_failed"; title: string; reason: string }
  | { status: "unavailable"; reason: string }
  | AgentBackgroundedToolResult;

// What match_job returns to the model AND to the result card. Neither the
// resume text nor the job description is here — follow-ups answer from `body`.
export type AgentMatchJobResult =
  | {
      status: "ok";
      jobId: string;
      jobTitle: string;
      company: string;
      resumeId: string;
      resumeTitle: string;
      scores: JobMatchScores;
      body: string;
      saved: boolean;
      saveError?: string;
    }
  | { status: "no_job" }
  | { status: "needs_selection"; resumes: { id: string; title: string }[] }
  | { status: "no_resumes" }
  | { status: "unreadable"; what: "job" | "resume"; title: string; reason: string }
  | { status: "generation_failed"; jobTitle: string; reason: string };

// The canonical (fresh-native/full) match_job result — a FAST_SCREENING
// verdict, never a legacy score. It parallels the legacy union above rather
// than extending it: the canonical tool does not stream nested tokens, does
// not return body text, and names its failures with stable codes the result
// card maps to messages. `source` records which material actually fed the
// run; `analysisId` is the durable MatchAnalysis row the run appended to the
// job's match history.
export type AgentCanonicalMatchJobResult =
  | {
      status: "ok";
      analysisId: string;
      jobId: string;
      jobTitle: string;
      company: string;
      source:
        | { kind: "career-profile" }
        | {
            kind: "resume-version";
            variantId: string;
            resumeTitle: string;
            versionId: string;
            versionNumber: number;
          };
      verdict: string;
      reasons: string | null;
      hardRequirements: string | null;
      coreMatch: string | null;
      preferenceMatch: string | null;
      provider: string | null;
      model: string | null;
      completedAt: string | null;
      saved: true;
      historyCount?: number;
    }
  | { status: "no_job" }
  | { status: "needs_selection"; resumes: { id: string; title: string }[] }
  | { status: "no_resumes" }
  | { status: "unavailable"; code: string; reason: string }
  | { status: "failed"; code: string; detail?: string | null }
  | AgentBackgroundedToolResult;

// What generate_cover_letter returns to the model AND to the result card. The
// letter body is here so a follow-up ("make it shorter") answers from it; the
// resume text and the job description are not.
export type AgentCoverLetterResult =
  | {
      status: "ok";
      jobId: string;
      jobTitle: string;
      company: string;
      resumeId: string;
      resumeTitle: string;
      body: string;
      coverLetterId?: string;
      coverLetterTitle?: string;
      saved: boolean;
      saveError?: string;
    }
  | { status: "no_job" }
  | { status: "no_description"; jobTitle: string }
  | { status: "needs_selection"; resumes: { id: string; title: string }[] }
  | { status: "no_resumes" }
  | { status: "unreadable"; what: "job" | "resume"; title: string; reason: string }
  | { status: "generation_failed"; jobTitle: string; reason: string };

// Tools that run their own generation and stream it as transient parts. The
// transcript and the provider both branch on this rather than on a chain of
// name comparisons that grows with every nested tool.
export const AGENT_NESTED_TOOLS = [
  "review_resume",
  "match_job",
  "generate_cover_letter",
] as const;

export function isNestedTool(name: string): boolean {
  return (AGENT_NESTED_TOOLS as readonly string[]).includes(name);
}

// Tools that end the turn. The result card renders deterministically from
// structured fields, so a second generation just to narrate it is 10-30s of
// local inference for a sentence that could be wrong. A tool that runs its
// own generation MUST be listed here or a single turn can chain two of them
// and blow the turn timeout, discarding both.
export const AGENT_CHAT_TERMINAL_TOOLS = [
  "add_job",
  // Every today_plan outcome is a settled card (saved / ambiguous / not
  // found / failed) — a follow-up answer would only re-narrate the card.
  "today_plan",
  // Same settled-card rule as add_job: create/update receipts render
  // deterministically, and a validation failure must leave the model its
  // retry step.
  "questions_write",
  // DECK-STUDIO-S3: identical settled-card semantics — approval pause,
  // saved/noChanges/stale receipts render as cards; only a validationError
  // keeps the turn alive for same-turn repair.
  "deck_write",
  ...AGENT_NESTED_TOOLS,
] as const;

// A write tool is terminal once it has SETTLED — written, hit a duplicate, or
// asked for approval — not merely once it has been called. A call that cannot
// write skips approval and so fails inside the same step that made it, and
// hasToolCall would end the turn on the one step the model needs to retry in,
// leaving the user a red card and no answer.
function writeCallSettled(
  toolName: string,
  step: {
    toolCalls?: readonly { toolName: string; invalid?: boolean }[];
    toolResults?: readonly { toolName: string; output?: unknown }[];
  },
): boolean {
  const call = step.toolCalls?.find((c) => c.toolName === toolName);
  if (!call) return false;
  // A call whose input failed the tool's own schema never reaches execute:
  // the SDK marks it invalid and emits a tool-error, so it produces no
  // tool-result and would otherwise read as a pending approval below. It is
  // the same retryable failure as a validationError, one layer up.
  if (call.invalid) return false;
  const result = step.toolResults?.find((r) => r.toolName === toolName);
  // No result yet means the call is waiting on the approval card, and nothing
  // more can happen this turn.
  if (!result) return true;
  return !(result.output as { validationError?: string } | undefined)
    ?.validationError;
}

export function addJobSettled(step: {
  toolCalls?: readonly { toolName: string; invalid?: boolean }[];
  toolResults?: readonly { toolName: string; output?: unknown }[];
}): boolean {
  return writeCallSettled("add_job", step);
}

export function questionsWriteSettled(step: {
  toolCalls?: readonly { toolName: string; invalid?: boolean }[];
  toolResults?: readonly { toolName: string; output?: unknown }[];
}): boolean {
  return writeCallSettled("questions_write", step);
}

export function deckWriteSettled(step: {
  toolCalls?: readonly { toolName: string; invalid?: boolean }[];
  toolResults?: readonly { toolName: string; output?: unknown }[];
}): boolean {
  return writeCallSettled("deck_write", step);
}

// ─── read_webpage ─────────────────────────────────────────────────────────
// `content` is nonce-delimited untrusted page text for the model; the result
// card never renders it, only the metadata around it.
export type AgentReadWebpageResult =
  | {
      ok: true;
      url: string;
      finalUrl: string;
      title?: string;
      fetchedAt: string;
      truncated: boolean;
      content: string;
    }
  | { ok: false; code: string; url?: string; status?: number };

// ─── EXT-NOTION ───────────────────────────────────────────────────────────

export type AgentNotionSearchItem = {
  id: string;
  title: string;
  objectType?: string;
  url?: string;
  lastEditedAt?: string;
};

export type AgentNotionSearchResult =
  | {
      found: true;
      results: AgentNotionSearchItem[];
      truncated?: boolean;
    }
  | { found: false; code?: string; rawPreview?: string };

export type AgentNotionReadResult =
  | {
      found: true;
      target: string;
      title?: string;
      url?: string;
      content: string;
      truncated?: boolean;
    }
  | { found: false; code: string };

export type AgentNotionWriteVerify = {
  tool: "notion_search" | "notion_read";
  query?: string;
  target?: string;
};

export type AgentNotionWriteResult =
  | {
      saved: true;
      tool: string;
      pageId?: string;
      /** Every page a batch delete moved. Present on notion_delete_pages. */
      pageIds?: string[];
      url?: string;
      title?: string;
      warnings?: string[];
    }
  | {
      saved: false;
      tool: string;
      status:
        | "failed"
        | "unknown"
        | "verification_required"
        | "reauth_required"
        | "denied"
        // Detached execution: the write is queued on its harness task. A
        // queued stub is not a write receipt — hasWriteReceipt stays false.
        | "queued";
      code: string;
      /** Model-facing fixed text or the remote's own validation message. */
      detail?: string;
      verify?: AgentNotionWriteVerify;
      /** Durable proposal/task identity returned by the queued stub. */
      proposalId?: string;
      taskId?: string;
      taskStatus?: string;
    };

// ─── EXT-FEISHU ───────────────────────────────────────────────────────────

export type AgentFeishuDocItem = {
  id: string;
  title: string;
  objectType?: string;
  url?: string;
  /** Where the item was listed from — app space, a folder, or a wiki space. */
  container?: string;
  editedAt?: string;
};

export type AgentFeishuSearchDocsResult =
  | {
      found: true;
      results: AgentFeishuDocItem[];
      truncated?: boolean;
    }
  | { found: false; code?: string; rawPreview?: string };

export type AgentFeishuBlockSummary = {
  blockId: string;
  type: string;
  text: string;
};

export type AgentFeishuReadDocResult =
  | {
      found: true;
      target: string;
      documentId: string;
      title?: string;
      url?: string;
      content: string;
      truncated?: boolean;
      blocks?: AgentFeishuBlockSummary[];
      blocksTruncated?: boolean;
    }
  | { found: false; code: string };

export type AgentFeishuWriteVerify = {
  tool: "feishu_search_docs" | "feishu_read_doc";
  query?: string;
  target?: string;
};

export type AgentFeishuWriteResult =
  | {
      saved: true;
      tool: string;
      documentId?: string;
      url?: string;
      title?: string;
      warnings?: string[];
    }
  | {
      saved: false;
      tool: string;
      status:
        | "failed"
        | "unknown"
        | "verification_required"
        | "reauth_required"
        | "denied"
        | "queued";
      code: string;
      detail?: string;
      verify?: AgentFeishuWriteVerify;
      proposalId?: string;
      taskId?: string;
      taskStatus?: string;
    };
// ─── TODAY-PLAN ───────────────────────────────────────────────────────────
// Shapes live in src/lib/todayPlan/types.ts — client-safe, shared with the
// popover and server actions. Aliased here so card code reads the same
// naming convention as every other tool output.

export type {
  AgentTodayPlanBuckets,
  AgentTodayPlanUndoResult,
  AgentTodayPlanWriteResult,
};

export type AgentTodayPlanSuggestion = {
  openTasks: { taskId: string; title: string }[];
  upcoming: {
    kind: string;
    label: string;
    date: string | null;
    roleTitle: string | null;
    companyName: string | null;
  }[];
  awaitingReflection: { count: number; items: { label: string }[] };
  /**
   * M2.2 dual-track job-search preferences: `structured` is the
   * authoritative business-table snapshot; `conversationMemory` carries the
   * labeled 对话沉淀偏好 notes — advisory only, never overriding the
   * structured fields. Absent when nothing exists or the read degraded.
   */
  jobPreferences?: {
    structured: Record<string, string>;
    conversationMemory: {
      category: string;
      key: string;
      content: string;
    }[];
  };
  /** Sources the snapshot could not read — the model reports the gap plainly. */
  degraded: string[];
};

export type AgentTodayPlanReadResult =
  | {
      status: "ok";
      timeZone: string;
      today: string;
      tomorrow: string;
      buckets: AgentTodayPlanBuckets;
      suggestions: AgentTodayPlanSuggestion;
    }
  | { status: "unavailable"; reason: "no_conversation" | "read_failed" };

// ─── NATIVE-SEARCH ────────────────────────────────────────────────────────
// Non-transient custom part written only when the native runtime reports real
// `webSearch` events; model prose alone never produces this part.
export const AGENT_NATIVE_SEARCH_PART_TYPE = "data-native-search";

export type AgentNativeSearchActionType =
  | "search"
  | "open_page"
  | "find_in_page"
  | "other";

export type AgentNativeSearchSource = {
  url: string;
  title?: string;
  host?: string;
};

export type AgentNativeSearchPartData = {
  version: 1;
  kind: "search";
  itemId: string;
  status: "started" | "completed";
  actionType: AgentNativeSearchActionType;
  query: string;
  queries: string[];
  pattern?: string;
  sources: AgentNativeSearchSource[];
  occurredAt?: string;
};

export type AgentNativeSearchPart = {
  type: typeof AGENT_NATIVE_SEARCH_PART_TYPE;
  id?: string;
  data: AgentNativeSearchPartData;
};

export function isAgentNativeSearchPart(
  part: unknown,
): part is AgentNativeSearchPart {
  const candidate = part as AgentNativeSearchPart | undefined;
  const data = candidate?.data;
  return (
    !!candidate &&
    candidate.type === AGENT_NATIVE_SEARCH_PART_TYPE &&
    !!data &&
    data.version === 1 &&
    data.kind === "search" &&
    typeof data.itemId === "string" &&
    data.itemId.length > 0 &&
    (data.status === "started" || data.status === "completed") &&
    Array.isArray(data.sources)
  );
}

// ─── NATIVE-TOOL ──────────────────────────────────────────────────────────
// Non-transient custom part written only when the native runtime reports a
// real `mcpToolCall` on the controlled vocatrya_business bridge. Summaries
// are already bounded/redacted upstream — no raw arguments or credentials.
export const AGENT_NATIVE_TOOL_PART_TYPE = "data-native-tool";

export type AgentNativeToolCallStatus =
  | "running"
  | "completed"
  | "failed"
  | "approval_required"
  | "queued";

export type AgentNativeToolPartData = {
  version: 1;
  kind: "tool";
  itemId: string;
  tool: string;
  status: AgentNativeToolCallStatus;
  argumentsSummary?: string;
  resultSummary?: string;
  todayPlanReceipt?: Extract<AgentTodayPlanWriteResult, { status: "ok" }>;
  /** Durable proposal identity when status is approval_required or queued. */
  proposalId?: string;
  approvalId?: string;
  taskId?: string;
  expiresAt?: string;
  occurredAt?: string;
};

export type AgentNativeToolPart = {
  type: typeof AGENT_NATIVE_TOOL_PART_TYPE;
  id?: string;
  data: AgentNativeToolPartData;
};

export function isAgentNativeToolPart(
  part: unknown,
): part is AgentNativeToolPart {
  const candidate = part as AgentNativeToolPart | undefined;
  const data = candidate?.data;
  return (
    !!candidate &&
    candidate.type === AGENT_NATIVE_TOOL_PART_TYPE &&
    !!data &&
    data.version === 1 &&
    data.kind === "tool" &&
    typeof data.itemId === "string" &&
    data.itemId.length > 0 &&
    typeof data.tool === "string" &&
    data.tool.length > 0 &&
    (data.status === "running" ||
      data.status === "completed" ||
      data.status === "failed" ||
      data.status === "approval_required" ||
      data.status === "queued")
  );
}
