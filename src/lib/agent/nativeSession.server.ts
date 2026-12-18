import "server-only";
import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import { AIBusinessError, classifyAIConnection } from "@/lib/ai/connections";
import { mintConnectionTicket } from "@/lib/ai/connection-tickets";
import {
  executeAIConnectionTextStream,
  fetchAccountRuntimeState,
  type AccountRuntimeState,
  type StreamExecutionDeps,
} from "@/lib/ai/streaming-execution";
import type { ConversationRequest } from "./conversationRequest";
import { parseConversationContext } from "./conversationContext";
import {
  markOperationProposalReceiptsDelivered,
  prepareNativeTurnTailDelivery,
} from "./nativeContextBuilder";
import type { OperationProposalReceipt } from "./operationProposal";
import type {
  AgentNativeSearchActionType,
  AgentNativeSearchSource,
} from "@/models/agent.model";
import type {
  ExplicitModelSelection,
  NativeChatEntry,
  NativeUnavailableDetails,
} from "./chatTypes";
import {
  isNativeBusinessWriteTool,
  mintNativeBusinessTicket,
  revokeNativeBusinessTicket,
  NATIVE_BUSINESS_MCP_TOKEN_ENV,
  NATIVE_BUSINESS_TOOLS_MAX,
} from "./nativeBusinessMcp.server";
import type { PermissionMode } from "./preferences";
import type { ToolGroupId } from "./toolGroups";
import type { AIMediaAttachment } from "@/lib/ai/media";
import type { TodayPlanWriteResult } from "@/lib/todayPlan/types";

type TodayPlanReceipt = Extract<TodayPlanWriteResult, { status: "ok" }>;

export const NATIVE_PATH = "NATIVE_CODEX_V1";
export const APP_PATH = "APP_ORCHESTRATED";
export const ACCOUNT_BUSINESS_MCP_PATH = "ACCOUNT_BUSINESS_MCP_V1";
export const LEGACY_NATIVE_ROLE_KEY = "legacy_single";

const unavailable = (details?: NativeUnavailableDetails) => new AIBusinessError("NATIVE_SESSION_UNAVAILABLE", "Native session is not available for this connection, model or runtime version", undefined, details);
const lost = () => new AIBusinessError("NATIVE_CONTEXT_LOST", "Native context was not restored. No message was resent. Explicitly restart native context to continue.");

// Native sessions accept any Codex CLI meeting the minimum baseline version
// (default 0.165.0) while relying on the runtime's startup `config/read`
// boundary check and fail-closed tool enforcement.
const DEFAULT_NATIVE_MIN_VERSION = "0.165.0";
const STRICT_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function isSemverAtLeast(version: string | null | undefined, minVersion: string): boolean {
  if (typeof version !== "string") return false;
  const a = STRICT_SEMVER_RE.exec(version);
  const b = STRICT_SEMVER_RE.exec(minVersion);
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(a[i]) - Number(b[i]);
    if (diff !== 0) return diff > 0;
  }
  return true;
}

function runtimeVerified(state: AccountRuntimeState, capability: NonNullable<AccountRuntimeState["nativeSession"]>) {
  return isSemverAtLeast(state.runtimeVersion, capability.minVersion ?? DEFAULT_NATIVE_MIN_VERSION);
}

// The native session may run a different binary than streaming/exec (each is
// selected per purpose): judge native readiness by the native binary's version.
function nativeView(state: AccountRuntimeState): AccountRuntimeState {
  const native = state.nativeSession;
  return native && native.runtimeVersion !== undefined ? { ...state, runtimeVersion: native.runtimeVersion } : state;
}

// Structured gate — every rejected caller learns WHICH condition failed,
// with the expected/actual values, so the UI can give actionable guidance
// instead of an opaque "unavailable".
export async function nativeReadinessReport(
  userId: string,
  connectionId: string,
  model: string,
  db = prisma,
): Promise<
  | { ok: true; connection: Awaited<ReturnType<typeof prisma.aIConnection.findFirst>>; runtimeVersion: string; configHash: string }
  | { ok: false; details: NativeUnavailableDetails }
> {
  const reject = (details: NativeUnavailableDetails) => ({ ok: false as const, details });
  const connection = await db.aIConnection.findFirst({ where: { id: connectionId, userId } });
  if (!connection || connection.archivedAt || connection.status !== "CONNECTED" || connection.backendKind !== "CODEX_RUNTIME" || connection.authType !== "ACCOUNT_LOGIN" || classifyAIConnection(connection) !== "ACCOUNT_LOGIN" || !connection.runtimeProfileRef) {
    return reject({ reason: "CONNECTION_INELIGIBLE", runtimeVersion: null, requiredVersion: null, model, models: null });
  }
  const state = nativeView(await fetchAccountRuntimeState({ backendKind: connection.backendKind, accountProvider: connection.provider }));
  const capability = state.nativeSession;
  if (!state.runtimeReady) {
    return reject({ reason: "RUNTIME_NOT_READY", runtimeVersion: state.runtimeVersion ?? null, requiredVersion: capability?.version ?? null, model, models: capability?.models ?? null });
  }
  if (!capability?.ready || !runtimeVerified(state, capability)) {
    return reject({ reason: "RUNTIME_VERSION_MISMATCH", runtimeVersion: state.runtimeVersion ?? null, requiredVersion: capability?.version ?? null, model, models: capability?.models ?? null, verifiedVersions: capability?.verifiedVersions ?? null });
  }
  if (!capability.models.includes(model)) {
    return reject({ reason: "MODEL_UNSUPPORTED", runtimeVersion: state.runtimeVersion ?? null, requiredVersion: capability.version, model, models: capability.models });
  }
  return { ok: true, connection, runtimeVersion: state.runtimeVersion!, configHash: capability.configHash };
}

export async function nativeReadiness(userId: string, connectionId: string, model: string, db = prisma) {
  const report = await nativeReadinessReport(userId, connectionId, model, db);
  if (!report.ok) throw unavailable(report.details);
  return { connection: report.connection!, runtimeVersion: report.runtimeVersion, configHash: report.configHash };
}

/**
 * Resolves the Codex pair a NEW native conversation would lock to. The native
 * entry must NOT reuse the generic chat lock — when the default assignment is
 * another provider that lock is never a Codex connection and creation can only
 * fail. Instead this picks the user's connected Codex account itself (the
 * draft's pick wins when it is a usable Codex connection), probes the same
 * gates nativeReadiness checks, and reports WHICH condition fails so the
 * picker can grey the entry with a reason instead of erroring on click.
 * Creation still re-validates through nativeReadiness inside
 * createChatConversationRecord.
 */
export async function resolveNativeChatEntry(
  userId: string,
  preferred?: ExplicitModelSelection | null,
  db = prisma,
): Promise<NativeChatEntry> {
  const connections = await db.aIConnection.findMany({
    where: {
      userId,
      backendKind: "CODEX_RUNTIME",
      authType: "ACCOUNT_LOGIN",
      archivedAt: null,
      status: "CONNECTED",
    },
    orderBy: { updatedAt: "desc" },
  });
  const usable = connections.filter(
    (c) => classifyAIConnection(c) === "ACCOUNT_LOGIN" && c.runtimeProfileRef,
  );
  const connection =
    (preferred?.connectionId
      ? usable.find((c) => c.id === preferred.connectionId)
      : undefined) ?? usable[0];
  const ineligible = { reason: "CONNECTION_INELIGIBLE", runtimeVersion: null, requiredVersion: null, model: null, models: null } as const;
  if (!connection) return { ok: false, details: ineligible };
  let state: AccountRuntimeState;
  try {
    state = nativeView(await fetchAccountRuntimeState({
      backendKind: connection.backendKind,
      accountProvider: connection.provider,
    }));
  } catch {
    // The runtime-state channel is unreachable (no desktop, backend down):
    // the honest verdict is NOT_READY, not a generic failure banner.
    return { ok: false, details: { ...ineligible, reason: "RUNTIME_NOT_READY" } };
  }
  const capability = state.nativeSession;
  if (!state.runtimeReady) {
    return { ok: false, details: { reason: "RUNTIME_NOT_READY", runtimeVersion: state.runtimeVersion ?? null, requiredVersion: capability?.version ?? null, model: null, models: capability?.models ?? null } };
  }
  if (!capability?.ready || !runtimeVerified(state, capability)) {
    return { ok: false, details: { reason: "RUNTIME_VERSION_MISMATCH", runtimeVersion: state.runtimeVersion ?? null, requiredVersion: capability?.version ?? null, model: null, models: capability?.models ?? null, verifiedVersions: capability?.verifiedVersions ?? null } };
  }
  const model =
    preferred?.model && capability.models.includes(preferred.model)
      ? preferred.model
      : capability.models[0];
  if (!model) {
    return { ok: false, details: { reason: "MODEL_UNSUPPORTED", runtimeVersion: state.runtimeVersion ?? null, requiredVersion: capability.version, model: preferred?.model ?? null, models: capability.models } };
  }
  return { ok: true, connectionId: connection.id, model, displayName: connection.displayName };
}

// Ownership includes the active request lease. A late stream cannot recreate
// a deleted/archived conversation or write after another request takes over.
function lease(request: ConversationRequest, unified = false) {
  return {
    id: request.conversationId,
    userId: request.userId,
    ...(unified ? {} : { executionPath: NATIVE_PATH }),
    archivedAt: null,
    activeRequestId: request.requestId,
    activeRequestExpiresAt: { gt: new Date() },
  };
}

export async function beginNativeTurn(
  request: ConversationRequest,
  db: PrismaClient = prisma,
  options?: {
    roleKey?: string;
    unified?: boolean;
    connectionId?: string;
    model?: string;
  },
) {
  const roleKey = options?.roleKey ?? LEGACY_NATIVE_ROLE_KEY;
  const unified = options?.unified === true;
  return db.$transaction(async tx => {
    const row = await tx.chatConversation.findFirst({ where: lease(request, unified) });
    if (!row) throw lost();
    const binding = await tx.nativeConversationBinding.findUnique({
      where: { conversationId_roleKey: { conversationId: request.conversationId, roleKey } },
    });
    if (unified) {
      if (binding) {
        if (binding.initializationState === "IN_FLIGHT") throw lost();
        const expectedConn = options?.connectionId ?? binding.connectionId;
        const expectedModel = options?.model ?? binding.model;
        if (binding.userId !== request.userId || binding.connectionId !== expectedConn || binding.model !== expectedModel) {
          throw lost();
        }
        await tx.nativeConversationBinding.update({
          where: { id: binding.id },
          data: { initializationState: "IN_FLIGHT" },
        });
        return binding;
      }
      return null;
    }
    if (row.nativeInitializationState === "IN_FLIGHT") throw lost();
    if (binding) {
      if (binding.userId !== request.userId || binding.connectionId !== row.resolvedConnectionId || binding.model !== row.resolvedModel) throw lost();
      await tx.chatConversation.updateMany({ where: lease(request, false), data: { nativeInitializationState: "IN_FLIGHT", updatedAt: row.updatedAt } });
      await tx.nativeConversationBinding.update({ where: { id: binding.id }, data: { initializationState: "IN_FLIGHT" } });
      return binding;
    }
    if (row.nativeInitializationState !== "NEVER_ATTEMPTED") throw lost();
    const result = await tx.chatConversation.updateMany({ where: { ...lease(request, false), nativeInitializationState: "NEVER_ATTEMPTED" }, data: { nativeInitializationState: "IN_FLIGHT", updatedAt: row.updatedAt } });
    if (result.count !== 1) throw lost();
    return null;
  });
}

type SessionEvent = { type: "native-session"; threadId: string; resumed: boolean; runtimeVersion: string; runtimeProfileRef: string; configHash: string };
export type NativeSessionSearchPayload = {
  status: "started" | "completed";
  actionType: AgentNativeSearchActionType;
  query: string;
  queries: string[];
  pattern?: string;
  sources: AgentNativeSearchSource[];
};
export type NativeSessionToolPayload = {
  tool: string;
  status: "running" | "completed" | "failed" | "approval_required" | "queued";
  argumentsSummary?: string;
  resultSummary?: string;
  proposalId?: string;
  approvalId?: string;
  taskId?: string;
  expiresAt?: string;
  todayPlanReceipt?: TodayPlanReceipt;
};
export type NativeSessionNeutralEvent = {
  type: "native-event";
  version: 1;
  kind: "search" | "tool_call" | "tool_result";
  conversationId: string;
  nativeSessionId: string;
  nativeTurnId: string | null;
  itemId: string;
  occurredAt: string;
  payload: NativeSessionSearchPayload | NativeSessionToolPayload;
};

const VALID_SEARCH_ACTIONS = new Set<AgentNativeSearchActionType>(["search", "open_page", "find_in_page", "other"]);

function boundedString(value: unknown, maxChars: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > maxChars ? trimmed.slice(0, maxChars) : trimmed;
}

function sanitizeHttpSourceUrl(value: unknown): { url: string; host?: string } | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username !== "" || parsed.password !== "") return null;
    return { url: parsed.href, ...(parsed.hostname ? { host: parsed.hostname } : {}) };
  } catch {
    return null;
  }
}

export function normalizeNativeSearchEvent(
  raw: unknown,
  expected: { conversationId: string; nativeSessionId: string },
): NativeSessionNeutralEvent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const event = raw as Record<string, unknown>;
  if (event.type !== "native-event" || event.version !== 1 || event.kind !== "search") return null;
  if (event.nativeSessionId !== expected.nativeSessionId) return null;
  const nativeTurnId =
    event.nativeTurnId === null || event.nativeTurnId === undefined
      ? null
      : typeof event.nativeTurnId === "string" && event.nativeTurnId.length <= 256
        ? event.nativeTurnId
        : undefined;
  if (nativeTurnId === undefined) return null;
  const itemId = boundedString(event.itemId, 256);
  if (!itemId) return null;
  const occurredAt = boundedString(event.occurredAt, 64) ?? new Date().toISOString();
  const rawPayload = event.payload;
  if (!rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) return null;
  const p = rawPayload as Record<string, unknown>;
  if (p.status !== "started" && p.status !== "completed") return null;
  if (typeof p.actionType !== "string" || !VALID_SEARCH_ACTIONS.has(p.actionType as AgentNativeSearchActionType)) return null;
  const actionType = p.actionType as AgentNativeSearchActionType;
  const query = boundedString(p.query, 300) ?? "";
  const queries: string[] = [];
  const seenQueries = new Set<string>();
  if (Array.isArray(p.queries)) {
    for (const q of p.queries) {
      const clipped = boundedString(q, 300);
      if (!clipped || seenQueries.has(clipped) || queries.length >= 12) continue;
      seenQueries.add(clipped);
      queries.push(clipped);
    }
  }
  const pattern = boundedString(p.pattern, 200) ?? undefined;
  const sources: AgentNativeSearchSource[] = [];
  const seenUrls = new Set<string>();
  if (Array.isArray(p.sources)) {
    for (const entry of p.sources) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const item = entry as Record<string, unknown>;
      const safe = sanitizeHttpSourceUrl(item.url);
      if (!safe || seenUrls.has(safe.url) || sources.length >= 20) continue;
      seenUrls.add(safe.url);
      const title = boundedString(item.title, 200) ?? undefined;
      sources.push({
        url: safe.url,
        ...(safe.host ? { host: safe.host } : {}),
        ...(title ? { title } : {}),
      });
    }
  }
  return {
    type: "native-event",
    version: 1,
    kind: "search",
    conversationId: expected.conversationId,
    nativeSessionId: expected.nativeSessionId,
    nativeTurnId,
    itemId,
    occurredAt,
    payload: {
      status: p.status,
      actionType,
      query,
      queries,
      ...(pattern ? { pattern } : {}),
      sources,
    },
  };
}

export function normalizeNativeToolEvent(
  raw: unknown,
  expected: {
    conversationId: string;
    nativeSessionId: string;
    allowedTools: readonly string[];
    /** Proposal IDs genuinely minted during this turn — prevents untrusted tool text from spoofing approval cards. */
    mintedProposalIds?: ReadonlySet<string>;
    todayPlanReceipts?: Map<string, TodayPlanReceipt>;
  },
): NativeSessionNeutralEvent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const event = raw as Record<string, unknown>;
  if (event.type !== "native-event" || event.version !== 1 || (event.kind !== "tool_call" && event.kind !== "tool_result")) return null;
  if (event.nativeSessionId !== expected.nativeSessionId) return null;
  const nativeTurnId =
    event.nativeTurnId === null || event.nativeTurnId === undefined
      ? null
      : typeof event.nativeTurnId === "string" && event.nativeTurnId.length <= 256
        ? event.nativeTurnId
        : undefined;
  if (nativeTurnId === undefined) return null;
  const itemId = boundedString(event.itemId, 256);
  if (!itemId) return null;
  const occurredAt = boundedString(event.occurredAt, 64) ?? new Date().toISOString();
  const rawPayload = event.payload;
  if (!rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) return null;
  const p = rawPayload as Record<string, unknown>;
  const tool = boundedString(p.tool, 64);
  if (!tool || !expected.allowedTools.includes(tool)) return null;
  if (p.status !== "running" && p.status !== "completed" && p.status !== "failed") return null;
  const argumentsSummary = boundedString(p.argumentsSummary, 2100) ?? undefined;
  const resultSummary = boundedString(p.resultSummary, 2100) ?? undefined;

  let status: NativeSessionToolPayload["status"] = p.status;
  let proposalId: string | undefined;
  let approvalId: string | undefined;
  let taskId: string | undefined;
  let expiresAt: string | undefined;
  let todayPlanReceipt: TodayPlanReceipt | undefined;

  if (
    event.kind === "tool_result" &&
    p.status === "completed" &&
    resultSummary &&
    isNativeBusinessWriteTool(tool)
  ) {
    try {
      const parsed = JSON.parse(resultSummary) as Record<string, unknown>;
      if (tool === "today_plan" && typeof parsed?.operationId === "string") {
        todayPlanReceipt = expected.todayPlanReceipts?.get(parsed.operationId);
        if (todayPlanReceipt) expected.todayPlanReceipts?.delete(parsed.operationId);
      }
      const candidateProposalId = boundedString(parsed?.proposalId, 128);
      const mintedOk =
        candidateProposalId !== null &&
        (expected.mintedProposalIds === undefined ||
          expected.mintedProposalIds.has(candidateProposalId));
      if (
        mintedOk &&
        parsed?.saved === false &&
        parsed?.tool === tool &&
        (parsed?.status === "approval_required" || parsed?.status === "queued")
      ) {
        status = parsed.status;
        proposalId = candidateProposalId;
        approvalId = boundedString(parsed.approvalId, 128) ?? undefined;
        taskId = boundedString(parsed.taskId, 128) ?? undefined;
        expiresAt = boundedString(parsed.expiresAt, 64) ?? undefined;
      }
    } catch {
      // Plain text or truncated output — stays as regular tool_result.
    }
  }

  return {
    type: "native-event",
    version: 1,
    kind: event.kind,
    conversationId: expected.conversationId,
    nativeSessionId: expected.nativeSessionId,
    nativeTurnId,
    itemId,
    occurredAt,
    payload: {
      tool,
      status,
      ...(argumentsSummary ? { argumentsSummary } : {}),
      ...(resultSummary ? { resultSummary } : {}),
      ...(proposalId ? { proposalId } : {}),
      ...(approvalId ? { approvalId } : {}),
      ...(taskId ? { taskId } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      ...(todayPlanReceipt ? { todayPlanReceipt } : {}),
    },
  };
}

// A vendor may omit or truncate its tool output. The backend ticket still
// owns the committed receipts and can publish any that lacked a matching frame.
function* remainingTodayPlanReceipts(
  receipts: Map<string, TodayPlanReceipt>,
  conversationId: string,
  nativeSessionId: string,
  nativeTurnId: string | null,
): Generator<NativeSessionNeutralEvent> {
  for (const [operationId, todayPlanReceipt] of receipts) {
    receipts.delete(operationId);
    yield {
      type: "native-event",
      version: 1,
      kind: "tool_result",
      conversationId,
      nativeSessionId,
      nativeTurnId,
      itemId: `today-plan-receipt-${operationId}`,
      occurredAt: new Date().toISOString(),
      payload: { tool: "today_plan", status: "completed", todayPlanReceipt },
    };
  }
}

export async function saveNativeBinding(
  request: ConversationRequest,
  event: SessionEvent,
  input: {
    connectionId: string;
    model: string;
    promptHash: string;
    roleKey?: string;
    unified?: boolean;
    lastSyncedMessageId?: string | null;
  },
  db: PrismaClient = prisma,
) {
  const roleKey = input.roleKey ?? LEGACY_NATIVE_ROLE_KEY;
  const unified = input.unified === true;
  await db.$transaction(async tx => {
    const row = await tx.chatConversation.findFirst({ where: lease(request, unified) });
    if (!row) throw lost();
    if (!unified && (row.resolvedConnectionId !== input.connectionId || row.resolvedModel !== input.model)) throw lost();
    const data = {
      userId: request.userId,
      connectionId: input.connectionId,
      model: input.model,
      threadId: event.threadId,
      runtimeVersion: event.runtimeVersion,
      runtimeProfileRef: event.runtimeProfileRef,
      configHash: event.configHash,
      promptHash: input.promptHash,
      initializationState: "READY",
      ...(input.lastSyncedMessageId !== undefined ? { lastSyncedMessageId: input.lastSyncedMessageId } : {}),
    };
    const previous = await tx.nativeConversationBinding.findUnique({
      where: { conversationId_roleKey: { conversationId: request.conversationId, roleKey } },
    });
    if (previous && previous.threadId !== event.threadId) throw lost();
    await tx.nativeConversationBinding.upsert({
      where: { conversationId_roleKey: { conversationId: request.conversationId, roleKey } },
      create: { conversationId: request.conversationId, roleKey, ...data },
      update: data,
    });
  });
}

export async function restartNativeContext(
  userId: string,
  conversationId: string,
  db: PrismaClient = prisma,
  roleKey?: string,
) {
  await db.$transaction(async tx => {
    const row = await tx.chatConversation.findFirst({ where: { id: conversationId, userId, archivedAt: null } });
    if (!row || (row.activeRequestId && (!row.activeRequestExpiresAt || row.activeRequestExpiresAt > new Date()))) throw lost();
    if (!roleKey && row.executionPath !== NATIVE_PATH && row.chatMode !== "UNIFIED") throw lost();
    const changed = await tx.chatConversation.updateMany({
      where: { id: conversationId, userId, archivedAt: null, activeRequestId: row.activeRequestId, revision: row.revision },
      data: {
        activeRequestId: null,
        activeRequestExpiresAt: null,
        ...(row.executionPath === NATIVE_PATH ? { nativeInitializationState: "NEVER_ATTEMPTED" } : {}),
        revision: { increment: 1 },
      },
    });
    if (changed.count !== 1) throw lost();
    await tx.nativeConversationBinding.deleteMany({
      where: { conversationId, userId, ...(roleKey ? { roleKey } : {}) },
    });
  });
}

type NativeTextEvent =
  | { type: "text-delta"; delta: string }
  | { type: "completed"; text: string }
  | SessionEvent
  | NativeSessionNeutralEvent;
// Loopback check on the backend's own origin before a bearer ticket is ever
// attached to an MCP endpoint URL. Codex connects over streamable_http from
// the same host; anything else would carry the ticket off-box.
function loopbackOrigin(value: string | undefined): string | null {
  if (typeof value !== "string" || value.length > 256) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:") return null;
    if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsed.hostname)) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function nativeBusinessWireDescriptor(origin: string, ticket: {
  token: string;
  allowedTools: readonly string[];
  unlockableTools: readonly string[];
}) {
  return {
    url: `${origin}/api/internal/native-business-mcp`,
    bearerTokenEnvVar: NATIVE_BUSINESS_MCP_TOKEN_ENV,
    token: ticket.token,
    allowedTools: [...ticket.allowedTools],
    unlockableTools: [...ticket.unlockableTools],
  };
}

function detailsWithConnectionDisplayName(details: unknown, displayName: string | undefined): unknown {
  const safeDisplayName = typeof displayName === "string" ? displayName.trim().slice(0, 160) : "";
  if (!safeDisplayName) return details;
  if (details && typeof details === "object" && !Array.isArray(details)) {
    const record = details as Record<string, unknown>;
    return record.connectionDisplayName
      ? details
      : { ...record, connectionDisplayName: safeDisplayName };
  }
  return {
    connectionDisplayName: safeDisplayName,
    ...(details !== undefined ? { causeDetails: details } : {}),
  };
}

export async function* executeNativeTurn(input: {
  request: ConversationRequest;
  connectionId: string;
  model: string;
  prompt: string;
  /** Step-4 1B: admission-validated image items for this turn, if any. */
  images?: { type: "image"; url: string }[];
  instructions: string;
  signal: AbortSignal;
  origin?: string;
  allowedBusinessTools?: readonly string[];
  unlockableBusinessTools?: readonly string[];
  unlockedToolGroups?: readonly ToolGroupId[];
  permissionMode?: PermissionMode;
  agentRole?: string | null;
  voca?: boolean;
  turnKey?: string;
  freshNativeFull?: boolean;
  canonicalJobs?: boolean;
  pageJobId?: string | null;
  pageResumeId?: string | null;
  taskExtraTools?: readonly string[] | null;
  pastConversationsSearchEnabled?: boolean;
  longTermMemoryEnabled?: boolean;
  /** D08 unified per-role native binding support. */
  roleKey?: string;
  unified?: boolean;
  stepId?: string | null;
  forceTodayPlanSuggestOnly?: boolean;
  lastSyncedMessageId?: string | null;
  tailCanBeInjected?: boolean;
}): AsyncGenerator<NativeTextEvent> {
  const { request, connectionId, model, prompt: basePrompt, instructions, signal } = input;
  const roleKey = input.roleKey ?? (input.unified && input.agentRole ? input.agentRole : LEGACY_NATIVE_ROLE_KEY);
  const unified = input.unified === true;
  const readiness = await nativeReadiness(request.userId, connectionId, model);
  let prompt = basePrompt;
  const conversation = await prisma.chatConversation.findFirst({
    where: { id: request.conversationId, userId: request.userId },
    select: { context: true },
  }).catch(() => null);
  const conversationContext = parseConversationContext(conversation?.context);
  const tailDelivery = input.tailCanBeInjected === false
    ? null
    : await prepareNativeTurnTailDelivery({
        userId: request.userId,
        conversationId: request.conversationId,
        conversationContext,
        path: "codex",
        db: prisma,
      }).catch(() => null);
  if (tailDelivery?.block) prompt = `${basePrompt}\n\n${tailDelivery.block}`;
  const base = process.env.VOCATRYA_DESKTOP_EXEC_URL;
  const token = process.env.VOCATRYA_DESKTOP_INTERNAL_TOKEN;
  if (!base || !token) throw unavailable();
  const binding = await beginNativeTurn(request, prisma, {
    roleKey,
    unified,
    connectionId,
    model,
  });
  if (binding && (binding.runtimeVersion !== readiness.runtimeVersion || binding.configHash !== readiness.configHash || binding.runtimeProfileRef !== readiness.connection.runtimeProfileRef)) throw lost();
  const promptHash = createHash("sha256").update(instructions).digest("hex");
  // 0.169.0 accepts a resume override but the real wire retains the old
  // developer instructions. Require explicit replacement instead of lying
  // about immediate preference updates or silently dropping native history.
  if (binding && binding.promptHash !== promptHash) throw lost();
  // Per-turn business bridge: the ticket binds this exact request and is
  // revoked in the finally below — end, error and cancel all invalidate it.
  const allowedTools = [...(input.allowedBusinessTools ?? [])].slice(0, NATIVE_BUSINESS_TOOLS_MAX);
  const origin = loopbackOrigin(input.origin);
  if (!origin || allowedTools.length === 0) throw unavailable();
  const businessTicket = mintNativeBusinessTicket({
    userId: request.userId,
    conversationId: request.conversationId,
    requestId: request.requestId,
    allowedTools,
    unlockableTools: input.unlockableBusinessTools,
    unlockedToolGroups: input.unlockedToolGroups,
    permissionMode: input.permissionMode,
    agentRole: input.agentRole,
    voca: input.voca,
    turnKey: input.turnKey,
    freshNativeFull: input.freshNativeFull,
    canonicalJobs: input.canonicalJobs,
    connectionId,
    model,
    provider: readiness.connection.provider,
    pageJobId: input.pageJobId,
    pageResumeId: input.pageResumeId,
    taskExtraTools: input.taskExtraTools,
    pastConversationsSearchEnabled: input.pastConversationsSearchEnabled,
    longTermMemoryEnabled: input.longTermMemoryEnabled,
    stepId: input.stepId,
    unified,
    forceTodayPlanSuggestOnly: input.forceTodayPlanSuggestOnly,
  });
  const ticket = mintConnectionTicket({ userId: request.userId, operation: "executeText", backendKind: "CODEX_RUNTIME", connectionId });
  let response: Response;
  try {
    response = await fetch(`${base}/internal/ai-connections/native-session-stream`, { method: "POST", signal,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ ticket: ticket.ticket, connectionId, model, prompt, instructions, permissionScope: "NATIVE_SESSION_V1",
        ...(input.images?.length ? { images: input.images } : {}),
        nativeSession: { conversationId: request.conversationId, requestId: request.requestId, turnKey: input.turnKey ?? request.requestId, executionPath: NATIVE_PATH, threadId: binding?.threadId ?? null,
          ...(binding ? { runtimeVersion: binding.runtimeVersion, runtimeProfileRef: binding.runtimeProfileRef, configHash: binding.configHash } : {}) },
        nativeBusinessMcp: nativeBusinessWireDescriptor(origin, businessTicket) }),
    });
  } catch (error) {
    revokeNativeBusinessTicket(businessTicket.token);
    throw error;
  }
  if (!response.ok || !response.body) {
    revokeNativeBusinessTicket(businessTicket.token);
    if (response.status === 413) {
      const failure = await response.json().catch(() => null);
      if (failure?.code === "NATIVE_INSTRUCTIONS_TOO_LONG") {
        throw new AIBusinessError("NATIVE_INSTRUCTIONS_TOO_LONG", "Native session instructions exceed the desktop limit");
      }
    }
    throw unavailable();
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let sawSession = false;
  let currentThreadId: string | null = binding?.threadId ?? null;
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      if (pending.length > 512 * 1024) throw lost();
      let index;
      while ((index = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, index); pending = pending.slice(index + 1);
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.type === "error") {
          if (event.code === "REAUTH_REQUIRED") throw new AIBusinessError("REAUTH_REQUIRED", "Sign in again");
          if (event.code === "NATIVE_IMAGE_INPUT_INVALID") throw new AIBusinessError("NATIVE_IMAGE_INPUT_INVALID", "The image input was rejected by the native boundary");
          if (["NATIVE_RESUME_FAILED", "NATIVE_IDENTITY_MISMATCH"].includes(event.code)) throw lost();
          throw unavailable();
        }
        if (event.type === "native-session") {
          if (sawSession || typeof event.threadId !== "string" || !/^[a-zA-Z0-9_-]{1,256}$/.test(event.threadId) || event.runtimeVersion !== readiness.runtimeVersion ||
            event.runtimeProfileRef !== readiness.connection.runtimeProfileRef || event.configHash !== readiness.configHash || (binding && event.threadId !== binding.threadId)) throw lost();
          await saveNativeBinding(request, event, {
            connectionId,
            model,
            promptHash,
            roleKey,
            unified,
            lastSyncedMessageId: input.lastSyncedMessageId,
          });
          currentThreadId = event.threadId;
          sawSession = true;
          yield event;
        } else if (event.type === "native-event" && sawSession && currentThreadId) {
          const normalized = event.kind === "search"
            ? normalizeNativeSearchEvent(event, {
                conversationId: request.conversationId,
                nativeSessionId: currentThreadId,
              })
            : normalizeNativeToolEvent(event, {
                conversationId: request.conversationId,
                nativeSessionId: currentThreadId,
                allowedTools: businessTicket.allowedTools,
                mintedProposalIds: businessTicket.mintedProposalIds,
                todayPlanReceipts: businessTicket.todayPlanReceipts,
              });
          if (!normalized) throw lost();
          yield normalized;
        } else if (event.type === "text-delta" && sawSession && typeof event.delta === "string") yield event;
        else if (event.type === "completed" && sawSession && currentThreadId && typeof event.text === "string") {
          yield* remainingTodayPlanReceipts(businessTicket.todayPlanReceipts, request.conversationId, currentThreadId, null);
          // AWR-S3: the native persistent turn advanced to completion with
          // this exact tail in its submitted prompt. Mark only here; stream
          // loss, aborts and pre-completion errors leave receipts resendable.
          if (tailDelivery?.proposalReceipts.length) {
            await markOperationProposalReceiptsDelivered({
              userId: request.userId,
              conversationId: request.conversationId,
              path: "codex",
              receipts: tailDelivery.proposalReceipts,
              db: prisma,
            }).catch(() => false);
          }
          yield event;
          return;
        }
        else throw lost();
      }
    }
    if (signal.aborted) throw new DOMException("Stopped", "AbortError");
    throw lost();
  } catch (error) {
    if (!signal.aborted && sawSession && currentThreadId) {
      yield* remainingTodayPlanReceipts(businessTicket.todayPlanReceipts, request.conversationId, currentThreadId, null);
    }
    throw error;
  } finally {
    revokeNativeBusinessTicket(businessTicket.token);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

type AccountBusinessTurnEvent =
  | { type: "text-delta"; delta: string }
  | { type: "completed"; text: string }
  | NativeSessionNeutralEvent;

function businessTurnSessionId(requestId: string, stepId?: string | null): string {
  const basis = `turn-${stepId ?? requestId}`;
  const cleaned = basis.replace(/[^A-Za-z0-9._:-]/g, "-").slice(0, 180);
  return /^[A-Za-z0-9]/.test(cleaned) ? cleaned : `turn-${cleaned}`;
}

/**
 * Executes one foreground turn through a non-Codex account CLI's single-turn
 * controlled vocatrya_business MCP channel. Unlike Codex there is no durable
 * vendor thread: the caller sends a complete serialized transcript prompt, and
 * this function owns only the per-turn ticket lifecycle plus cross-turn event
 * validation. The ticket is revoked on completion, error, cancellation, or
 * early consumer close.
 */
export async function* executeAccountBusinessTurn(input: {
  request: ConversationRequest;
  connectionId: string;
  provider: string;
  connectionDisplayName?: string;
  model: string;
  prompt: string;
  attachments?: AIMediaAttachment[];
  signal: AbortSignal;
  origin?: string;
  allowedBusinessTools?: readonly string[];
  unlockableBusinessTools?: readonly string[];
  unlockedToolGroups?: readonly ToolGroupId[];
  permissionMode?: PermissionMode;
  agentRole?: string | null;
  voca?: boolean;
  turnKey?: string;
  freshNativeFull?: boolean;
  canonicalJobs?: boolean;
  pageJobId?: string | null;
  pageResumeId?: string | null;
  taskExtraTools?: readonly string[] | null;
  pastConversationsSearchEnabled?: boolean;
  longTermMemoryEnabled?: boolean;
  unified?: boolean;
  stepId?: string | null;
  forceTodayPlanSuggestOnly?: boolean;
  /** Receipts already embedded in `prompt`; marked only after a completed
   * single-turn response, never when the request errors or is aborted. */
  proposalReceipts?: readonly OperationProposalReceipt[];
  deps?: StreamExecutionDeps;
}): AsyncGenerator<AccountBusinessTurnEvent> {
  const { request, connectionId, model, prompt, signal } = input;
  const allowedTools = [...(input.allowedBusinessTools ?? [])].slice(0, NATIVE_BUSINESS_TOOLS_MAX);
  const origin = loopbackOrigin(input.origin);
  if (!origin || allowedTools.length === 0) {
    throw new AIBusinessError(
      "PERMISSION_BOUNDARY_NOT_READY",
      "The single-turn business bridge surface is not ready",
    );
  }
  const turnKey = input.turnKey ?? request.requestId;
  const sessionId = businessTurnSessionId(request.requestId, input.stepId);
  const businessTicket = mintNativeBusinessTicket({
    userId: request.userId,
    conversationId: request.conversationId,
    requestId: request.requestId,
    allowedTools,
    unlockableTools: input.unlockableBusinessTools,
    unlockedToolGroups: input.unlockedToolGroups,
    permissionMode: input.permissionMode,
    agentRole: input.agentRole,
    voca: input.voca,
    turnKey,
    freshNativeFull: input.freshNativeFull,
    canonicalJobs: input.canonicalJobs,
    connectionId,
    model,
    provider: input.provider,
    pageJobId: input.pageJobId,
    pageResumeId: input.pageResumeId,
    taskExtraTools: input.taskExtraTools,
    pastConversationsSearchEnabled: input.pastConversationsSearchEnabled,
    longTermMemoryEnabled: input.longTermMemoryEnabled,
    stepId: input.stepId,
    unified: input.unified,
    forceTodayPlanSuggestOnly: input.forceTodayPlanSuggestOnly,
  });
  if (businessTicket.allowedTools.length === 0) {
    revokeNativeBusinessTicket(businessTicket.token);
    throw new AIBusinessError(
      "PERMISSION_BOUNDARY_NOT_READY",
      "The single-turn business bridge has no visible tools for this role surface",
    );
  }

  let proposalReceiptsMarked = false;
  try {
    const events = executeAIConnectionTextStream({
      userId: request.userId,
      connectionId,
      model,
      prompt,
      nativeBusinessMcp: nativeBusinessWireDescriptor(origin, businessTicket),
      businessTurn: {
        conversationId: request.conversationId,
        turnKey,
        sessionId,
      },
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      signal,
    }, input.deps);

    for await (const event of events) {
      if (event.type === "text-delta") {
        yield event;
        continue;
      }
      if (event.type === "completed") {
        yield* remainingTodayPlanReceipts(businessTicket.todayPlanReceipts, request.conversationId, sessionId, turnKey);
        // AWR-S3: this single-turn CLI request has both carried the receipt
        // tail and advanced to its terminal completion event. Errors/aborts
        // before this point deliberately leave the batch unmarked.
        if (!proposalReceiptsMarked && input.proposalReceipts?.length) {
          proposalReceiptsMarked = true;
          await markOperationProposalReceiptsDelivered({
            userId: request.userId,
            conversationId: request.conversationId,
            path: "codex",
            receipts: input.proposalReceipts,
            db: prisma,
          }).catch(() => false);
        }
        yield { type: "completed", text: event.text ?? "" };
        continue;
      }
      if (event.type !== "native-event") continue;
      if (
        event.conversationId !== request.conversationId ||
        event.nativeSessionId !== sessionId ||
        event.nativeTurnId !== turnKey
      ) {
        throw new AIBusinessError(
          "TOOL_BRIDGE_UNAVAILABLE",
          "The business bridge emitted cross-turn or mismatched tool evidence",
        );
      }
      const normalized = normalizeNativeToolEvent(event, {
        conversationId: request.conversationId,
        nativeSessionId: sessionId,
        allowedTools: businessTicket.allowedTools,
        mintedProposalIds: businessTicket.mintedProposalIds,
        todayPlanReceipts: businessTicket.todayPlanReceipts,
      });
      if (!normalized) {
        throw new AIBusinessError(
          "TOOL_BRIDGE_UNAVAILABLE",
          "The business bridge emitted invalid tool evidence",
        );
      }
      yield normalized;
    }
  } catch (error) {
    if (!signal.aborted) {
      yield* remainingTodayPlanReceipts(businessTicket.todayPlanReceipts, request.conversationId, sessionId, turnKey);
    }
    if (error instanceof AIBusinessError) {
      throw new AIBusinessError(
        error.code,
        error.message,
        error.receipt,
        detailsWithConnectionDisplayName(error.details, input.connectionDisplayName),
      );
    }
    throw error;
  } finally {
    revokeNativeBusinessTicket(businessTicket.token);
  }
}
