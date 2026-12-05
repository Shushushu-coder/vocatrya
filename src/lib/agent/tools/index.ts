import type { ConversationRequest } from "../conversationRequest";
import type { LanguageModel, ToolSet, UIMessage, UIMessageStreamWriter } from "ai";
import { buildReadWebpageTool } from "./readWebpage";
import type { PageContext } from "@/models/agent.model";
import type { NestedGenerationGuard } from "@/lib/agent/nestedGeneration";
import { effectiveAgentToolNames, isLowRiskOptimisticWriteInput } from "../toolPermissions";
import { optimisticUndoMetaOf } from "../optimisticUndo";
import { buildAddJobTool } from "./addJob";
import { buildUpdateJobTool } from "./updateJob";
import { buildUpdateApplicationStatusTool } from "./updateApplicationStatus";
import { buildListJobsTool } from "./listJobs";
import { buildListQuestionsTool } from "./listQuestions";
import { buildQueryWorkspaceSqlTool } from "./queryWorkspaceSql";
import { buildQuestionsWriteTool } from "./questionsWrite";
import { buildGetJobTool } from "./getJob";
import { buildGetResumeTool } from "./getResume";
import { buildReviewResumeTool } from "./reviewResume";
import { buildMatchJobTool } from "./matchJob";
import { buildCanonicalMatchJobTool } from "./canonicalMatchJob";
import { buildGenerateCoverLetterTool } from "./generateCoverLetter";
import { buildSuggestRoleTool } from "./suggestRole";
import { buildNotionAgentTools } from "./notion";
import { buildFeishuAgentTools } from "./feishu";
import { buildTodayPlanReadTool, buildTodayPlanTool } from "./todayPlan";
import { buildSearchPastConversationsTool } from "./searchPastConversations";
import { buildListInterviewsTool } from "./listInterviews";
import { buildInterviewWriteTool } from "./interviewWrite";
import { buildP1P2AgentTools } from "./p1p2Tools";
import { buildUserMemoryTool } from "./userMemory";
import type { PermissionMode } from "../preferences";
import type { ManagedTurnContext } from "../managedTurnTypes";
import type { TurnExecutionPlan } from "../turnExecutionPlan";

// The three nested tools deliberately break the "a tool touches neither the
// route nor provider resolution" rule in CLAUDE.md: they run their own
// generation, so they need the resolved model and the stream writer. Recorded
// in docs/architecture/agent-chat.md rather than contorted around.
export function buildAgentTools(ctx: {
  permissionMode?: PermissionMode;
  userId: string;
  request?: ConversationRequest;
  pastedText?: string;
  pageContext?: PageContext;
  /**
   * This request's conversation messages. read_webpage derives the URLs the
   * user supplied from user-role parts only (text, paste, file parts).
   */
  messages?: UIMessage[];
  model: LanguageModel;
  provider: string;
  modelName: string;
  writer: UIMessageStreamWriter;
  /**
   * Trusted fresh + full A+B: match_job registers its canonical variant
   * (session-bound job, durable execution, always approval-gated) and
   * generate_cover_letter has no canonical implementation and stays
   * unregistered. add_job stays and writes a canonical job opportunity.
   */
  freshNativeFull?: boolean;
  /**
   * AB_ENABLED + full. Includes migrated full, which is not fresh-native but
   * already reads and writes canonical jobs.
   */
  canonicalJobs?: boolean;
  /**
   * Multi-agent role from the persisted conversation row (server-side
   * authority). A named role intersects the registry with its allowlist —
   * allowlists only ever shrink what the runtime already offers. NULL
   * (pre-multi-agent rows) keeps the full general-assistant registry.
   */
  agentRole?: string | null;
  /**
   * EXT-NOTION: the agent-tool names the connected Notion session can serve
   * (remote tools/list ∩ app allowlist, resolved by the route before build).
   * Absent or empty registers nothing — the extension is strictly opt-in.
   */
  notionTools?: readonly string[];
  /**
   * EXT-FEISHU: the agent-tool names the connected Feishu app can serve
   * (probed capabilities ∩ app allowlist, resolved by the route before
   * build). Absent or empty registers nothing — strictly opt-in.
   */
  feishuTools?: readonly string[];
  /**
   * Task-session extension (resolveTaskSessionTools): extra tools for a Pilot
   * conversation bound to an ACTIVE task. Absent/null leaves the role
   * allowlist untouched.
   */
  taskExtraTools?: readonly string[] | null;
  /** Unified multi-agent chat omits suggest_role from active tools (D08). */
  unified?: boolean;
  /** Compound Step 2 guard (D06): coerce AI-derived today_plan add into adopt-plan draft card. */
  forceTodayPlanSuggestOnly?: boolean;
  /** M3 settings switch — explicit false keeps search_past_conversations out (3C). */
  pastConversationsSearchEnabled?: boolean;
  /** M2/§4.5 settings switch — explicit false keeps user_memory out. */
  longTermMemoryEnabled?: boolean;
  /** D10 precompiled turn plan. When present it is the single authority for
   * canonical mode and the effective tool surface; individual boolean inputs
   * remain for legacy callers that have not yet been migrated. */
  executionPlan?: Readonly<TurnExecutionPlan>;
  /**
   * Native streaming-loop heavy task bridge. Present only on the API native
   * loop; the legacy app-orchestrated comparison path keeps its synchronous
   * nested-tool behavior.
   */
  backgroundTasks?: {
    connectionId: string;
    provider: string;
    modelName: string;
    managed?: ManagedTurnContext;
  };
}): ToolSet {
  // One per request, so no two nested tools run at once but two users never
  // block each other.
  const nestedGuard: NestedGenerationGuard = { running: false };

  const canonicalJobs = ctx.executionPlan?.canonicalJobs ?? (ctx.canonicalJobs === true || ctx.freshNativeFull === true);
  const tools: ToolSet = {
    add_job: buildAddJobTool(ctx.userId, ctx.pastedText, {
      canonical: canonicalJobs,
      request: ctx.request,
      messages: ctx.messages,
    }),
    update_job: buildUpdateJobTool(ctx.userId, ctx.pageContext?.jobId, {
      canonical: canonicalJobs,
      request: ctx.request,
    }),
    update_application_status: buildUpdateApplicationStatusTool(
      ctx.userId,
      ctx.pageContext?.jobId,
      { canonical: canonicalJobs, request: ctx.request },
    ),
    list_jobs: buildListJobsTool(ctx.userId),
    // Question-bank reads are shared across all three roles; writes are
    // registered here but pruned to Pilot by effectiveAgentToolNames.
    list_questions: buildListQuestionsTool(ctx.userId),
    query_workspace_sql: buildQueryWorkspaceSqlTool(ctx.userId),
    questions_write: buildQuestionsWriteTool(ctx.userId, {
      request: ctx.request,
    }),
    get_job: buildGetJobTool(ctx.userId, ctx.pageContext?.jobId),
    // P0-3 interview records: read is role-scoped by the allowlist; the write
    // keeps its approval gate in every mode (it is deliberately absent from
    // the rules/full needsApproval lift below).
    list_interviews: buildListInterviewsTool(ctx.userId, ctx.pageContext?.jobId),
    interview_write: buildInterviewWriteTool(ctx.userId, ctx.pageContext?.jobId, {
      request: ctx.request,
    }),
    read_webpage: buildReadWebpageTool(ctx.messages ?? []),
    get_resume: buildGetResumeTool(ctx.userId, ctx.pageContext?.resumeId),
    review_resume: buildReviewResumeTool({
      userId: ctx.userId,
      pageResumeId: ctx.pageContext?.resumeId,
      model: ctx.model,
      provider: ctx.provider,
      modelName: ctx.modelName,
      writer: ctx.writer,
      guard: nestedGuard,
      request: ctx.request,
      backgroundTasks: ctx.backgroundTasks,
    }),
    match_job: buildMatchJobTool({
      userId: ctx.userId,
      pageJobId: ctx.pageContext?.jobId,
      model: ctx.model,
      provider: ctx.provider,
      modelName: ctx.modelName,
      writer: ctx.writer,
      guard: nestedGuard,
      request: ctx.request,
    }),
    generate_cover_letter: buildGenerateCoverLetterTool({
      userId: ctx.userId,
      pageJobId: ctx.pageContext?.jobId,
      model: ctx.model,
      provider: ctx.provider,
      modelName: ctx.modelName,
      writer: ctx.writer,
      guard: nestedGuard,
      request: ctx.request,
    }),
    // Registered unconditionally and pruned by the allowlist filter like
    // every other tool: named roles keep it (their allowlists name it),
    // the NULL general assistant drops it — it has no siblings to hand to.
    suggest_role: buildSuggestRoleTool(),
    // TODAY-PLAN: the checklist is per-conversation — both tools resolve it
    // from the admitted request, never from model input. The read stays on
    // every role's surface; every named role can manage its own checklist.
    today_plan_read: buildTodayPlanReadTool(ctx.userId, ctx.request),
    today_plan: buildTodayPlanTool(ctx.userId, ctx.request, {
      forceSuggestOnly: ctx.forceTodayPlanSuggestOnly,
    }),
    // M3 (3C): read-only cross-session search — always registered, pruned by
    // the role allowlist and the settings switch like every other tool.
    search_past_conversations: buildSearchPastConversationsTool({
      userId: ctx.userId,
      conversationId: ctx.request?.conversationId,
    }),
    user_memory: buildUserMemoryTool({
      userId: ctx.userId,
      permissionMode: ctx.permissionMode,
      request: ctx.request,
    }),
    ...buildP1P2AgentTools({
      userId: ctx.userId,
      pageJobId: ctx.pageContext?.jobId,
      request: ctx.request,
    }),
  };

  if (ctx.freshNativeFull) {
    tools.match_job = buildCanonicalMatchJobTool({
      userId: ctx.userId,
      pageJobId: ctx.pageContext?.jobId,
      request: ctx.request,
      guard: nestedGuard,
      backgroundTasks: ctx.backgroundTasks,
    });
    delete tools.generate_cover_letter;
  }
  // EXT-NOTION: register only what the pre-resolved effective set allows —
  // execution-time gates in the tools re-check the live connection row, so a
  // disconnect between registration and execution cannot run a remote call.
  if (ctx.notionTools && ctx.notionTools.length > 0) {
    const notionToolset = buildNotionAgentTools({
      userId: ctx.userId,
      request: ctx.request,
    });
    for (const name of ctx.notionTools) {
      const notionTool = notionToolset[name];
      if (notionTool) tools[name] = notionTool;
    }
  }
  // EXT-FEISHU: same gate — only the pre-resolved effective set registers,
  // and execution re-checks the live connection row per call.
  if (ctx.feishuTools && ctx.feishuTools.length > 0) {
    const feishuToolset = buildFeishuAgentTools({
      userId: ctx.userId,
      request: ctx.request,
    });
    for (const name of ctx.feishuTools) {
      const feishuTool = feishuToolset[name];
      if (feishuTool) tools[name] = feishuTool;
    }
  }

  // Effective set = role allowlist ∩ registered runtime tools (built after
  // the canonical rebind above so Insight's match_job is the approval-gated
  // variant wherever the runtime gates it).
  const allowed = new Set(ctx.executionPlan?.allowedToolNames ?? effectiveAgentToolNames(ctx));
  for (const name of Object.keys(tools)) {
    if (!allowed.has(name)) delete tools[name];
  }
  // Only known reversible local operations are automatically approved.
  // Detached external writes retain their proposal gate even in Full access;
  // the server settles their approval from the persisted choice atomically.
  // Canonical match_job keeps its gate in every mode (contract D3): its
  // durable execution binds to the admitted approval turn, so lifting
  // needsApproval only strands the call in a turn conflict.
  if (ctx.permissionMode === "rules" || ctx.permissionMode === "full") {
    for (const name of ["add_job", "match_job"]) {
      if (name === "match_job" && ctx.freshNativeFull) continue;
      if (tools[name]) tools[name].needsApproval = false;
    }
  }
  // MHNL-S3: in rules mode only the precise low-risk local whitelist writes
  // optimistically. Every other input keeps the tool's original approval gate;
  // high-risk/external writes therefore remain blocking in every mode.
  if (ctx.permissionMode === "rules") {
    for (const name of ["questions_write", "job_note_write", "task_write", "reminder_write", "today_plan"]) {
      const definition = tools[name];
      if (!definition) continue;
      const original = definition.needsApproval;
      definition.needsApproval = (async (input: unknown, options: never) => {
        const forcedSuggest =
          name === "today_plan" &&
          ctx.forceTodayPlanSuggestOnly === true &&
          Boolean(input && typeof input === "object" && (input as { action?: unknown }).action === "add");
        if (!forcedSuggest && isLowRiskOptimisticWriteInput(name, input, "rules")) return false;
        if (typeof original === "function") return original(input as never, options);
        return original === true;
      }) as never;
    }
    for (const name of ["add_job", "questions_write", "job_note_write", "task_write", "reminder_write", "user_memory"]) {
      const definition = tools[name];
      const originalExecute = definition?.execute;
      if (!definition || !originalExecute) continue;
      definition.execute = (async (input: unknown, options: never) => {
        const output = await originalExecute(input as never, options);
        if (!isLowRiskOptimisticWriteInput(name, input, "rules")) return output;
        const undo = optimisticUndoMetaOf(name, input, output);
        return undo && output && typeof output === "object" && !Array.isArray(output)
          ? { ...(output as Record<string, unknown>), undo }
          : output;
      }) as never;
    }
  }
  return tools;
}

export {
  buildAddJobTool,
  buildUpdateJobTool,
  buildUpdateApplicationStatusTool,
  buildListJobsTool,
  buildListQuestionsTool,
  buildQueryWorkspaceSqlTool,
  buildQuestionsWriteTool,
  buildGetJobTool,
  buildGetResumeTool,
  buildReviewResumeTool,
  buildMatchJobTool,
  buildGenerateCoverLetterTool,
};
