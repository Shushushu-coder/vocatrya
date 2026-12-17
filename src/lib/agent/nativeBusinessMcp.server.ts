/**
 * Native business MCP bridge (server side) — Slice 1 (reads) + Slice 2 (writes
 * with non-blocking durable approval proposals).
 *
 * A native Codex turn calls business tools through a loopback MCP endpoint.
 * Each turn mints one short-lived bearer ticket bound to:
 *   {userId, conversationId, requestId, allowedTools, permissionMode, agentRole, turnKey, ...}
 *
 * Security & approval invariants:
 * - Tool eligibility and approval gates NEVER hardcode static role rules; they
 *   dynamically reuse `effectiveAgentToolNames(...)` and `agentToolApproval(...)`
 *   from `toolPermissions.ts`.
 * - Every tools/call re-validates ticket, allowlist, conversation ownership +
 *   active request lease, and live integration capabilities.
 * - Operations requiring user approval NEVER block inside MCP `tools/call`:
 *   they synchronously persist a frozen `AgentOperationProposal` row and
 *   immediately return an honest `approval_required` receipt (never `saved:true`).
 * - Detached external writes stay approval-gated in every permission mode;
 *   no remote call is made before the user's admitted approval turn.
 *
 * Same globalThis-singleton technique as connection-tickets.ts: the Next
 * standalone server compiles route entries into separate webpack bundles, so
 * module-local state would not be shared between the chat route that mints
 * and this endpoint that resolves.
 */
import "server-only";
import { randomBytes, randomUUID } from "node:crypto";
import { asSchema, type LanguageModel, type UIMessage } from "ai";
import type { PrismaClient } from "@prisma/client";
import { z, type ZodTypeAny } from "zod";
import prisma from "@/lib/db";
import {
  AddJobToolSchema,
  AgentAutomationWriteSchema,
  AgentCanonicalMatchJobSchema,
  AgentDeckWriteSchema,
  AgentGetApplicationProfileSchema,
  AgentGetDeckSchema,
  AgentGetJobSchema,
  AgentGetJobSearchMetricsSchema,
  AgentGetResumeSchema,
  AgentInterviewWriteSchema,
  AgentJobNoteWriteSchema,
  AgentListAutomationsSchema,
  AgentListContactsSchema,
  AgentListDecksSchema,
  AgentListInterviewsSchema,
  AgentListJobNotesSchema,
  AgentListJobsSchema,
  AgentListQuestionsSchema,
  AgentQueryWorkspaceSqlSchema,
  AgentListRemindersSchema,
  AgentListResumeVariantsSchema,
  AgentListTasksSchema,
  AgentMatchJobSchema,
  AgentQuestionsWriteSchema,
  AgentNotionUpdateContentSchema,
  AgentReadWebpageSchema,
  AgentReminderWriteSchema,
  AgentResumeVariantWriteSchema,
  AgentReviewResumeSchema,
  AgentSaveContactSchema,
  AgentSearchPastConversationsSchema,
  AgentTaskWriteSchema,
  AgentTodayPlanReadSchema,
  AgentTodayPlanSchema,
  AgentUpdateApplicationProfileSchema,
  AgentUpdateApplicationStatusSchema,
  AgentUpdateJobSchema,
} from "@/models/agent.schema";
import { AGENT_TOOL_DESCRIPTIONS } from "@/lib/agent/prompt";
import { buildGetJobTool } from "@/lib/agent/tools/getJob";
import { buildGetResumeTool } from "@/lib/agent/tools/getResume";
import { buildListJobsTool } from "@/lib/agent/tools/listJobs";
import { buildListInterviewsTool } from "@/lib/agent/tools/listInterviews";
import { buildListQuestionsTool } from "@/lib/agent/tools/listQuestions";
import { buildQueryWorkspaceSqlTool } from "@/lib/agent/tools/queryWorkspaceSql";
import { buildSearchPastConversationsTool } from "@/lib/agent/tools/searchPastConversations";
import { buildTodayPlanReadTool } from "@/lib/agent/tools/todayPlan";
import { buildReadWebpageTool } from "@/lib/agent/tools/readWebpage";
import { decodeHistory } from "@/lib/agent/historyCodec";
import { materializeAddJobSpanInput } from "@/lib/agent/jobDescriptionSpan";
import { buildNotionAgentTools } from "@/lib/agent/tools/notion";
import { buildFeishuAgentTools } from "@/lib/agent/tools/feishu";
import {
  NOTION_ALL_TOOL_NAMES,
  NOTION_READ_TOOL_NAMES,
  NOTION_TOOL,
  NOTION_WRITE_TOOL_NAMES,
} from "@/lib/extensions/notion/constants";
import {
  FEISHU_ALL_TOOL_NAMES,
  FEISHU_READ_TOOL_NAMES,
  FEISHU_WRITE_TOOL_NAMES,
} from "@/lib/extensions/feishu/constants";
import { agentToolApproval, effectiveAgentToolNames, visibleAgentToolNames, type AgentToolSurfaceInput } from "@/lib/agent/toolPermissions";
import { normalizeAgentRole } from "@/lib/agent/agentRoles";
import { isPermissionMode, type PermissionMode } from "@/lib/agent/preferences";
import {
  DETACHED_WRITE_SPECS,
  detachedConnectionMaterial,
  detachedWriteInputHash,
  isDetachedToolAllowed,
  isDetachedWriteTool,
} from "@/lib/agent/detachedWrite";
import {
  createNativeOperationProposal,
} from "@/lib/agent/operationProposal";
import { executeInterviewWrite } from "@/lib/agent/interviewWrite.server";
import { getUserTimeZone } from "@/lib/userSettings/timeZone.server";
import {
  executeAddJobWrite,
  executeLegacyMatchJobWrite,
  executeReviewResumeWrite,
  executeTodayPlanWrite,
  executeUpdateApplicationStatusWrite,
  executeUpdateJobWrite,
  localProposalInputHash,
  localProposalSummaryOf,
  validateLocalProposalInput,
} from "@/lib/agent/localProposalWrite";
import type { ConversationRequest } from "./conversationRequest";
import type { TodayPlanWriteResult } from "@/lib/todayPlan/types";
import {
  getApplicationProfileForAgent,
  getJobSearchMetricsForAgent,
  listAutomationsForAgent,
  listContactsForAgent,
  listJobNotesForAgent,
  listRemindersForAgent,
  listResumeVariantsForAgent,
  listTasksForAgent,
} from "@/lib/agent/businessP1P2";
import { log } from "@/lib/telemetry";
import { agentTurnCorrelationFields } from "@/lib/agent/errors";
import {
  previewDeckWrite,
  previewInterviewWrite,
  previewQuestionsWrite,
  previewTaskWrite,
  previewUpdateApplicationProfileWrite,
  previewUpdateApplicationStatusWrite,
  previewUpdateJobWrite,
} from "@/lib/agent/writeDiffPreview.server";
import {
  getDeckForAgent,
  listDecksForAgent,
} from "@/lib/agent/deckWrite";
import type { AgentWriteDiffPreview } from "@/lib/agent/writeDiffs";
import {
  beforeWriteVerify,
  captureGroundingToolOutput,
  createWriteGroundingState,
  writeCasConflictPayload,
  GROUNDED_WRITE_TOOLS,
  hasDerivedGroundedEvidence,
  type BeforeWriteVerifyResult,
  type WriteGroundingRuntimeState,
} from "@/lib/agent/beforeWriteVerify";
import {
  contextWithActiveSkill,
  contextWithObservedCaptures,
  contextWithUnlockedToolGroups,
  observedEntityCapturesFromToolOutput,
  parseConversationContext,
  serializeConversationContext,
  type AgentConversationContextV1,
} from "@/lib/agent/conversationContext";
import {
  AgentLoadToolGroupSchema,
  mergeToolGroupIds,
  normalizeToolGroupIds,
  requestedToolGroups,
  TOOL_GROUP_TOOL_SUMMARIES,
  toolGroupForToolName,
  toolNamesForToolGroup,
  type ToolGroupId,
} from "@/lib/agent/toolGroups";
import { resolveNotionAgentToolNames } from "@/lib/extensions/notion/service";
import { resolveFeishuAgentToolNames } from "@/lib/extensions/feishu/service";
import {
  AgentLoadSkillSchema,
  declarativeSkillById,
  type DeclarativeSkillSpec,
} from "@/lib/agent/skills/registry";

export const NATIVE_BUSINESS_MCP_SERVER_KEY = "vocatrya_business";
export const NATIVE_BUSINESS_MCP_TOKEN_ENV = "VOCATRYA_NATIVE_BUSINESS_MCP_TOKEN";
/** Slightly longer than the native turn timeout so the token outlives the turn but nothing else. */
export const NATIVE_BUSINESS_TICKET_TTL_MS = 140 * 1000;
/** Bounded result text returned to the runtime — large bodies stay in the app. */
const RESULT_MAX_CHARS = 8000;

/** Core business read tools (Slice 1 + M3 search_past_conversations + Step-4 1B read_webpage). */
export const NATIVE_BUSINESS_CORE_TOOLS = [
  "list_jobs",
  "load_skill",
  "load_tool_group",
  "list_questions",
  "query_workspace_sql",
  "get_job",
  "list_interviews",
  "get_resume",
  "today_plan_read",
  "search_past_conversations",
  "list_tasks",
  "list_job_notes",
  "list_reminders",
  "list_contacts",
  "get_application_profile",
  "list_resume_variants",
  "get_job_search_metrics",
  "list_automations",
  // DECK-STUDIO-S3: archive-isolated presentation-deck reads.
  "list_decks",
  "get_deck",
  // Explicit-URL-only read: the tool itself re-checks that the URL came
  // from this conversation's own user messages (no link following, nonce
  // framing) — the bridge only re-adds the role/lease/allowlist gates.
  "read_webpage",
] as const;

/** Core business write tools (Slice 2). */
export const NATIVE_BUSINESS_CORE_WRITE_TOOLS = [
  "add_job",
  "questions_write",
  "update_job",
  "update_application_status",
  "today_plan",
  "review_resume",
  "match_job",
  "interview_write",
  "task_write",
  "job_note_write",
  "reminder_write",
  "save_contact",
  "update_application_profile",
  "resume_variant_write",
  "automation_write",
  // DECK-STUDIO-S3: durable approval-gated deck write — the MCP call itself
  // performs zero writes exactly like questions_write.
  "deck_write",
] as const;

const NATIVE_BUSINESS_READ_TOOLS = new Set<string>([
  ...NATIVE_BUSINESS_CORE_TOOLS,
  ...NOTION_READ_TOOL_NAMES,
  ...FEISHU_READ_TOOL_NAMES,
]);

const NATIVE_BUSINESS_WRITE_TOOLS = new Set<string>([
  ...NATIVE_BUSINESS_CORE_WRITE_TOOLS,
  ...NOTION_WRITE_TOOL_NAMES,
  ...FEISHU_WRITE_TOOL_NAMES,
]);

const NATIVE_BUSINESS_TOOLS = new Set<string>([
  ...NATIVE_BUSINESS_READ_TOOLS,
  ...NATIVE_BUSINESS_WRITE_TOOLS,
]);

const P1P2_AGGREGATE_WRITE_TOOLS = new Set([
  "task_write",
  "job_note_write",
  "reminder_write",
  "save_contact",
  "update_application_profile",
  "resume_variant_write",
  "automation_write",
]);

/** Caps the allowlist a ticket may carry — must match the desktop-side bound.
 * DECK-STUDIO-S3 raised 48 → 50 for the three-tool decks group. */
export const NATIVE_BUSINESS_TOOLS_MAX = 50;
/** Static bridge surface size before role/integration intersection or slicing. */
export const NATIVE_BUSINESS_TOOL_COUNT = NATIVE_BUSINESS_TOOLS.size;
/** Backward-compatible alias for Slice 1 callers. */
export const NATIVE_BUSINESS_READ_TOOLS_MAX = NATIVE_BUSINESS_TOOLS_MAX;

export function isNativeBusinessWriteTool(name: string): boolean {
  return NATIVE_BUSINESS_WRITE_TOOLS.has(name);
}

const CORE_READ_SCHEMAS: Record<string, ZodTypeAny> = {
  list_jobs: AgentListJobsSchema,
  load_skill: AgentLoadSkillSchema,
  load_tool_group: AgentLoadToolGroupSchema,
  list_questions: AgentListQuestionsSchema,
  query_workspace_sql: AgentQueryWorkspaceSqlSchema,
  get_job: AgentGetJobSchema,
  list_interviews: AgentListInterviewsSchema,
  get_resume: AgentGetResumeSchema,
  today_plan_read: AgentTodayPlanReadSchema,
  search_past_conversations: AgentSearchPastConversationsSchema,
  read_webpage: AgentReadWebpageSchema,
  list_tasks: AgentListTasksSchema,
  list_job_notes: AgentListJobNotesSchema,
  list_reminders: AgentListRemindersSchema,
  list_contacts: AgentListContactsSchema,
  get_application_profile: AgentGetApplicationProfileSchema,
  list_resume_variants: AgentListResumeVariantsSchema,
  get_job_search_metrics: AgentGetJobSearchMetricsSchema,
  list_automations: AgentListAutomationsSchema,
  list_decks: AgentListDecksSchema,
  get_deck: AgentGetDeckSchema,
};

// read_webpage derives its URL scope from the conversation's persisted
// messages (user text/paste/file parts only) — the native turn itself has
// no UIMessage[], so the bridge resolves scope from durable history.
async function nativeWebpageMessages(
  record: NativeBusinessTicketRecord,
  db: PrismaClient,
): Promise<UIMessage[]> {
  const row = await db.chatConversation.findFirst({
    where: { id: record.conversationId, userId: record.userId },
    select: { messages: true },
  });
  if (!row) return [];
  try {
    const parsed = JSON.parse(decodeHistory(row.messages));
    return Array.isArray(parsed) ? (parsed as UIMessage[]) : [];
  } catch {
    return [];
  }
}

/**
 * Per-turn allowlist: the role/integration-aware set the in-app path already
 * computes via `effectiveAgentToolNames`, intersected with the native bridge
 * surface. Never widened and never hardcoded per role.
 */
function nativeSurfaceWithWorkspaceSql(effective: string[]): string[] {
  const names = effective.filter((name) => NATIVE_BUSINESS_TOOLS.has(name));
  // §8.4.2 explicitly belongs to the Codex native MCP bridge surface even
  // when that bridge ticket is not bound to one of the three evolved in-app
  // roles; the SQL executor still enforces the same userId/read-only locks.
  if (!names.includes("query_workspace_sql")) {
    names.push("query_workspace_sql");
  }
  return names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, NATIVE_BUSINESS_TOOLS_MAX);
}

/** Broad native role/connection ceiling. Group visibility does not narrow this
 * ceiling; it is used only to pre-authorize schemas that may unlock later. */
export function nativeBusinessToolCeiling(input: AgentToolSurfaceInput): string[] {
  return nativeSurfaceWithWorkspaceSql(effectiveAgentToolNames(input));
}

/** VOCA-S1 currently visible native surface: core plus unlocked groups. */
export function nativeBusinessAllowedTools(input: AgentToolSurfaceInput): string[] {
  return nativeSurfaceWithWorkspaceSql(visibleAgentToolNames(input));
}

export interface NativeBusinessTicketRecord {
  token: string;
  userId: string;
  conversationId: string;
  requestId: string;
  allowedTools: string[];
  /** Per-turn broad ceiling captured at mint time; unlocks may never widen beyond it. */
  unlockableTools: readonly string[];
  unlockedToolGroups: ToolGroupId[];
  permissionMode: PermissionMode;
  agentRole: string | null;
  voca?: boolean;
  turnKey: string;
  freshNativeFull: boolean;
  canonicalJobs: boolean;
  connectionId: string | null;
  model: string | null;
  provider: string | null;
  pageJobId: string | null;
  pageResumeId: string | null;
  /** D08: active ChatTurnStep id on unified turns for live step-role verification. */
  stepId: string | null;
  unified: boolean;
  /** D06: compound Step 2 code guard forcing today_plan add -> suggest draft card. */
  forceTodayPlanSuggestOnly: boolean;
  taskExtraTools: readonly string[] | null;
  pastConversationsSearchEnabled: boolean;
  longTermMemoryEnabled: boolean;
  /** Proposal IDs genuinely created by THIS turn's MCP calls — prevents spoofed approval cards. */
  mintedProposalIds: Set<string>;
  todayPlanReceipts: Map<string, Extract<TodayPlanWriteResult, { status: "ok" }>>;
  /** Same-turn read_webpage/get_job evidence visible only to this ticket. */
  writeGrounding?: WriteGroundingRuntimeState;
  expiresAt: number;
}

interface NativeBusinessTicketStore {
  tickets: Map<string, NativeBusinessTicketRecord>;
}

const STORE_KEY = Symbol.for("vocatrya.nativeBusinessMcpTickets.v1");

function ticketStore(): NativeBusinessTicketStore {
  const scope = globalThis as unknown as Record<symbol, NativeBusinessTicketStore | undefined>;
  if (!scope[STORE_KEY]) scope[STORE_KEY] = { tickets: new Map() };
  return scope[STORE_KEY];
}

function sweep(store: NativeBusinessTicketStore, now: number) {
  for (const [token, record] of store.tickets) {
    if (record.expiresAt <= now) store.tickets.delete(token);
  }
}

export function mintNativeBusinessTicket(input: {
  userId: string;
  conversationId: string;
  requestId: string;
  /** Initially visible surface for this turn. */
  allowedTools: readonly string[];
  /** Optional broad schema ceiling; when omitted it is exactly allowedTools. */
  unlockableTools?: readonly string[];
  unlockedToolGroups?: readonly ToolGroupId[];
  permissionMode?: PermissionMode;
  agentRole?: string | null;
  voca?: boolean;
  turnKey?: string;
  freshNativeFull?: boolean;
  canonicalJobs?: boolean;
  connectionId?: string | null;
  model?: string | null;
  provider?: string | null;
  pageJobId?: string | null;
  pageResumeId?: string | null;
  taskExtraTools?: readonly string[] | null;
  stepId?: string | null;
  unified?: boolean;
  forceTodayPlanSuggestOnly?: boolean;
  pastConversationsSearchEnabled?: boolean;
  longTermMemoryEnabled?: boolean;
  now?: number;
}): NativeBusinessTicketRecord {
  const now = input.now ?? Date.now();
  const store = ticketStore();
  sweep(store, now);
  const agentRole = normalizeAgentRole(input.agentRole);
  const freshNativeFull = input.freshNativeFull === true;
  const canonicalJobs = input.canonicalJobs === true || freshNativeFull;
  const permissionMode: PermissionMode = isPermissionMode(input.permissionMode)
    ? input.permissionMode
    : "ask";

  // Defense-in-depth: re-intersect with the role/connection bridge surface even
  // for the NULL legacy role. questions_write stays pilot-only by contract,
  // while query_workspace_sql is intentionally part of the Codex bridge
  // surface independent of the three evolved in-app roles.
  const unlockedToolGroups = normalizeToolGroupIds(input.unlockedToolGroups);
  const surfaceInput = {
    agentRole,
    voca: input.voca === true,
    freshNativeFull,
    notionTools: NOTION_ALL_TOOL_NAMES,
    feishuTools: FEISHU_ALL_TOOL_NAMES,
    taskExtraTools: input.taskExtraTools,
    pastConversationsSearchEnabled: input.pastConversationsSearchEnabled !== false,
    longTermMemoryEnabled: input.longTermMemoryEnabled !== false,
  } as const;
  const visibleCeiling = new Set(
    nativeBusinessAllowedTools({ ...surfaceInput, unlockedToolGroups }),
  );
  const broadCeiling = new Set(nativeBusinessToolCeiling(surfaceInput));

  const deduped: string[] = [];
  for (const name of input.allowedTools) {
    if (!NATIVE_BUSINESS_TOOLS.has(name)) continue;
    if (!visibleCeiling.has(name)) continue;
    if (deduped.includes(name)) continue;
    deduped.push(name);
    if (deduped.length >= NATIVE_BUSINESS_TOOLS_MAX) break;
  }

  const unlockable: string[] = [];
  for (const name of input.unlockableTools ?? input.allowedTools) {
    if (!NATIVE_BUSINESS_TOOLS.has(name)) continue;
    if (!broadCeiling.has(name)) continue;
    if (unlockable.includes(name)) continue;
    unlockable.push(name);
    if (unlockable.length >= NATIVE_BUSINESS_TOOLS_MAX) break;
  }
  for (const name of deduped) {
    if (!unlockable.includes(name) && unlockable.length < NATIVE_BUSINESS_TOOLS_MAX) unlockable.push(name);
  }

  const record: NativeBusinessTicketRecord = {
    token: `nbt_${randomBytes(24).toString("base64url")}`,
    userId: input.userId,
    conversationId: input.conversationId,
    requestId: input.requestId,
    allowedTools: deduped,
    unlockableTools: Object.freeze(unlockable),
    unlockedToolGroups: [...unlockedToolGroups],
    permissionMode,
    agentRole,
    voca: input.voca === true,
    turnKey: input.turnKey ?? input.requestId,
    freshNativeFull,
    canonicalJobs,
    connectionId: typeof input.connectionId === "string" ? input.connectionId : null,
    model: typeof input.model === "string" ? input.model : null,
    provider: typeof input.provider === "string" ? input.provider : null,
    pageJobId: typeof input.pageJobId === "string" ? input.pageJobId : null,
    pageResumeId: typeof input.pageResumeId === "string" ? input.pageResumeId : null,
    stepId: typeof input.stepId === "string" ? input.stepId : null,
    unified: input.unified === true,
    forceTodayPlanSuggestOnly: input.forceTodayPlanSuggestOnly === true,
    taskExtraTools: input.taskExtraTools ? Object.freeze([...input.taskExtraTools]) : null,
    pastConversationsSearchEnabled: input.pastConversationsSearchEnabled !== false,
    longTermMemoryEnabled: input.longTermMemoryEnabled !== false,
    mintedProposalIds: new Set<string>(),
    todayPlanReceipts: new Map(),
    writeGrounding: createWriteGroundingState(),
    expiresAt: now + NATIVE_BUSINESS_TICKET_TTL_MS,
  };
  store.tickets.set(record.token, record);
  return record;
}

/** Validates a bearer token for the MCP endpoint. Never marks consumed — one turn may make many calls. */
export function resolveNativeBusinessTicket(
  token: string | null | undefined,
  { now }: { now?: number } = {},
): NativeBusinessTicketRecord | null {
  if (!token || token.length > 256) return null;
  const at = now ?? Date.now();
  const store = ticketStore();
  sweep(store, at);
  const record = store.tickets.get(token);
  if (!record || record.expiresAt <= at) return null;
  return record;
}

/** End-of-turn revocation: removes the token so expiry/cancellation/replay all fail closed. */
export function revokeNativeBusinessTicket(token: string | null | undefined): void {
  if (!token) return;
  ticketStore().tickets.delete(token);
}

/** Test hook — clears all outstanding business tickets. */
export function resetNativeBusinessTickets(): void {
  ticketStore().tickets.clear();
}

function toolContext(record: NativeBusinessTicketRecord, db?: PrismaClient) {
  const request = {
    conversationId: record.conversationId,
    requestId: record.requestId,
    userId: record.userId,
  } as unknown as ConversationRequest;
  return { userId: record.userId, request, ...(db ? { db } : {}) };
}

type ExecutableTool = {
  description?: string;
  inputSchema?: unknown;
  execute?: (input: unknown, options: unknown) => Promise<unknown>;
};

function findReadToolExecutor(
  record: NativeBusinessTicketRecord,
  name: string,
  db?: PrismaClient,
): ExecutableTool | null {
  switch (name) {
    case "load_skill":
      return {
        description: AGENT_TOOL_DESCRIPTIONS.load_skill,
        inputSchema: AgentLoadSkillSchema,
        execute: async (raw) => raw,
      };
    case "load_tool_group":
      return {
        description: AGENT_TOOL_DESCRIPTIONS.load_tool_group,
        inputSchema: AgentLoadToolGroupSchema,
        execute: async (raw) => raw,
      };
    case "list_jobs":
      return buildListJobsTool(record.userId) as unknown as ExecutableTool;
    case "list_questions":
      return buildListQuestionsTool(record.userId) as unknown as ExecutableTool;
    case "query_workspace_sql":
      return buildQueryWorkspaceSqlTool(record.userId, { db: db ?? prisma }) as unknown as ExecutableTool;
    case "get_job":
      return buildGetJobTool(record.userId, record.pageJobId ?? undefined) as unknown as ExecutableTool;
    case "list_interviews":
      return buildListInterviewsTool(record.userId, record.pageJobId ?? undefined, { db }) as unknown as ExecutableTool;
    case "get_resume":
      return buildGetResumeTool(record.userId, record.pageResumeId ?? undefined) as unknown as ExecutableTool;
    case "today_plan_read":
      return buildTodayPlanReadTool(record.userId, toolContext(record, db).request) as unknown as ExecutableTool;
    case "search_past_conversations":
      // The ticket's bound conversation is the "current" one — excluded per 3C.
      return buildSearchPastConversationsTool({
        userId: record.userId,
        conversationId: record.conversationId,
      }) as unknown as ExecutableTool;
    case "list_tasks":
      return { execute: async raw => listTasksForAgent(record.userId, raw as Record<string, unknown>, db ?? prisma) };
    case "list_job_notes":
      return { execute: async raw => listJobNotesForAgent(record.userId, raw as Record<string, unknown>, record.pageJobId, db ?? prisma) };
    case "list_reminders":
      return { execute: async raw => listRemindersForAgent(record.userId, raw as Record<string, unknown>, db ?? prisma) };
    case "list_contacts":
      return { execute: async raw => listContactsForAgent(record.userId, raw as Record<string, unknown>, db ?? prisma) };
    case "get_application_profile":
      return { execute: async raw => getApplicationProfileForAgent(record.userId, raw as Record<string, unknown>, db ?? prisma) };
    case "list_resume_variants":
      return { execute: async raw => listResumeVariantsForAgent(record.userId, raw as Record<string, unknown>, db ?? prisma) };
    case "get_job_search_metrics":
      return { execute: async raw => getJobSearchMetricsForAgent(record.userId, raw as Record<string, unknown>, db ?? prisma) };
    case "list_automations":
      return { execute: async raw => listAutomationsForAgent(record.userId, raw as Record<string, unknown>, db ?? prisma) };
    case "list_decks":
      return {
        description: AGENT_TOOL_DESCRIPTIONS.list_decks,
        inputSchema: AgentListDecksSchema,
        execute: async raw => listDecksForAgent(record.userId, raw ?? {}, db ?? prisma),
      };
    case "get_deck":
      return {
        description: AGENT_TOOL_DESCRIPTIONS.get_deck,
        inputSchema: AgentGetDeckSchema,
        execute: async raw => getDeckForAgent(record.userId, raw ?? {}, db ?? prisma),
      };
    default: {
      const ctx = toolContext(record, db);
      if ((NOTION_READ_TOOL_NAMES as readonly string[]).includes(name)) {
        const tools = buildNotionAgentTools(ctx);
        return (tools[name] as unknown as ExecutableTool) ?? null;
      }
      if ((FEISHU_READ_TOOL_NAMES as readonly string[]).includes(name)) {
        const tools = buildFeishuAgentTools(ctx);
        return (tools[name] as unknown as ExecutableTool) ?? null;
      }
      return null;
    }
  }
}

/** Zod schema usable directly as the MCP `inputSchema` (SDK compiles to JSON). */
function asMcpInputSchema(schema: unknown): ZodTypeAny | undefined {
  return schema instanceof z.ZodType ? (schema as ZodTypeAny) : undefined;
}

/** Bounded text serialization of a tool result for the MCP wire. */
function boundedResultText(result: unknown): { text: string; truncated: boolean } {
  let text: string;
  try {
    text = typeof result === "string" ? result : JSON.stringify(result);
  } catch {
    text = String(result);
  }
  if (text.length <= RESULT_MAX_CHARS) return { text, truncated: false };
  return { text: `${text.slice(0, RESULT_MAX_CHARS)}…[truncated]`, truncated: true };
}

function boundedSummary(summary: { target?: string; content?: string }): {
  target?: string;
  content?: string;
} {
  return {
    ...(summary.target ? { target: summary.target.slice(0, 160) } : {}),
    ...(summary.content ? { content: summary.content.slice(0, 200) } : {}),
  };
}

export type NativeBusinessToolAnnotations = {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
};

export function annotationsForNativeBusinessTool(name: string): NativeBusinessToolAnnotations {
  if (NATIVE_BUSINESS_READ_TOOLS.has(name)) {
    return {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    };
  }
  if (name === NOTION_TOOL.deletePages) {
    return {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    };
  }
  return {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  };
}

/** tools/list projection — description, Zod input schema, and MCP annotations for one ceiling-pre-registered tool. */
export function findNativeBusinessTool(
  record: NativeBusinessTicketRecord,
  name: string,
): {
  description: string;
  inputSchema: ZodTypeAny | undefined;
  annotations: NativeBusinessToolAnnotations;
} | null {
  if (!record.unlockableTools.includes(name) || !NATIVE_BUSINESS_TOOLS.has(name)) return null;
  const annotations = annotationsForNativeBusinessTool(name);

  if (NATIVE_BUSINESS_READ_TOOLS.has(name)) {
    if (name === "read_webpage") {
      return {
        description: AGENT_TOOL_DESCRIPTIONS.read_webpage,
        inputSchema: AgentReadWebpageSchema,
        annotations,
      };
    }
    const executor = findReadToolExecutor(record, name);
    if (!executor?.execute) return null;
    return {
      description: executor.description ?? `${name} (read-only)`,
      inputSchema: asMcpInputSchema(CORE_READ_SCHEMAS[name] ?? executor.inputSchema),
      annotations,
    };
  }

  switch (name) {
    case "add_job":
      return {
        description: record.canonicalJobs
          ? AGENT_TOOL_DESCRIPTIONS.add_job_canonical
          : AGENT_TOOL_DESCRIPTIONS.add_job,
        inputSchema: record.canonicalJobs
          ? AddJobToolSchema
          : AddJobToolSchema.omit({
              deadlineOn: true,
            }),
        annotations,
      };
    case "questions_write":
      return {
        description: AGENT_TOOL_DESCRIPTIONS.questions_write,
        inputSchema: AgentQuestionsWriteSchema,
        annotations,
      };
    case "deck_write":
      return {
        description: AGENT_TOOL_DESCRIPTIONS.deck_write,
        inputSchema: AgentDeckWriteSchema,
        annotations,
      };
    case "update_job":
      return {
        description: record.canonicalJobs
          ? AGENT_TOOL_DESCRIPTIONS.update_job_canonical
          : AGENT_TOOL_DESCRIPTIONS.update_job,
        inputSchema: record.canonicalJobs
          ? AgentUpdateJobSchema
          : AgentUpdateJobSchema.omit({ deadlineOn: true }),
        annotations,
      };
    case "update_application_status":
      return {
        description: record.canonicalJobs
          ? AGENT_TOOL_DESCRIPTIONS.update_application_status_canonical
          : AGENT_TOOL_DESCRIPTIONS.update_application_status,
        inputSchema: AgentUpdateApplicationStatusSchema,
        annotations,
      };
    case "today_plan":
      return {
        description: AGENT_TOOL_DESCRIPTIONS.today_plan,
        inputSchema: AgentTodayPlanSchema,
        annotations,
      };
    case "review_resume":
      return {
        description: AGENT_TOOL_DESCRIPTIONS.review_resume,
        inputSchema: AgentReviewResumeSchema,
        annotations,
      };
    case "interview_write":
      return {
        description: AGENT_TOOL_DESCRIPTIONS.interview_write,
        inputSchema: AgentInterviewWriteSchema,
        annotations,
      };
    case "match_job":
      return {
        description: record.freshNativeFull
          ? AGENT_TOOL_DESCRIPTIONS.match_job_canonical
          : AGENT_TOOL_DESCRIPTIONS.match_job,
        inputSchema: record.freshNativeFull
          ? AgentCanonicalMatchJobSchema
          : AgentMatchJobSchema,
        annotations,
      };
    case "task_write":
    case "job_note_write":
    case "reminder_write":
    case "save_contact":
    case "update_application_profile":
    case "resume_variant_write":
    case "automation_write": {
      const inputSchema =
        name === "task_write" ? AgentTaskWriteSchema
          : name === "job_note_write" ? AgentJobNoteWriteSchema
            : name === "reminder_write" ? AgentReminderWriteSchema
              : name === "save_contact" ? AgentSaveContactSchema
                : name === "update_application_profile" ? AgentUpdateApplicationProfileSchema
                  : name === "resume_variant_write" ? AgentResumeVariantWriteSchema
                    : AgentAutomationWriteSchema;
      return {
        description: AGENT_TOOL_DESCRIPTIONS[name as keyof typeof AGENT_TOOL_DESCRIPTIONS],
        inputSchema,
        annotations,
      };
    }
    case NOTION_TOOL.updateContent:
      return {
        description: AGENT_TOOL_DESCRIPTIONS.notion_update_content,
        inputSchema: AgentNotionUpdateContentSchema,
        annotations,
      };
    default: {
      const detached = DETACHED_WRITE_SPECS[name];
      if (!detached) return null;
      return {
        description:
          AGENT_TOOL_DESCRIPTIONS[name as keyof typeof AGENT_TOOL_DESCRIPTIONS] ??
          `${name} (approval-gated)`,
        inputSchema: asMcpInputSchema(detached.schema),
        annotations,
      };
    }
  }
}

function nativeMcpLogFields(
  record: NativeBusinessTicketRecord,
  tool: string,
  error: unknown,
): Record<string, string> {
  return {
    tool,
    ...agentTurnCorrelationFields({
      conversationId: record.conversationId,
      requestId: record.requestId,
      turnKey: record.turnKey,
      executionPath: "NATIVE_CODEX_V1",
      error,
    }),
  };
}

export type NativeBusinessCallResult =
  | { ok: true; content: { type: "text"; text: string }[] }
  | { ok: false; error: string };

function okJson(payload: unknown): NativeBusinessCallResult {
  const { text } = boundedResultText(payload);
  return { ok: true, content: [{ type: "text", text }] };
}

function approvalRequiredPayload(input: {
  tool: string;
  proposalId: string;
  approvalId: string;
  expiresAt: Date;
  summary: { target?: string; content?: string };
}): Record<string, unknown> {
  return {
    saved: false,
    ...(input.tool === "add_job" ? { created: false } : {}),
    status: "approval_required",
    code: "APPROVAL_REQUIRED",
    tool: input.tool,
    proposalId: input.proposalId,
    approvalId: input.approvalId,
    expiresAt: input.expiresAt.toISOString(),
    summary: boundedSummary(input.summary),
    message:
      "Approval required before executing this action. A durable approval card has been created; do not claim it has been saved or completed.",
  };
}

async function previewNativeWriteDiff(input: {
  toolName: string;
  userId: string;
  rawInput: Record<string, unknown>;
  canonicalJobs: boolean;
  pageJobId?: string | null;
  db: PrismaClient;
  observedEntityState?: AgentConversationContextV1["observedEntityState"];
}): Promise<(AgentWriteDiffPreview & { createItems?: { index: number; question: string; duplicate: boolean; existingQuestionId?: string }[] }) | null> {
  if (input.toolName === "update_job") {
    return previewUpdateJobWrite({
      userId: input.userId,
      pageJobId: input.pageJobId,
      rawInput: input.rawInput,
      canonicalJobs: input.canonicalJobs,
      db: input.db,
      observedEntityState: input.observedEntityState,
    });
  }
  if (input.toolName === "update_application_status") {
    return previewUpdateApplicationStatusWrite({
      userId: input.userId,
      pageJobId: input.pageJobId,
      rawInput: input.rawInput,
      canonicalJobs: input.canonicalJobs,
      db: input.db,
      observedEntityState: input.observedEntityState,
    });
  }
  if (input.toolName === "interview_write") {
    return previewInterviewWrite({ userId: input.userId, rawInput: input.rawInput, db: input.db, observedEntityState: input.observedEntityState });
  }
  if (input.toolName === "task_write") {
    return previewTaskWrite({ userId: input.userId, rawInput: input.rawInput, db: input.db, observedEntityState: input.observedEntityState });
  }
  if (input.toolName === "update_application_profile") {
    return previewUpdateApplicationProfileWrite({ userId: input.userId, rawInput: input.rawInput, db: input.db, observedEntityState: input.observedEntityState });
  }
  if (input.toolName === "questions_write") {
    return previewQuestionsWrite({ userId: input.userId, rawInput: input.rawInput, db: input.db });
  }
  if (input.toolName === "deck_write") {
    return previewDeckWrite({ userId: input.userId, rawInput: input.rawInput, db: input.db, observedEntityState: input.observedEntityState });
  }
  return null;
}

function noChangesPayload(
  toolName: string,
  input: Record<string, unknown>,
  writePreview?: AgentWriteDiffPreview | null,
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    status: "ok",
    tool: toolName,
    action: input.action,
    section: input.section,
    saved: true,
    updated: true,
    noChanges: true,
    changedFields: [],
    fieldDiffs: [],
  };
  // AWR-S1: question receipts stay honest about what a no-op means. For an
  // update the desired state already holds (saved, nothing written); for an
  // all-duplicate create nothing new was saved, and the per-item breakdown
  // names which existing questions matched.
  if (toolName === "questions_write") {
    if (input.action === "update") {
      base.questionId = writePreview?.target?.questionId ?? input.questionId;
      if (writePreview?.target?.question) base.question = writePreview.target.question;
    } else {
      const previewItems = (writePreview as { createItems?: { index: number; question: string; duplicate: boolean; existingQuestionId?: string }[] } | null)?.createItems ?? [];
      base.saved = false;
      base.createdCount = 0;
      base.duplicateCount = previewItems.filter((item) => item.duplicate).length;
      base.failedCount = 0;
      base.items = previewItems.map((item) => ({
        index: item.index,
        question: item.question,
        status: "duplicate",
        ...(item.existingQuestionId ? { existingQuestionId: item.existingQuestionId } : {}),
      }));
    }
  }
  return base;
}

function loadToolGroupResultPayload(input: {
  requestedGroups: readonly ToolGroupId[];
  unlockedToolGroups: readonly ToolGroupId[];
  addedGroups: readonly ToolGroupId[];
  visibleTools: readonly string[];
  notionTools: readonly string[];
  feishuTools: readonly string[];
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
  };
}

async function executeNativeLoadToolGroup(input: {
  record: NativeBusinessTicketRecord;
  args: unknown;
  db: PrismaClient;
  liveRole: string | null;
  ownedContext: string | null;
}): Promise<NativeBusinessCallResult> {
  const parsed = AgentLoadToolGroupSchema.safeParse(input.args ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      error: `invalid input: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`,
    };
  }
  const requested = requestedToolGroups(parsed.data);
  if (requested.length === 0) return { ok: false, error: "invalid input: group or groups is required" };

  const [notionTools, feishuTools] = await Promise.all([
    resolveNotionAgentToolNames(input.record.userId, { db: input.db }),
    resolveFeishuAgentToolNames(input.record.userId, { db: input.db }),
  ]);
  const availability = { notionTools, feishuTools };
  const connectable = requested.filter((group) => {
    if (group !== "notion" && group !== "feishu") return true;
    return toolNamesForToolGroup(group, availability).length > 0;
  });

  const persisted = parseConversationContext(input.ownedContext);
  const existing = mergeToolGroupIds(
    input.record.unlockedToolGroups,
    persisted.unlockedToolGroups ?? [],
  ).unlockedToolGroups;
  const merged = mergeToolGroupIds(existing, connectable);
  const addedGroups = merged.addedGroups;

  if (connectable.length > 0) {
    // Persist the union, not just this call's additions, so a same-turn earlier
    // mutation and a refresh/restart converge on exactly one monotonic state.
    const nextContext = contextWithUnlockedToolGroups(persisted, merged.unlockedToolGroups);
    if (nextContext.addedGroups.length > 0) {
      const updated = await input.db.chatConversation.updateMany({
        where: {
          id: input.record.conversationId,
          userId: input.record.userId,
          activeRequestId: input.record.requestId,
          context: input.ownedContext,
        },
        data: { context: serializeConversationContext(nextContext.context) },
      });
      if (updated.count !== 1) return { ok: false, error: "conversation context changed" };
    }
    input.record.unlockedToolGroups = [...merged.unlockedToolGroups];
  }

  const visibleAfter = nativeBusinessAllowedTools({
    agentRole: input.liveRole,
    voca: input.record.voca,
    freshNativeFull: input.record.freshNativeFull,
    notionTools,
    feishuTools,
    unified: input.record.unified,
    taskExtraTools: input.record.taskExtraTools,
    pastConversationsSearchEnabled: input.record.pastConversationsSearchEnabled,
    longTermMemoryEnabled: input.record.longTermMemoryEnabled,
    unlockedToolGroups: input.record.unlockedToolGroups,
  });
  for (const toolName of visibleAfter) {
    if (input.record.allowedTools.includes(toolName)) continue;
    if (!input.record.unlockableTools.includes(toolName)) continue;
    if (input.record.allowedTools.length >= NATIVE_BUSINESS_TOOLS_MAX) break;
    input.record.allowedTools.push(toolName);
  }

  return okJson(loadToolGroupResultPayload({
    requestedGroups: requested,
    unlockedToolGroups: input.record.unlockedToolGroups,
    addedGroups,
    visibleTools: visibleAfter,
    notionTools,
    feishuTools,
  }));
}

function loadSkillResultPayload(input: {
  skill: DeclarativeSkillSpec;
  unlockedToolGroups: readonly ToolGroupId[];
  addedGroups: readonly ToolGroupId[];
  visibleTools: readonly string[];
  notionTools: readonly string[];
  feishuTools: readonly string[];
}): Record<string, unknown> {
  const groupPayload = loadToolGroupResultPayload({
    requestedGroups: input.skill.recommendedToolGroups,
    unlockedToolGroups: input.unlockedToolGroups,
    addedGroups: input.addedGroups,
    visibleTools: input.visibleTools,
    notionTools: input.notionTools,
    feishuTools: input.feishuTools,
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
  };
}

async function executeNativeLoadSkill(input: {
  record: NativeBusinessTicketRecord;
  args: unknown;
  db: PrismaClient;
  liveRole: string | null;
  ownedContext: string | null;
}): Promise<NativeBusinessCallResult> {
  const parsed = AgentLoadSkillSchema.safeParse(input.args ?? {});
  const skill = parsed.success ? declarativeSkillById(parsed.data.skillId) : null;
  if (!skill) {
    return { ok: false, error: "invalid input: unknown inline skill" };
  }

  const [notionTools, feishuTools] = await Promise.all([
    resolveNotionAgentToolNames(input.record.userId, { db: input.db }),
    resolveFeishuAgentToolNames(input.record.userId, { db: input.db }),
  ]);
  const persisted = parseConversationContext(input.ownedContext);
  const existing = mergeToolGroupIds(
    input.record.unlockedToolGroups,
    persisted.unlockedToolGroups ?? [],
  ).unlockedToolGroups;
  const merged = mergeToolGroupIds(existing, skill.recommendedToolGroups);

  const groupsContext = contextWithUnlockedToolGroups(persisted, merged.unlockedToolGroups);
  const nextContext = contextWithActiveSkill(groupsContext.context, skill.id);
  if (groupsContext.addedGroups.length > 0 || persisted.activeSkillId !== skill.id) {
    const updated = await input.db.chatConversation.updateMany({
      where: {
        id: input.record.conversationId,
        userId: input.record.userId,
        activeRequestId: input.record.requestId,
        context: input.ownedContext,
      },
      data: { context: serializeConversationContext(nextContext) },
    });
    if (updated.count !== 1) return { ok: false, error: "conversation context changed" };
  }
  input.record.unlockedToolGroups = [...merged.unlockedToolGroups];

  const visibleAfter = nativeBusinessAllowedTools({
    agentRole: input.liveRole,
    voca: input.record.voca,
    freshNativeFull: input.record.freshNativeFull,
    notionTools,
    feishuTools,
    unified: input.record.unified,
    taskExtraTools: input.record.taskExtraTools,
    pastConversationsSearchEnabled: input.record.pastConversationsSearchEnabled,
    longTermMemoryEnabled: input.record.longTermMemoryEnabled,
    unlockedToolGroups: input.record.unlockedToolGroups,
  });
  for (const toolName of visibleAfter) {
    if (input.record.allowedTools.includes(toolName)) continue;
    if (!input.record.unlockableTools.includes(toolName)) continue;
    if (input.record.allowedTools.length >= NATIVE_BUSINESS_TOOLS_MAX) break;
    input.record.allowedTools.push(toolName);
  }

  return okJson(loadSkillResultPayload({
    skill,
    unlockedToolGroups: input.record.unlockedToolGroups,
    addedGroups: merged.addedGroups,
    visibleTools: visibleAfter,
    notionTools,
    feishuTools,
  }));
}


async function persistNativeObservedCaptures(input: {
  db: PrismaClient;
  userId: string;
  conversationId: string;
  contextRaw: string | null;
  captures: ReturnType<typeof observedEntityCapturesFromToolOutput>;
}): Promise<void> {
  if (input.captures.length === 0) return;
  // Re-read the live context: a same-turn read/write sequence may already have
  // advanced the watermark since the ticket ownership probe loaded it.
  const current = await input.db.chatConversation.findFirst({
    where: { id: input.conversationId, userId: input.userId },
    select: { context: true },
  }).catch(() => null);
  const contextRaw = current ? current.context : input.contextRaw;
  const context = contextWithObservedCaptures(
    parseConversationContext(contextRaw),
    input.captures,
    "OBSERVED",
  );
  const serialized = serializeConversationContext(context);
  if (serialized === (contextRaw ?? "")) return;
  await input.db.chatConversation.updateMany({
    where: { id: input.conversationId, userId: input.userId, context: contextRaw },
    data: { context: serialized },
  }).catch(() => ({ count: 0 }));
}

/**
 * Executes one tools/call after validating ticket → allowlist → ownership →
 * live role/capability → dynamic approval gate.
 *
 * Approval-gated writes NEVER block: they synchronously create a frozen
 * `AgentOperationProposal` and immediately return `approval_required`.
 */
export async function executeNativeBusinessToolCall(input: {
  record: NativeBusinessTicketRecord;
  name: string;
  args: unknown;
  db?: PrismaClient;
  /** Test seam for nested generation tools (`review_resume`, legacy `match_job`). */
  model?: LanguageModel;
  /** Test seam to observe or suppress background runner kick in full mode. */
  kickRunner?: (db: PrismaClient) => void;
}): Promise<NativeBusinessCallResult> {
  const { record, name, args } = input;
  const db = input.db ?? prisma;

  // Ownership + live lease re-checked on every call — the tool executes only
  // while the bound turn still owns the conversation.
  const owned = await db.chatConversation.findFirst({
    where: {
      id: record.conversationId,
      userId: record.userId,
      archivedAt: null,
      activeRequestId: record.requestId,
      activeRequestExpiresAt: { gt: new Date() },
    },
    select: { id: true, agentRole: true, context: true },
  });
  if (!owned) return { ok: false, error: "ticket context revoked" };
  const conversationContext = parseConversationContext(owned.context);
  if (!record.allowedTools.includes(name) || !NATIVE_BUSINESS_TOOLS.has(name)) {
    // Ceiling-registered but still locked: the model can see this schema via
    // tools/list, so the error must tell it the exact recovery path instead of
    // a dead-end refusal. Foreign tools keep the opaque fail-closed message.
    if (NATIVE_BUSINESS_TOOLS.has(name) && record.unlockableTools.includes(name)) {
      const group = toolGroupForToolName(name);
      return {
        ok: false,
        error: group
          ? `tool "${name}" is locked for this turn; call load_tool_group with group "${group}" to unlock it first`
          : `tool "${name}" is locked for this turn and is not part of any unlockable group`,
      };
    }
    return { ok: false, error: "tool not allowed for this turn" };
  }

  // Re-check persisted role surface: on unified turns verify against the active
  // ChatTurnStep's locked role (D08); on legacy rows verify against owned.agentRole.
  let liveRole: string | null = record.agentRole;
  if (record.stepId) {
    const liveStep = await db.chatTurnStep.findFirst({
      where: {
        id: record.stepId,
        userId: record.userId,
        conversationId: record.conversationId,
      },
      select: { role: true },
    });
    if (!liveStep) return { ok: false, error: "step context revoked" };
    liveRole = normalizeAgentRole(liveStep.role);
  } else if (!record.unified && owned.agentRole !== undefined) {
    liveRole = normalizeAgentRole(owned.agentRole);
  }
  const persistedGroups = parseConversationContext(owned.context).unlockedToolGroups;
  const sessionGroups = mergeToolGroupIds(record.unlockedToolGroups, persistedGroups ?? []).unlockedToolGroups;
  if (sessionGroups.length !== record.unlockedToolGroups.length) {
    record.unlockedToolGroups = [...sessionGroups];
  }
  const roleAllowed = visibleAgentToolNames({
    agentRole: liveRole,
    voca: record.voca,
    freshNativeFull: record.freshNativeFull,
    notionTools: NOTION_ALL_TOOL_NAMES,
    feishuTools: FEISHU_ALL_TOOL_NAMES,
    unified: record.unified,
    taskExtraTools: record.taskExtraTools,
    pastConversationsSearchEnabled: record.pastConversationsSearchEnabled,
    longTermMemoryEnabled: record.longTermMemoryEnabled,
    unlockedToolGroups: sessionGroups,
  });
  if (!roleAllowed.includes(name)) {
    return { ok: false, error: "tool forbidden for conversation role" };
  }

  // VOCA-S1 read-only meta primitive. It mutates only the monotonic visibility
  // state and is never approval-gated; unavailable integrations are explicit.
  if (name === "load_tool_group") {
    return executeNativeLoadToolGroup({
      record,
      args,
      db,
      liveRole,
      ownedContext: owned.context,
    });
  }

  // VOCA-S2 read-only inline-skill primitive. It persists only the active-skill
  // marker and the monotonic recommended-group visibility state.
  if (name === "load_skill") {
    return executeNativeLoadSkill({
      record,
      args,
      db,
      liveRole,
      ownedContext: owned.context,
    });
  }

  // ------------------------------------------------------------ READ TOOLS
  if (NATIVE_BUSINESS_READ_TOOLS.has(name)) {
    // read_webpage binds persisted conversation messages at call time so the
    // URL must still be one the user themselves supplied; the other reads
    // build from the ticket context.
    const executor =
      name === "read_webpage"
        ? (buildReadWebpageTool(await nativeWebpageMessages(record, db)) as unknown as ExecutableTool)
        : findReadToolExecutor(record, name, db);
    if (!executor?.execute) return { ok: false, error: "tool unavailable" };
    const core = CORE_READ_SCHEMAS[name];
    if (core) {
      const parsed = core.safeParse(args ?? {});
      if (!parsed.success) {
        return {
          ok: false,
          error: `invalid input: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
        };
      }
      try {
        const result = await executor.execute(parsed.data, {
          toolCallId: "mcp",
          messages: [],
          abortSignal: undefined,
        });
        captureGroundingToolOutput(record.writeGrounding, name, result);
        await persistNativeObservedCaptures({
          db,
          userId: record.userId,
          conversationId: record.conversationId,
          contextRaw: owned.context,
          captures: observedEntityCapturesFromToolOutput(name, parsed.data, result),
        });
        return okJson(result);
      } catch (error) {
        log.error("[native-mcp] core read tool failed", nativeMcpLogFields(record, name, error));
        return { ok: false, error: "tool execution failed" };
      }
    }
    let callArgs: unknown = args ?? {};
    const schema =
      asMcpInputSchema(executor.inputSchema) ??
      (executor.inputSchema ? asSchema(executor.inputSchema as never) : undefined);
    const validate = (
      schema as {
        validate?: (
          value: unknown,
        ) => Promise<
          | { success: boolean; value?: unknown; error?: { message?: string } }
        > | { success: boolean; value?: unknown; error?: { message?: string } };
      }
    )?.validate;
    if (typeof validate === "function") {
      const validated = await validate.call(schema, callArgs);
      if (!validated.success) {
        return {
          ok: false,
          error: `invalid input: ${validated.error?.message ?? "schema mismatch"}`,
        };
      }
      callArgs = validated.value;
    }
    try {
      const result = await executor.execute(callArgs, {
        toolCallId: "mcp",
        messages: [],
        abortSignal: undefined,
      });
      return okJson(result);
    } catch (error) {
      log.error("[native-mcp] extension read tool failed", nativeMcpLogFields(record, name, error));
      return { ok: false, error: "tool execution failed" };
    }
  }

  // ----------------------------------------------------------- WRITE TOOLS
  // Dynamic approval policy from toolPermissions.ts — never hardcoded here.
  const approvalPolicy = agentToolApproval(name, record.freshNativeFull, record.permissionMode);

  // AWG-S2: the Codex bridge uses the exact same deterministic verifier as the
  // API loop. Invalid/missing evidence is a tool-visible validation failure;
  // verified input passed below is stripped of fieldEvidence before hashing,
  // proposal persistence, or business execution.
  let writeArgs = args ?? {};
  let writeGrounding: BeforeWriteVerifyResult | undefined;
  let groundedMessages: UIMessage[] | undefined;
  if ((GROUNDED_WRITE_TOOLS as readonly string[]).includes(name)) {
    groundedMessages = await nativeWebpageMessages(record, db);
    writeGrounding = await beforeWriteVerify({
      toolName: name,
      input: writeArgs,
      userId: record.userId,
      messages: groundedMessages,
      pageJobId: record.pageJobId,
      runtimeState: record.writeGrounding,
      db,
    });
    if (!writeGrounding.ok) return { ok: false, error: writeGrounding.validationError };
    writeArgs = writeGrounding.input;
  }
  const writeDerivedEvidence = writeGrounding?.ok ? writeGrounding.derivedEvidence : {};
  const writeDerivedMaterial = Object.keys(writeDerivedEvidence).length > 0
    ? { awgDerivedEvidence: writeDerivedEvidence }
    : {};

  // 0. P1/P2 aggregate business writes: always approval-gated durable local
  // proposals. The MCP call itself performs zero writes; the harness executes
  // the frozen proposal only after user approval.
  if (P1P2_AGGREGATE_WRITE_TOOLS.has(name)) {
    const validated = validateLocalProposalInput(name as never, writeArgs ?? {});
    if (!validated.ok) {
      return { ok: false, error: `invalid input: ${validated.error}` };
    }
    if (approvalPolicy !== "always") {
      return { ok: false, error: "write approval policy unavailable" };
    }
    const writePreview = await previewNativeWriteDiff({
      toolName: name,
      userId: record.userId,
      rawInput: validated.data,
      canonicalJobs: record.canonicalJobs,
      pageJobId: record.pageJobId,
      db,
      observedEntityState: conversationContext.observedEntityState,
    });
    if (writePreview?.casConflict) return okJson(writeCasConflictPayload(name, validated.data, writePreview.casConflict));
    // Input the executor is guaranteed to refuse (e.g. an answer that renders
    // to empty visible content) must never freeze into a waste approval card:
    // the corrective error reaches the model directly instead.
    if (writePreview?.inputError) return { ok: false, error: writePreview.inputError };
    if (writePreview?.noChanges) return okJson(noChangesPayload(name, validated.data, writePreview));
    const proposalInput = writePreview?.input ?? validated.data;
    try {
      const proposal = await createNativeOperationProposal(db, {
        userId: record.userId,
        conversationId: record.conversationId,
        turnKey: record.turnKey,
        toolName: name,
        validatedInput: proposalInput,
        inputHash: localProposalInputHash(proposalInput),
        material: {
          pageJobId: record.pageJobId,
          ...writeDerivedMaterial,
          ...(writePreview?.fieldDiffs.length ? { awgFieldDiffs: writePreview.fieldDiffs } : {}),
          ...(writePreview?.originalVersions ? { awgOriginalVersions: writePreview.originalVersions } : {}),
          ...(writePreview?.target ? { awgWriteTarget: writePreview.target } : {}),
        },
        agentRole: record.agentRole,
      });
      record.mintedProposalIds.add(proposal.id);
      return okJson(
        approvalRequiredPayload({
          tool: name,
          proposalId: proposal.id,
          approvalId: proposal.approvalId,
          expiresAt: proposal.expiresAt,
          summary: localProposalSummaryOf(name, proposalInput),
        }),
      );
    } catch (error) {
      log.error("[native-mcp] p1p2 write proposal failed", nativeMcpLogFields(record, name, error));
      return { ok: false, error: "failed to create approval proposal" };
    }
  }

  // 1. review_resume (direct execute — writes only user's own reviewData)
  if (name === "review_resume") {
    const parsed = AgentReviewResumeSchema.safeParse(args ?? {});
    if (!parsed.success) {
      return {
        ok: false,
        error: `invalid input: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      };
    }
    try {
      const result = await executeReviewResumeWrite({
        userId: record.userId,
        pageResumeId: record.pageResumeId,
        rawInput: parsed.data,
        connectionId: record.connectionId,
        modelName: record.model,
        provider: record.provider,
        model: input.model,
        toolCallId: `native-mcp-${randomUUID()}`,
        db,
      });
      return okJson(result);
    } catch (error) {
      log.error("[native-mcp] review_resume failed", nativeMcpLogFields(record, name, error));
      return { ok: false, error: "tool execution failed" };
    }
  }

  // 2. questions_write (local write). The streaming AI-SDK surface lets the
  // rules-mode precise low-risk create whitelist execute optimistically with
  // an undo-bearing tool-part receipt. Native MCP results are projected as
  // bridge cards rather than those tool parts, so this bridge has no reliable
  // one-click-undo carrier yet and conservatively keeps even creates on the
  // durable approval path; it freezes a proposal and performs zero writes.
  if (name === "questions_write") {
    const validated = validateLocalProposalInput("questions_write", args ?? {});
    if (!validated.ok) {
      return { ok: false, error: `invalid input: ${validated.error}` };
    }
    if (approvalPolicy !== "always") {
      // Fail closed if the shared permission contract is ever weakened: this
      // tool has no direct native execution path.
      return { ok: false, error: "write approval policy unavailable" };
    }
    const writePreview = await previewNativeWriteDiff({
      toolName: "questions_write",
      userId: record.userId,
      rawInput: validated.data,
      canonicalJobs: record.canonicalJobs,
      pageJobId: record.pageJobId,
      db,
      observedEntityState: conversationContext.observedEntityState,
    });
    // Input the executor is guaranteed to refuse (e.g. an answer that renders
    // to empty visible content) must never freeze into a waste approval card:
    // the corrective error reaches the model directly instead.
    if (writePreview?.inputError) return { ok: false, error: writePreview.inputError };
    if (writePreview?.noChanges) return okJson(noChangesPayload("questions_write", validated.data, writePreview));
    const proposalInput = writePreview?.input ?? validated.data;
    try {
      const proposal = await createNativeOperationProposal(db, {
        userId: record.userId,
        conversationId: record.conversationId,
        turnKey: record.turnKey,
        toolName: "questions_write",
        validatedInput: proposalInput,
        inputHash: localProposalInputHash(proposalInput),
        material: {
          ...(writePreview?.fieldDiffs.length ? { awgFieldDiffs: writePreview.fieldDiffs } : {}),
          ...(writePreview?.originalVersions ? { awgOriginalVersions: writePreview.originalVersions } : {}),
          ...(writePreview?.target ? { awgWriteTarget: writePreview.target } : {}),
          ...(writePreview?.createItems?.length
            ? { awgQuestionCreateItems: writePreview.createItems }
            : {}),
        },
        agentRole: record.agentRole,
      });
      record.mintedProposalIds.add(proposal.id);
      return okJson(
        approvalRequiredPayload({
          tool: "questions_write",
          proposalId: proposal.id,
          approvalId: proposal.approvalId,
          expiresAt: proposal.expiresAt,
          summary: localProposalSummaryOf("questions_write", validated.data),
        }),
      );
    } catch (error) {
      log.error("[native-mcp] questions_write proposal failed", nativeMcpLogFields(record, name, error));
      return { ok: false, error: "failed to create approval proposal" };
    }
  }

  // 2a-deck. deck_write (local write, DECK-STUDIO-S3). Mirrors the
  // questions_write bridge contract exactly: always approval-gated in every
  // permission mode, the MCP call performs zero writes, and the freeze-time
  // originalVersions ride inside the durable proposal material so a canvas
  // edit during the approval wait settles as a stale-write conflict instead
  // of a silent overwrite.
  if (name === "deck_write") {
    const validated = validateLocalProposalInput("deck_write", writeArgs ?? {});
    if (!validated.ok) {
      return { ok: false, error: `invalid input: ${validated.error}` };
    }
    if (approvalPolicy !== "always") {
      // Fail closed if the shared permission contract is ever weakened: this
      // tool has no direct native execution path.
      return { ok: false, error: "write approval policy unavailable" };
    }
    const writePreview = await previewNativeWriteDiff({
      toolName: "deck_write",
      userId: record.userId,
      rawInput: validated.data,
      canonicalJobs: record.canonicalJobs,
      pageJobId: record.pageJobId,
      db,
      observedEntityState: conversationContext.observedEntityState,
    });
    if (writePreview?.casConflict) return okJson(writeCasConflictPayload(name, validated.data, writePreview.casConflict));
    // Structurally invalid slides and archived/missing targets reach the
    // model as corrective errors in the same turn — never as waste cards.
    if (writePreview?.inputError) return { ok: false, error: writePreview.inputError };
    if (writePreview?.noChanges) {
      return okJson({
        ...noChangesPayload("deck_write", validated.data, writePreview),
        ...(typeof validated.data.deckId === "string" ? { deckId: validated.data.deckId } : {}),
      });
    }
    const proposalInput = writePreview?.input ?? validated.data;
    try {
      const proposal = await createNativeOperationProposal(db, {
        userId: record.userId,
        conversationId: record.conversationId,
        turnKey: record.turnKey,
        toolName: "deck_write",
        validatedInput: proposalInput,
        inputHash: localProposalInputHash(proposalInput),
        material: {
          ...(writePreview?.fieldDiffs.length ? { awgFieldDiffs: writePreview.fieldDiffs } : {}),
          ...(writePreview?.originalVersions ? { awgOriginalVersions: writePreview.originalVersions } : {}),
          ...(writePreview?.target ? { awgWriteTarget: writePreview.target } : {}),
        },
        agentRole: record.agentRole,
      });
      record.mintedProposalIds.add(proposal.id);
      return okJson(
        approvalRequiredPayload({
          tool: "deck_write",
          proposalId: proposal.id,
          approvalId: proposal.approvalId,
          expiresAt: proposal.expiresAt,
          summary: localProposalSummaryOf("deck_write", proposalInput),
        }),
      );
    } catch (error) {
      log.error("[native-mcp] deck_write proposal failed", nativeMcpLogFields(record, name, error));
      return { ok: false, error: "failed to create approval proposal" };
    }
  }

  // 2b. update_job / update_application_status (always non-blocking approval proposals)
  if (name === "update_job" || name === "update_application_status") {
    const validated = validateLocalProposalInput(name, writeArgs ?? {}, {
      canonicalJobs: record.canonicalJobs,
    });
    if (!validated.ok) {
      return { ok: false, error: `invalid input: ${validated.error}` };
    }
    const needsApproval = approvalPolicy === "always" || approvalPolicy === "conditional";
    if (needsApproval) {
      const writePreview = await previewNativeWriteDiff({
        toolName: name,
        userId: record.userId,
        rawInput: validated.data,
        canonicalJobs: record.canonicalJobs,
        pageJobId: record.pageJobId,
        db,
        observedEntityState: conversationContext.observedEntityState,
      });
      if (writePreview?.casConflict) return okJson(writeCasConflictPayload(name, validated.data, writePreview.casConflict));
      if (writePreview?.noChanges) return okJson(noChangesPayload(name, validated.data));
      const proposalInput = writePreview?.input ?? validated.data;
      try {
        const proposal = await createNativeOperationProposal(db, {
          userId: record.userId,
          conversationId: record.conversationId,
          turnKey: record.turnKey,
          toolName: name,
          validatedInput: proposalInput,
          inputHash: localProposalInputHash(proposalInput),
          material: {
            canonicalJobs: record.canonicalJobs,
            freshNativeFull: record.freshNativeFull,
            pageJobId: record.pageJobId,
            ...writeDerivedMaterial,
            ...(writePreview?.fieldDiffs.length ? { awgFieldDiffs: writePreview.fieldDiffs } : {}),
          },
          agentRole: record.agentRole,
        });
        record.mintedProposalIds.add(proposal.id);
        return okJson(
          approvalRequiredPayload({
            tool: name,
            proposalId: proposal.id,
            approvalId: proposal.approvalId,
            expiresAt: proposal.expiresAt,
            summary: localProposalSummaryOf(name, proposalInput),
          }),
        );
      } catch (error) {
        log.error("[native-mcp] job progress proposal failed", nativeMcpLogFields(record, name, error));
        return { ok: false, error: "failed to create approval proposal" };
      }
    }
    try {
      const result = name === "update_job"
        ? await executeUpdateJobWrite({
            userId: record.userId,
            pageJobId: record.pageJobId,
            rawInput: validated.data,
            canonicalJobs: record.canonicalJobs,
            db,
            observedEntityState: conversationContext.observedEntityState,
          })
        : await executeUpdateApplicationStatusWrite({
            userId: record.userId,
            pageJobId: record.pageJobId,
            rawInput: validated.data,
            canonicalJobs: record.canonicalJobs,
            db,
            observedEntityState: conversationContext.observedEntityState,
          });
      await persistNativeObservedCaptures({
        db,
        userId: record.userId,
        conversationId: record.conversationId,
        contextRaw: owned.context ?? null,
        captures: observedEntityCapturesFromToolOutput(name, validated.data, result),
      });
      return okJson(result);
    } catch (error) {
      log.error("[native-mcp] job progress direct write failed", nativeMcpLogFields(record, name, error));
      return { ok: false, error: "tool execution failed" };
    }
  }

  // 3. today_plan (`suggest` always approval-gated; direct actions write immediately;
  // compound Step 2 forces `add` -> `suggest` draft card per D06).
  if (name === "today_plan") {
    const coercedArgs =
      record.forceTodayPlanSuggestOnly &&
      args &&
      typeof args === "object" &&
      (args as { action?: unknown }).action === "add"
        ? { ...(args as Record<string, unknown>), action: "suggest" }
        : (args ?? {});
    const validated = validateLocalProposalInput("today_plan", coercedArgs);
    if (!validated.ok) {
      return { ok: false, error: `invalid input: ${validated.error}` };
    }
    const needsApproval =
      approvalPolicy === "always" ||
      (approvalPolicy === "conditional" && validated.data.action === "suggest");
    if (needsApproval) {
      try {
        const proposal = await createNativeOperationProposal(db, {
          userId: record.userId,
          conversationId: record.conversationId,
          turnKey: record.turnKey,
          toolName: "today_plan",
          validatedInput: validated.data,
          inputHash: localProposalInputHash(validated.data),
          material: { conversationId: record.conversationId },
          agentRole: record.agentRole,
        });
        record.mintedProposalIds.add(proposal.id);
        return okJson(
          approvalRequiredPayload({
            tool: "today_plan",
            proposalId: proposal.id,
            approvalId: proposal.approvalId,
            expiresAt: proposal.expiresAt,
            summary: localProposalSummaryOf("today_plan", validated.data),
          }),
        );
      } catch (error) {
        log.error("[native-mcp] today_plan proposal failed", nativeMcpLogFields(record, name, error));
        return { ok: false, error: "failed to create approval proposal" };
      }
    }
    try {
      const result = await executeTodayPlanWrite({
        userId: record.userId,
        conversationId: record.conversationId,
        rawInput: validated.data,
        operationKey: `native-mcp:${record.requestId}:${randomUUID()}`,
        db,
      });
      if (result.status === "ok") record.todayPlanReceipts.set(result.operationId, result);
      return okJson(result);
    } catch (error) {
      log.error("[native-mcp] today_plan direct write failed", nativeMcpLogFields(record, name, error));
      return { ok: false, error: "tool execution failed" };
    }
  }

  // 3. add_job (`ask` -> non-blocking proposal; `rules` / `full` -> direct execute)
  if (name === "add_job") {
    const spanMessages = groundedMessages ?? (await nativeWebpageMessages(record, db));
    const materialized = materializeAddJobSpanInput(writeArgs ?? {}, spanMessages);
    if (!materialized.ok) {
      return { ok: false, error: `invalid input: ${materialized.error}` };
    }
    const validated = validateLocalProposalInput("add_job", materialized.input, {
      canonicalJobs: record.canonicalJobs,
    });
    if (!validated.ok) {
      return { ok: false, error: `invalid input: ${validated.error}` };
    }
    const retryId = writeGrounding?.ok ? writeGrounding.addJobRetryId : undefined;
    const retries = record.writeGrounding?.addJobRetries;
    if (retryId && retries && !retries.reserve(retryId)) {
      return { ok: false, error: "This correction is already being submitted. Do not add it again." };
    }
    const needsApproval =
      approvalPolicy === "always" ||
      approvalPolicy === "conditional" ||
      (record.permissionMode === "rules" && hasDerivedGroundedEvidence(writeGrounding));
    if (needsApproval) {
      try {
        const proposal = await createNativeOperationProposal(db, {
          userId: record.userId,
          conversationId: record.conversationId,
          turnKey: record.turnKey,
          toolName: "add_job",
          validatedInput: validated.data,
          inputHash: localProposalInputHash(validated.data),
          material: { canonicalJobs: record.canonicalJobs, ...writeDerivedMaterial },
          agentRole: record.agentRole,
        });
        record.mintedProposalIds.add(proposal.id);
        return okJson(
          approvalRequiredPayload({
            tool: "add_job",
            proposalId: proposal.id,
            approvalId: proposal.approvalId,
            expiresAt: proposal.expiresAt,
            summary: localProposalSummaryOf("add_job", validated.data),
          }),
        );
      } catch (error) {
        log.error("[native-mcp] add_job proposal failed", nativeMcpLogFields(record, name, error));
        return { ok: false, error: "failed to create approval proposal" };
      }
    }
    try {
      const result = await executeAddJobWrite({
        userId: record.userId,
        rawInput: validated.data,
        canonicalJobs: record.canonicalJobs,
        toolCallId: `native-mcp:${record.requestId}:${randomUUID()}`,
        db,
      });
      if (retryId && !result.created && result.validationError) retries?.release(retryId);
      return okJson(result);
    } catch (error) {
      log.error("[native-mcp] add_job direct write failed", nativeMcpLogFields(record, name, error));
      return { ok: false, error: "tool execution failed" };
    }
  }

  // 4. match_job (canonical freshNativeFull -> always approval-gated; legacy -> direct execute)
  if (name === "match_job") {
    const validated = validateLocalProposalInput("match_job", args ?? {}, {
      freshNativeFull: record.freshNativeFull,
    });
    if (!validated.ok) {
      return { ok: false, error: `invalid input: ${validated.error}` };
    }
    const needsApproval = approvalPolicy === "always" || approvalPolicy === "conditional";
    if (needsApproval) {
      try {
        const proposal = await createNativeOperationProposal(db, {
          userId: record.userId,
          conversationId: record.conversationId,
          turnKey: record.turnKey,
          toolName: "match_job",
          validatedInput: validated.data,
          inputHash: localProposalInputHash(validated.data),
          material: {
            freshNativeFull: record.freshNativeFull,
            pageJobId: record.pageJobId,
            connectionId: record.connectionId,
            model: record.model,
            provider: record.provider,
          },
          agentRole: record.agentRole,
        });
        record.mintedProposalIds.add(proposal.id);
        return okJson(
          approvalRequiredPayload({
            tool: "match_job",
            proposalId: proposal.id,
            approvalId: proposal.approvalId,
            expiresAt: proposal.expiresAt,
            summary: localProposalSummaryOf("match_job", validated.data),
          }),
        );
      } catch (error) {
        log.error("[native-mcp] match_job proposal failed", nativeMcpLogFields(record, name, error));
        return { ok: false, error: "failed to create approval proposal" };
      }
    }
    try {
      const result = await executeLegacyMatchJobWrite({
        userId: record.userId,
        pageJobId: record.pageJobId,
        rawInput: validated.data,
        connectionId: record.connectionId,
        modelName: record.model,
        provider: record.provider,
        model: input.model,
        toolCallId: `native-mcp:${record.requestId}:${randomUUID()}`,
        db,
      });
      return okJson(result);
    } catch (error) {
      log.error("[native-mcp] match_job direct write failed", nativeMcpLogFields(record, name, error));
      return { ok: false, error: "tool execution failed" };
    }
  }

  // 5. interview_write (every action approval-gated in every mode — the
  //    approval policy resolves to "always", so this is proposal-path only;
  //    the direct branch stays for contract completeness).
  if (name === "interview_write") {
    const validated = validateLocalProposalInput("interview_write", writeArgs ?? {}, {
      pageJobId: record.pageJobId,
    });
    if (!validated.ok) {
      return { ok: false, error: `invalid input: ${validated.error}` };
    }
    const needsApproval = approvalPolicy === "always" || approvalPolicy === "conditional";
    if (needsApproval) {
      const writePreview = await previewInterviewWrite({ userId: record.userId, rawInput: validated.data, db, observedEntityState: conversationContext.observedEntityState });
      if (writePreview.noChanges) return okJson(noChangesPayload("interview_write", validated.data));
      const proposalInput = writePreview.input;
      try {
        const proposal = await createNativeOperationProposal(db, {
          userId: record.userId,
          conversationId: record.conversationId,
          turnKey: record.turnKey,
          toolName: "interview_write",
          validatedInput: proposalInput,
          inputHash: localProposalInputHash(proposalInput),
          material: {
            pageJobId: record.pageJobId,
            ...writeDerivedMaterial,
            ...(writePreview.fieldDiffs.length ? { awgFieldDiffs: writePreview.fieldDiffs } : {}),
          },
          agentRole: record.agentRole,
        });
        record.mintedProposalIds.add(proposal.id);
        return okJson(
          approvalRequiredPayload({
            tool: "interview_write",
            proposalId: proposal.id,
            approvalId: proposal.approvalId,
            expiresAt: proposal.expiresAt,
            summary: localProposalSummaryOf("interview_write", proposalInput),
          }),
        );
      } catch (error) {
        log.error("[native-mcp] interview_write proposal failed", nativeMcpLogFields(record, name, error));
        return { ok: false, error: "failed to create approval proposal" };
      }
    }
    try {
      const result = await executeInterviewWrite({
        userId: record.userId,
        rawInput: validated.data,
        pageJobId: record.pageJobId,
        timeZone: await getUserTimeZone(record.userId, db).catch(() => undefined),
        db,
        observedEntityState: conversationContext.observedEntityState,
      });
      await persistNativeObservedCaptures({
        db,
        userId: record.userId,
        conversationId: record.conversationId,
        contextRaw: owned.context ?? null,
        captures: observedEntityCapturesFromToolOutput("interview_write", validated.data, result),
      });
      return okJson(result);
    } catch (error) {
      log.error("[native-mcp] interview_write direct write failed", nativeMcpLogFields(record, name, error));
      return { ok: false, error: "tool execution failed" };
    }
  }

  // 7. Detached external writes (Notion create/append/update_record/delete, Feishu writes)
  if (isDetachedWriteTool(name)) {
    const spec = DETACHED_WRITE_SPECS[name];
    const parsed = spec.schema.safeParse(args ?? {});
    if (!parsed.success) {
      return {
        ok: false,
        error: `invalid input: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      };
    }
    // Live connection + capability check before persisting any proposal.
    const allowed = await isDetachedToolAllowed(record.userId, name, db);
    if (!allowed) {
      return { ok: false, error: "integration connection or capability unavailable" };
    }
    const inputHash = detachedWriteInputHash(parsed.data);
    const material = await detachedConnectionMaterial(record.userId, name, db);

    // Standard approval-gated detached external write: freeze proposal, zero remote call.
    try {
      const proposal = await createNativeOperationProposal(db, {
        userId: record.userId,
        conversationId: record.conversationId,
        turnKey: record.turnKey,
        toolName: name,
        validatedInput: parsed.data,
        inputHash,
        material,
        agentRole: record.agentRole,
      });
      record.mintedProposalIds.add(proposal.id);
      return okJson(
        approvalRequiredPayload({
          tool: name,
          proposalId: proposal.id,
          approvalId: proposal.approvalId,
          expiresAt: proposal.expiresAt,
          summary: spec.summaryOf(parsed.data),
        }),
      );
    } catch (error) {
      log.error("[native-mcp] detached proposal creation failed", nativeMcpLogFields(record, name, error));
      return { ok: false, error: "failed to create approval proposal" };
    }
  }

  return { ok: false, error: "tool unavailable" };
}
