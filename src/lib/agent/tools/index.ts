import { checkpointConversationTool, type ConversationRequest } from "../conversationRequest";
import { tool, type LanguageModel, type ToolSet, type UIMessage, type UIMessageStreamWriter } from "ai";
import { buildReadWebpageTool } from "./readWebpage";
import type { PageContext } from "@/models/agent.model";
import type { NestedGenerationGuard } from "@/lib/agent/nestedGeneration";
import { effectiveAgentToolNames, isLowRiskOptimisticWriteInput, visibleAgentToolNames } from "../toolPermissions";
import { optimisticUndoMetaOf } from "../optimisticUndo";
import {
  beforeWriteVerify,
  captureGroundingToolOutput,
  consumeBeforeWriteVerification,
  createWriteGroundingState,
  GROUNDED_WRITE_TOOLS,
  hasDerivedGroundedEvidence,
  isApprovedApprovalResume,
  peekBeforeWriteVerificationIncludingConsumed,
  rememberBeforeWriteVerification,
  withPriorFieldEvidence,
  writeGroundingValidationPayload,
} from "../beforeWriteVerify";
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
import { buildDeckWriteTool, buildGetDeckTool, buildListDecksTool } from "./decks";
import type { PermissionMode } from "../preferences";
import type { ManagedTurnContext } from "../managedTurnTypes";
import type { TurnExecutionPlan } from "../turnExecutionPlan";
import { AGENT_TOOL_DESCRIPTIONS } from "../prompt";
import {
  AgentLoadToolGroupSchema,
  mergeToolGroupIds,
  normalizeToolGroupIds,
  requestedToolGroups,
  TOOL_GROUP_TOOL_SUMMARIES,
  toolNamesForToolGroup,
  type ToolGroupId,
} from "../toolGroups";
import {
  contextWithActiveSkill,
  contextWithObservedCaptures,
  contextWithUnlockedToolGroups,
  observedEntityCapturesFromToolOutput,
  parseConversationContext,
  serializeConversationContext,
  type AgentConversationContextV1,
} from "../conversationContext";
import {
  AgentLoadSkillSchema,
  declarativeSkillById,
  type DeclarativeSkillSpec,
} from "../skills/registry";

function loadToolGroupPayload(input: {
  requestedGroups: readonly ToolGroupId[];
  unlockedToolGroups: readonly ToolGroupId[];
  addedGroups: readonly ToolGroupId[];
  visibleTools: readonly string[];
  notionTools?: readonly string[];
  feishuTools?: readonly string[];
  persisted: boolean;
}): Record<string, unknown> {
  const results = input.requestedGroups.map((group) => {
    const candidateTools = toolNamesForToolGroup(group, {
      notionTools: input.notionTools,
      feishuTools: input.feishuTools,
    });
    const notConnected =
      (group === "notion" || group === "feishu") && candidateTools.length === 0;
    const tools = candidateTools
      .filter((name) => input.visibleTools.includes(name))
      .map((name) => ({ name, summary: TOOL_GROUP_TOOL_SUMMARIES[name] ?? name }));
    return {
      group,
      status: notConnected
        ? "not_connected"
        : input.addedGroups.includes(group)
          ? "unlocked"
          : "already_unlocked",
      tools,
    };
  });
  const single = results.length === 1 ? results[0] : null;
  if (single) {
    if (single.status === "not_connected") {
      return { status: "not_connected", group: single.group };
    }
    return {
      status: single.status,
      group: single.group,
      tools: single.tools,
      unlockedGroups: [...input.unlockedToolGroups],
      addedGroups: [...input.addedGroups],
      persisted: input.persisted,
    };
  }
  return {
    status: results.every((result) => result.status === "not_connected")
      ? "not_connected"
      : input.addedGroups.length > 0
        ? "unlocked"
        : "already_unlocked",
    groups: results,
    unlockedGroups: [...input.unlockedToolGroups],
    addedGroups: [...input.addedGroups],
    persisted: input.persisted,
  };
}

function buildLoadToolGroupTool(ctx: {
  userId: string;
  request?: ConversationRequest;
  notionTools?: readonly string[];
  feishuTools?: readonly string[];
  unlockedToolGroups?: readonly ToolGroupId[];
  toolGroupUnlockState?: { unlockedToolGroups: ToolGroupId[] };
  agentRole?: string | null;
  voca?: boolean;
  freshNativeFull?: boolean;
  taskExtraTools?: readonly string[] | null;
  unified?: boolean;
  pastConversationsSearchEnabled?: boolean;
  longTermMemoryEnabled?: boolean;
}) {
  return tool({
    description: AGENT_TOOL_DESCRIPTIONS.load_tool_group,
    inputSchema: AgentLoadToolGroupSchema,
    execute: async (raw, { toolCallId }) => {
      const requested = requestedToolGroups(raw ?? {});
      if (requested.length === 0) {
        return { status: "invalid", error: "group or groups is required" };
      }
      const initialGroups = normalizeToolGroupIds(
        ctx.toolGroupUnlockState?.unlockedToolGroups ?? ctx.unlockedToolGroups,
      );
      const availability = { notionTools: ctx.notionTools ?? [], feishuTools: ctx.feishuTools ?? [] };
      const connectable = requested.filter((group) => {
        if (group !== "notion" && group !== "feishu") return true;
        return toolNamesForToolGroup(group, availability).length > 0;
      });

      const payloadFor = (
        unlockedToolGroups: readonly ToolGroupId[],
        addedGroups: readonly ToolGroupId[],
        persisted: boolean,
      ) => {
        const visibleTools = visibleAgentToolNames({
          agentRole: ctx.agentRole,
          voca: ctx.voca,
          freshNativeFull: ctx.freshNativeFull,
          notionTools: ctx.notionTools,
          feishuTools: ctx.feishuTools,
          taskExtraTools: ctx.taskExtraTools,
          unified: ctx.unified,
          pastConversationsSearchEnabled: ctx.pastConversationsSearchEnabled,
          longTermMemoryEnabled: ctx.longTermMemoryEnabled,
          unlockedToolGroups,
        });
        return loadToolGroupPayload({
          requestedGroups: requested,
          unlockedToolGroups,
          addedGroups,
          visibleTools,
          notionTools: ctx.notionTools,
          feishuTools: ctx.feishuTools,
          persisted,
        });
      };

      if (connectable.length === 0) {
        return payloadFor(initialGroups, [], true);
      }
      const optimistic = mergeToolGroupIds(initialGroups, connectable);
      if (!ctx.request) {
        if (ctx.toolGroupUnlockState) {
          ctx.toolGroupUnlockState.unlockedToolGroups = [...optimistic.unlockedToolGroups];
        }
        return payloadFor(optimistic.unlockedToolGroups, optimistic.addedGroups, false);
      }

      return checkpointConversationTool(
        ctx.request,
        { toolName: "load_tool_group", toolCallId, input: raw ?? {} },
        async (tx) => {
          const row = await tx.chatConversation.findFirst({
            where: { id: ctx.request!.conversationId, userId: ctx.userId },
            select: { context: true },
          });
          if (!row) throw new Error("CONVERSATION_NOT_FOUND");
          const persisted = parseConversationContext(row.context);
          const merged = contextWithUnlockedToolGroups(persisted, connectable);
          if (merged.addedGroups.length > 0) {
            const updated = await tx.chatConversation.updateMany({
              where: {
                id: ctx.request!.conversationId,
                userId: ctx.userId,
                context: row.context,
              },
              data: { context: serializeConversationContext(merged.context) },
            });
            if (updated.count !== 1) throw new Error("CONVERSATION_CONTEXT_CHANGED");
          }
          if (ctx.toolGroupUnlockState) {
            ctx.toolGroupUnlockState.unlockedToolGroups = [...merged.unlockedToolGroups];
          }
          return payloadFor(merged.unlockedToolGroups, merged.addedGroups, true);
        },
      );
    },
  });
}

function loadSkillPayload(input: {
  skill: DeclarativeSkillSpec;
  unlockedToolGroups: readonly ToolGroupId[];
  addedGroups: readonly ToolGroupId[];
  visibleTools: readonly string[];
  notionTools?: readonly string[];
  feishuTools?: readonly string[];
  persisted: boolean;
}): Record<string, unknown> {
  const groupPayload = loadToolGroupPayload({
    requestedGroups: input.skill.recommendedToolGroups,
    unlockedToolGroups: input.unlockedToolGroups,
    addedGroups: input.addedGroups,
    visibleTools: input.visibleTools,
    notionTools: input.notionTools,
    feishuTools: input.feishuTools,
    persisted: input.persisted,
  });
  return {
    status: "loaded",
    skillId: input.skill.id,
    mode: input.skill.mode,
    slashCommand: input.skill.slashCommand,
    instructions: input.skill.instructions,
    recommendedToolGroups: [...input.skill.recommendedToolGroups],
    unlockedGroups: [...input.unlockedToolGroups],
    addedGroups: [...input.addedGroups],
    tools: groupPayload.tools ?? groupPayload.groups ?? [],
    persisted: input.persisted,
  };
}

function buildLoadSkillTool(ctx: {
  userId: string;
  request?: ConversationRequest;
  notionTools?: readonly string[];
  feishuTools?: readonly string[];
  unlockedToolGroups?: readonly ToolGroupId[];
  toolGroupUnlockState?: { unlockedToolGroups: ToolGroupId[] };
  agentRole?: string | null;
  voca?: boolean;
  freshNativeFull?: boolean;
  taskExtraTools?: readonly string[] | null;
  unified?: boolean;
  pastConversationsSearchEnabled?: boolean;
  longTermMemoryEnabled?: boolean;
}) {
  return tool({
    description: AGENT_TOOL_DESCRIPTIONS.load_skill,
    inputSchema: AgentLoadSkillSchema,
    execute: async (raw, { toolCallId }) => {
      const parsed = AgentLoadSkillSchema.safeParse(raw ?? {});
      const skill = parsed.success ? declarativeSkillById(parsed.data.skillId) : null;
      if (!skill) {
        return { status: "invalid", error: "unknown inline skill" };
      }
      const initialGroups = normalizeToolGroupIds(
        ctx.toolGroupUnlockState?.unlockedToolGroups ?? ctx.unlockedToolGroups,
      );
      const payloadFor = (
        unlockedToolGroups: readonly ToolGroupId[],
        addedGroups: readonly ToolGroupId[],
        persisted: boolean,
      ) => {
        const visibleTools = visibleAgentToolNames({
          agentRole: ctx.agentRole,
          voca: ctx.voca,
          freshNativeFull: ctx.freshNativeFull,
          notionTools: ctx.notionTools,
          feishuTools: ctx.feishuTools,
          taskExtraTools: ctx.taskExtraTools,
          unified: ctx.unified,
          pastConversationsSearchEnabled: ctx.pastConversationsSearchEnabled,
          longTermMemoryEnabled: ctx.longTermMemoryEnabled,
          unlockedToolGroups,
        });
        return loadSkillPayload({
          skill,
          unlockedToolGroups,
          addedGroups,
          visibleTools,
          notionTools: ctx.notionTools,
          feishuTools: ctx.feishuTools,
          persisted,
        });
      };

      const optimistic = mergeToolGroupIds(initialGroups, skill.recommendedToolGroups);
      if (!ctx.request) {
        if (ctx.toolGroupUnlockState) {
          ctx.toolGroupUnlockState.unlockedToolGroups = [...optimistic.unlockedToolGroups];
        }
        return payloadFor(optimistic.unlockedToolGroups, optimistic.addedGroups, false);
      }

      return checkpointConversationTool(
        ctx.request,
        { toolName: "load_skill", toolCallId, input: raw ?? {} },
        async (tx) => {
          const row = await tx.chatConversation.findFirst({
            where: { id: ctx.request!.conversationId, userId: ctx.userId },
            select: { context: true },
          });
          if (!row) throw new Error("CONVERSATION_NOT_FOUND");
          const persisted = parseConversationContext(row.context);
          const merged = contextWithUnlockedToolGroups(persisted, skill.recommendedToolGroups);
          const nextContext = contextWithActiveSkill(merged.context, skill.id);
          if (merged.addedGroups.length > 0 || persisted.activeSkillId !== skill.id) {
            const updated = await tx.chatConversation.updateMany({
              where: {
                id: ctx.request!.conversationId,
                userId: ctx.userId,
                context: row.context,
              },
              data: { context: serializeConversationContext(nextContext) },
            });
            if (updated.count !== 1) throw new Error("CONVERSATION_CONTEXT_CHANGED");
          }
          if (ctx.toolGroupUnlockState) {
            ctx.toolGroupUnlockState.unlockedToolGroups = [...merged.unlockedToolGroups];
          }
          return payloadFor(merged.unlockedToolGroups, merged.addedGroups, true);
        },
      );
    },
  });
}

// The three nested tools deliberately break the "a tool touches neither the
// route nor provider resolution" rule in CLAUDE.md: they run their own
// generation, so they need the resolved model and the stream writer. Recorded
// in docs/architecture/agent-chat.md rather than contorted around.
export function buildAgentTools(ctx: {
  permissionMode?: PermissionMode;
  userId: string;
  request?: ConversationRequest;
  pastedText?: string;
  fileTexts?: readonly { name: string; text: string }[];
  pageContext?: PageContext;
  /**
   * This request's conversation messages. read_webpage derives the URLs the
   * user supplied from user-role parts only (text, paste, file parts).
   */
  messages?: UIMessage[];
  /** Mutable turn-scoped copy of the persisted conversation context; read
   * receipts advance AWG-S3 watermarks in memory before finish persists them. */
  conversationContext?: AgentConversationContextV1;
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
  /** VOCA-S3 global assistant surface. Kept distinct from legacy NULL rows. */
  voca?: boolean;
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
  /** VOCA-S1 initial persisted groups for legacy callers without a precompiled plan. */
  unlockedToolGroups?: readonly ToolGroupId[];
  /** Mutable per-turn state written by load_tool_group so prepareStep can expose later steps. */
  toolGroupUnlockState?: { unlockedToolGroups: ToolGroupId[] };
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
  const groundingState = createWriteGroundingState();
  const observedEntityState = () => ctx.conversationContext?.observedEntityState;
  const tools: ToolSet = {
    add_job: buildAddJobTool(ctx.userId, ctx.pastedText, {
      canonical: canonicalJobs,
      request: ctx.request,
      messages: ctx.messages,
    }),
    update_job: buildUpdateJobTool(ctx.userId, ctx.pageContext?.jobId, {
      canonical: canonicalJobs,
      request: ctx.request,
      observedEntityState,
    }),
    update_application_status: buildUpdateApplicationStatusTool(
      ctx.userId,
      ctx.pageContext?.jobId,
      { canonical: canonicalJobs, request: ctx.request, observedEntityState },
    ),
    list_jobs: buildListJobsTool(ctx.userId),
    load_tool_group: buildLoadToolGroupTool(ctx),
    load_skill: buildLoadSkillTool(ctx),
    // Question-bank reads are shared across all three roles; writes are
    // registered here but pruned to Pilot by effectiveAgentToolNames.
    list_questions: buildListQuestionsTool(ctx.userId),
    query_workspace_sql: buildQueryWorkspaceSqlTool(ctx.userId),
    questions_write: buildQuestionsWriteTool(ctx.userId, {
      request: ctx.request,
      messages: ctx.messages,
    }),
    get_job: buildGetJobTool(ctx.userId, ctx.pageContext?.jobId),
    // P0-3 interview records: read is role-scoped by the allowlist; the write
    // keeps its approval gate in every mode (it is deliberately absent from
    // the rules/full needsApproval lift below).
    list_interviews: buildListInterviewsTool(ctx.userId, ctx.pageContext?.jobId),
    interview_write: buildInterviewWriteTool(ctx.userId, ctx.pageContext?.jobId, {
      request: ctx.request,
      observedEntityState,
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
    // DECK-STUDIO-S3: reads are plain executors; the write keeps its approval
    // gate in every permission mode and is pruned to pilot/voca by the
    // effectiveAgentToolNames ceiling like questions_write.
    list_decks: buildListDecksTool(ctx.userId),
    get_deck: buildGetDeckTool(ctx.userId),
    deck_write: buildDeckWriteTool(ctx.userId, {
      request: ctx.request,
      messages: ctx.messages,
      observedEntityState,
    }),
    ...buildP1P2AgentTools({
      userId: ctx.userId,
      pageJobId: ctx.pageContext?.jobId,
      request: ctx.request,
      observedEntityState,
    }),
  };

  // Same-turn grounding state: a read followed by a write in one model loop is
  // not yet present in the persisted UIMessage history, so capture the small
  // readback surfaces needed by beforeWriteVerify as those reads execute.
  for (const name of ["get_job", "list_jobs", "list_interviews", "list_tasks", "get_application_profile", "read_webpage", "list_decks", "get_deck"]) {
    const definition = tools[name] as unknown as
      | { execute?: (input: unknown, options: unknown) => Promise<unknown> | unknown }
      | undefined;
    const originalExecute = definition?.execute;
    if (!definition || !originalExecute) continue;
    definition.execute = (async (input: unknown, options: unknown) => {
      const output = await originalExecute(input, options);
      captureGroundingToolOutput(groundingState, name, output);
      if (ctx.conversationContext) {
        const captures = observedEntityCapturesFromToolOutput(name, input, output);
        if (captures.length > 0) {
          const next = contextWithObservedCaptures(ctx.conversationContext, captures, "OBSERVED");
          ctx.conversationContext.observedEntityState = next.observedEntityState;
        }
      }
      return output;
    }) as never;
  }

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

  // Registration keeps the pre-VOCA role/connection ceiling for every caller:
  // the legacy app-orchestrated route has no unlock mechanism, so narrowing
  // here would silently strip deferred tools it can never re-expose. VOCA-S1
  // visibility is instead enforced where the unlock loop actually lives — the
  // API native streaming loop narrows each step through activeTools, and the
  // Codex bridge narrows through its ticket allowlist. Schemas registered but
  // not yet visible cost no prompt tokens because activeTools filters what is
  // advertised to the model.
  const registeredSurface = new Set(
    ctx.executionPlan?.unlockableToolNames ?? effectiveAgentToolNames(ctx),
  );
  for (const name of Object.keys(tools)) {
    if (!registeredSurface.has(name)) delete tools[name];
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

  const toolCallIdOf = (options: unknown): string =>
    options && typeof options === "object" && typeof (options as { toolCallId?: unknown }).toolCallId === "string"
      ? (options as { toolCallId: string }).toolCallId
      : "";
  // AWG-S2 outermost write gate. Verification runs before any approval preview
  // is minted; invalid evidence therefore becomes a same-turn validation
  // receipt instead of a waste approval card. Successful verification is kept
  // by toolCallId so the post-approval execute reuses the same stripped input.
  for (const name of GROUNDED_WRITE_TOOLS) {
    type MutableWriteTool = {
      execute?: (input: unknown, options: unknown) => Promise<unknown> | unknown;
      needsApproval?: boolean | ((input: unknown, options: unknown) => boolean | Promise<boolean>);
    };
    const definition = tools[name] as unknown as MutableWriteTool | undefined;
    const originalExecute = definition?.execute;
    if (!definition || !originalExecute) continue;
    const originalNeedsApproval = definition.needsApproval;
    const verify = (input: unknown) =>
      beforeWriteVerify({
        toolName: name,
        input,
        userId: ctx.userId,
        messages: ctx.messages,
        pastedText: ctx.pastedText,
        fileTexts: ctx.fileTexts,
        pageJobId: ctx.pageContext?.jobId,
        runtimeState: groundingState,
      });
    definition.needsApproval = (async (input: unknown, options: unknown) => {
      const toolCallId = toolCallIdOf(options);
      // AI SDK re-runs needsApproval for every *approved* approval before it
      // executes. The persisted/displayed input is the stripped business JSON
      // (fieldEvidence removed), so reattach the evidence accepted for this
      // same toolCallId exactly like execute does.
      const prior = toolCallId ? peekBeforeWriteVerificationIncludingConsumed(toolCallId) : undefined;
      const verification = await verify(withPriorFieldEvidence(input, prior));
      const approvedResume = toolCallId ? isApprovedApprovalResume(options, toolCallId) : false;
      if (toolCallId && (!approvedResume || verification.ok)) {
        rememberBeforeWriteVerification(toolCallId, input, verification);
      }
      if (!verification.ok) return approvedResume;
      const needsApproval =
        typeof originalNeedsApproval === "function"
          ? await originalNeedsApproval(verification.input, options)
          : originalNeedsApproval === true;
      // The user already approved a card that was only minted after a
      // successful verification. Returning false here would make the SDK
      // settle the call as a denial (output-denied + approved:true) and
      // silently skip the write. The original gate still ran above so its
      // preview/CAS cache is refreshed against the current watermark; execute
      // consumes that result and returns no-change, conflict, or validation
      // receipts instead of writing when the write is no longer legal.
      if (approvedResume) return true;
      return ctx.permissionMode === "rules" && hasDerivedGroundedEvidence(verification) ? true : needsApproval;
    }) as never;
    definition.execute = (async (input: unknown, options: unknown) => {
      const toolCallId = toolCallIdOf(options);
      const cached = toolCallId ? consumeBeforeWriteVerification(toolCallId, input) : undefined;
      // Approval editing intentionally hides fieldEvidence from the business
      // JSON. When the committed input differs only because that aid is absent,
      // reattach the evidence accepted for this same toolCallId and verify the
      // edited values again rather than trusting the original result blindly.
      const prior = !cached && toolCallId ? peekBeforeWriteVerificationIncludingConsumed(toolCallId) : undefined;
      const verification = cached ?? (await verify(withPriorFieldEvidence(input, prior)));
      if (!verification.ok) return writeGroundingValidationPayload(name, input, verification.validationError);
      const retryId = verification.addJobRetryId;
      const retries = groundingState.addJobRetries;
      if (!retryId || !retries) return originalExecute(verification.input, options);
      if (!retries.reserve(retryId)) {
        return writeGroundingValidationPayload(name, input, "This correction is already being submitted. Do not add it again.");
      }
      const result = await originalExecute(verification.input, options);
      if (result && typeof result === "object" && "validationError" in result && result.validationError) {
        retries.release(retryId);
      }
      return result;
    }) as never;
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
