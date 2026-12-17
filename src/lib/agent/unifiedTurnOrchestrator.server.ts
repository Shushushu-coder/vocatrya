import "server-only";
import {
  createUIMessageStream,
  createUIMessageStreamResponse,
  generateId,
  isToolUIPart,
  readUIMessageStream,
  type UIMessage,
  type UIMessageChunk,
  type UIMessageStreamWriter,
} from "ai";
import { NextResponse, type NextRequest } from "next/server";
import prisma from "@/lib/db";
import { LOCALE_COOKIE_NAME, normalizeLocale } from "@/i18n";
import { APP_CONSTANTS } from "@/lib/constants";
import { AIBusinessError } from "@/lib/ai/connections";
import { getUserTimeZone } from "@/lib/userSettings/timeZone.server";
import { log } from "@/lib/telemetry";
import {
  normalizeAgentRole,
  type AgentRole,
} from "./agentRoles";
import {
  blockingPendingApprovals,
  cancelConversationRequest,
  finishConversationRequest,
  type ConversationRequest,
} from "./conversationRequest";
import { conversationCommitStream } from "./conversationStream";
import { stubConsumedPastes } from "./paste";
import {
  pageContextFromConversation,
  parseConversationContext,
  type AgentConversationContextV1,
} from "./conversationContext";
import { mergeToolGroupIds } from "./toolGroups";
import {
  buildAgentChatSystemPrompt,
} from "./prompt";
import {
  permissionInstructions,
  personalInstructionsBlock,
  type PermissionMode,
} from "./preferences";
import { buildResumeEvidencePromptAddendum } from "./skills/resumeEvidence/session";
import {
  currentUserExceedsContextBudget,
  resolveCareerDialogueBudgets,
  type CareerDialogueContextSize,
} from "./contextBudget";
import {
  AGENT_CONTEXT_USAGE_PART_TYPE,
  type AgentContextUsage,
} from "./contextUsage";
import { loadConversationSummaryStatus } from "./conversationSummaryStore";
import { scheduleCareerDialogueSummary } from "./conversationSummaryScheduler";
import { resolveVerifiedBusinessAnchors } from "./businessAnchors.server";
import {
  managedMemoryBlockForConversation,
  nativeMemoryBlockForConversation,
} from "./longTermMemory.server";
import { scheduleLongTermMemoryExtraction } from "./longTermMemoryExtractor.server";
import {
  prepareCareerDialogueTurn,
  runCareerDialogueTurn,
} from "./careerDialogueTurn";
import {
  ACCOUNT_BUSINESS_MCP_PATH,
  APP_PATH,
  executeAccountBusinessTurn,
  executeNativeTurn,
  LEGACY_NATIVE_ROLE_KEY,
  NATIVE_PATH,
} from "./nativeSession.server";
import {
  buildNativeModelMessages,
  buildNativeSystemPrompt,
  prepareNativeTurnTailDelivery,
} from "./nativeContextBuilder";
import { resolveTurnExecutionPlan } from "./turnExecutionPlan";
import {
  AGENT_NATIVE_SEARCH_PART_TYPE,
  AGENT_NATIVE_TOOL_PART_TYPE,
  isAgentImagePart,
  isAgentMediaPart,
  isAgentNativeToolPart,
  type AgentNativeSearchPartData,
  type AgentNativeToolPartData,
} from "@/models/agent.model";
import { agentImagePlaceholder, agentMediaPlaceholder } from "./agentImages";
import {
  agentErrorEnvelope,
  formatAgentStreamError,
  turnKeyForConversationRequest,
} from "./errors";
import type { TaskSessionContext } from "./task/agentTaskBootstrap";
import { scheduleTaskHandoff } from "./task/agentTaskHandoffTrigger";
import {
  AGENT_UNIFIED_STATUS_PART_TYPE,
  markStoppedAssistantMessages,
  readMessageAgentRole,
  readMessageMetadata,
  roleAttributionTag,
  type AgentUnifiedStatusData,
  type StepHandoffPayload,
  type UnifiedMessageMetadata,
} from "./unifiedChatTypes";
import {
  buildStepHandoffPayload,
  formatStepHandoffInstruction,
} from "./unifiedRouter";
import {
  precheckUnifiedPlanSteps,
  type ResolvedUnifiedStepTarget,
  type UnifiedStepRole,
} from "./unifiedModelResolver.server";

function lastUserTextOf(messages: UIMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role !== "user") continue;
    return (messages[i].parts ?? [])
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("\n")
      .trim();
  }
  return "";
}

function createStepCaptureWriter(
  downstream: UIMessageStreamWriter,
  chunks: UIMessageChunk[],
): UIMessageStreamWriter {
  return {
    write(part) {
      chunks.push(part);
      downstream.write(part);
    },
    merge(stream) {
      downstream.merge(
        stream.pipeThrough(
          new TransformStream<UIMessageChunk, UIMessageChunk>({
            transform(chunk, controller) {
              chunks.push(chunk);
              controller.enqueue(chunk);
            },
          }),
        ),
      );
    },
    onError: downstream.onError,
  };
}

async function assembleStepMessage(
  chunks: UIMessageChunk[],
  fallbackId: string,
  fallbackMetadata: UnifiedMessageMetadata,
): Promise<UIMessage> {
  let assembled: UIMessage | null = null;
  if (chunks.length > 0) {
    try {
      const chunkStream = new ReadableStream<UIMessageChunk>({
        start(controller) {
          for (const chunk of chunks) {
            controller.enqueue(chunk);
          }
          controller.close();
        },
      });
      for await (const msg of readUIMessageStream({ stream: chunkStream })) {
        assembled = msg;
      }
    } catch {
      assembled = null;
    }
  }
  if (assembled) {
    return {
      ...assembled,
      id: assembled.id || fallbackId,
      role: "assistant",
      metadata: {
        ...fallbackMetadata,
        ...(readMessageMetadata(assembled) ?? {}),
      },
    };
  }
  return {
    id: fallbackId,
    role: "assistant",
    metadata: fallbackMetadata,
    parts: [],
  };
}

function hasPendingTodoDraft(messages: UIMessage[]): boolean {
  return messages.some((m) =>
    (m.parts ?? []).some(
      (p) =>
        isToolUIPart(p) &&
        p.type === "tool-today_plan" &&
        p.state === "approval-requested",
    ),
  );
}

type SingleTurnModelMessages = Awaited<
  ReturnType<typeof buildNativeModelMessages>
>["modelMessages"];

function serializedToolValue(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value ?? null);
  } catch {
    return "null";
  }
}

/**
 * Serializes the already budgeted/paired model transcript for a CLI that owns
 * its tool loop inside one single-turn process. This is intentionally not the
 * old AI-SDK wrapper loop: tool-call/tool-result adjacency is preserved as
 * explicit labeled history, while binary media bytes never enter the prompt
 * (fresh attachments travel in the execution body's attachment channel).
 */
function flattenSingleTurnModelMessages(
  systemPrompt: string,
  modelMessages: SingleTurnModelMessages,
  priorBusinessToolHistory?: string,
): string {
  const lines: string[] = [`System:\n${systemPrompt.trim()}`];
  const finalUserIndex = modelMessages.reduce(
    (latest, message, index) => (message.role === "user" ? index : latest),
    -1,
  );
  for (const [messageIndex, message] of modelMessages.entries()) {
    if (messageIndex === finalUserIndex && priorBusinessToolHistory?.trim()) {
      lines.push(`User:\n${priorBusinessToolHistory.trim()}`);
    }
    const role =
      message.role === "assistant"
        ? "Assistant"
        : message.role === "tool"
          ? "Tool"
          : message.role === "system"
            ? "System"
            : "User";
    if (typeof message.content === "string") {
      if (message.content.trim()) lines.push(`${role}:\n${message.content}`);
      continue;
    }
    const parts = (message.content as unknown as Array<Record<string, unknown>>).map((part) => {
      if (!part || typeof part !== "object") return "";
      if (part.type === "text" && typeof part.text === "string") return part.text;
      if (part.type === "tool-call") {
        return `[called tool ${String(part.toolName)} with ${serializedToolValue(part.input ?? {})}]`;
      }
      if (part.type === "tool-result") {
        return `[tool ${String(part.toolName)} returned ${serializedToolValue(part.output ?? null)}]`;
      }
      if (part.type === "file" || part.type === "image") {
        const name = typeof part.filename === "string"
          ? part.filename
          : typeof part.name === "string"
            ? part.name
            : "attachment";
        return `[attached media: ${name}]`;
      }
      return "";
    });
    const text = parts.filter(Boolean).join("\n");
    if (text.trim()) lines.push(`${role}:\n${text}`);
  }
  return lines.join("\n\n");
}

function compactHistoryValue(value: string | undefined, maxChars = 700): string {
  if (!value) return "";
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length > maxChars ? `${compact.slice(0, maxChars)}…` : compact;
}

/**
 * Native tool cards are UI data parts, not AI SDK tool messages, so
 * convertToModelMessages cannot carry them into a fresh single-turn CLI.
 * Re-serialize each item as one paired argument/result line; a non-terminal
 * status remains explicitly unfinished instead of looking like a dangling
 * successful call.
 */
function nativeBusinessToolHistoryBlock(messages: UIMessage[]): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.parts ?? []) {
      if (!isAgentNativeToolPart(part)) continue;
      const data = part.data;
      if (seen.has(data.itemId) || lines.length >= 24) continue;
      seen.add(data.itemId);
      const args = compactHistoryValue(data.argumentsSummary, 500);
      const result = compactHistoryValue(data.resultSummary, 700);
      lines.push(
        `- ${data.tool}: status=${data.status}` +
          (args ? `; arguments=${args}` : "") +
          (result ? `; result=${result}` : "; no terminal result was recorded"),
      );
    }
  }
  return lines.length
    ? `[CONTROLLED BUSINESS TOOL HISTORY]\nThese prior vocatrya_business calls are paired evidence from earlier turns. Do not repeat a write merely because it appears here; use the recorded result as the source of truth.\n${lines.join("\n")}`
    : "";
}

/**
 * Builds an incremental cross-role context prefix for a unified native step
 * when messages were appended since this role's native binding last synced (D08-Q2).
 */
function buildNativeCrossRoleSyncPrefix(input: {
  messages: UIMessage[];
  lastSyncedMessageId: string | null;
  currentRole: AgentRole | null;
  fallbackRole: AgentRole | null;
  handoffBlock?: string;
  businessAnchorLine?: string;
  pastedText?: string;
  fileTexts?: { name: string; text: string }[];
}): string {
  const blocks: string[] = [];
  if (input.businessAnchorLine) {
    blocks.push(input.businessAnchorLine);
  }
  if (input.handoffBlock) {
    blocks.push(input.handoffBlock);
  }
  const msgs = input.messages;
  let startIdx = 0;
  if (input.lastSyncedMessageId) {
    const found = msgs.findIndex((m) => m.id === input.lastSyncedMessageId);
    if (found >= 0) startIdx = found + 1;
  }
  // Exclude the very last user message (sent as the turn's main prompt).
  const prior = msgs.slice(startIdx, Math.max(startIdx, msgs.length - 1));
  const summaryLines: string[] = [];
  for (const m of prior.slice(-6)) {
    const text = (m.parts ?? [])
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text.trim())
      .filter(Boolean)
      .join(" ")
      .slice(0, 600);
    // D08 media boundary: cross-role sync carries text placeholders only —
    // media bytes go to the receiving step and nowhere else.
    const mediaPlaceholders = (m.parts ?? [])
      .map((p) =>
        isAgentImagePart(p)
          ? agentImagePlaceholder(p.data.name)
          : isAgentMediaPart(p)
            ? agentMediaPlaceholder(p.data.kind, p.data.name)
            : null,
      )
      .filter((item): item is string => item !== null)
      .slice(0, 4);
    const imageSuffix = m.role === "user" && mediaPlaceholders.length
      ? ` ${mediaPlaceholders.join(" ")}`
      : "";
    if (!text && !imageSuffix) continue;
    if (m.role === "user") {
      summaryLines.push(`User: ${text}${imageSuffix}`.trim());
    } else if (m.role === "assistant") {
      const r = readMessageAgentRole(m, input.fallbackRole);
      if (r === input.currentRole && input.lastSyncedMessageId) continue;
      const tag = roleAttributionTag(r);
      summaryLines.push(`Assistant${tag ? ` ${tag}` : ""}: ${text}`);
    }
  }
  if (summaryLines.length > 0) {
    blocks.push(
      `[UNIFIED CONVERSATION CONTEXT SYNC]\n${summaryLines.join("\n")}`,
    );
  }
  if (input.pastedText) {
    blocks.push(`[PASTED CONTENT]\n${input.pastedText.slice(0, 6000)}`);
  }
  if (input.fileTexts && input.fileTexts.length > 0) {
    for (const f of input.fileTexts) {
      blocks.push(`[ATTACHED FILE: ${f.name}]\n${f.text.slice(0, 6000)}`);
    }
  }
  return blocks.join("\n\n");
}

export async function unifiedChatResponse(input: {
  req: NextRequest;
  userId: string;
  conversationId: string;
  conversation: {
    id: string;
    chatMode: string;
    activeRole: string | null;
    agentRole: string | null;
    executionPath: string;
    context: string | null;
    agentTaskId: string | null;
    resolvedConnectionId?: string | null;
    resolvedModel?: string | null;
  };
  request: ConversationRequest;
  operation: "send" | "regenerate" | "approval" | "retry_step";
  retryTurnId?: string;
  retryStepIndex?: number;
  permissionMode: PermissionMode;
  personalInstructions: string;
  pastedText?: string;
  fileTexts: { name: string; text: string }[];
  conversationContext: AgentConversationContextV1;
  freshNativeFull: boolean;
  canonicalJobs: boolean;
  notionTools: readonly string[];
  feishuTools: readonly string[];
  taskSession: TaskSessionContext | null;
  /** M3 settings switch (3C) — routed from the persisted agent preferences. */
  pastConversationsSearchEnabled?: boolean;
  /** M2/§4.5 settings switch — routed from the persisted agent preferences. */
  longTermMemoryEnabled?: boolean;
  /** Timestamp of the latest assistant activity before this turn (for TTL cold-start MC). */
  lastAssistantTimestampMs?: number | null;
}) {
  const {
    req,
    userId,
    conversationId,
    conversation,
    request,
    operation,
    permissionMode,
    personalInstructions,
    pastedText,
    fileTexts,
    conversationContext,
    freshNativeFull,
    canonicalJobs,
    notionTools,
    feishuTools,
    taskSession,
    pastConversationsSearchEnabled,
    longTermMemoryEnabled,
  } = input;

  const locale = normalizeLocale(req.cookies?.get?.(LOCALE_COOKIE_NAME)?.value);
  const pageContext = pageContextFromConversation(conversationContext);
  const messages = request.messages;
  const currentActiveRole =
    normalizeAgentRole(conversation.activeRole) ??
    normalizeAgentRole(conversation.agentRole);
  const userText = lastUserTextOf(messages);
  // 1A: Unified conversations default Codex ACCOUNT_LOGIN roles to
  // NATIVE_CODEX_V1 unless explicitly opted into diagnostic app orchestration
  // (`forceAppOrchestrated`) or continuing a legacy APP_ORCHESTRATED row.
  const forceAppOrchestrated =
    conversationContext.forceAppOrchestrated === true ||
    (conversation.chatMode === "LEGACY_ROLE_BOUND" &&
      conversation.executionPath === APP_PATH);
  // Honor explicit model picks locked onto a unified conversation via the
  // composer model picker (AWU-MODEL) instead of falling back to Settings.
  const explicitSelection =
    conversation.resolvedConnectionId && conversation.resolvedModel
      ? {
          connectionId: conversation.resolvedConnectionId,
          model: conversation.resolvedModel,
        }
      : null;

  // --- Operation: retry_step safety check & state load (D05/D06/D07) ---
  let existingRetryTurn: {
    id: string;
    step1MessageId: string | null;
    step1Role: UnifiedStepRole;
    step1Objective: string;
    retryStepId: string;
    retryRole: UnifiedStepRole;
    retryObjective: string;
    handoffJson: string | null;
  } | null = null;

  if (operation === "retry_step") {
    const turnId = input.retryTurnId!;
    const stepIndex = input.retryStepIndex!;
    const turnRow = await prisma.chatTurn.findFirst({
      where: { id: turnId, userId, conversationId },
      include: { steps: { orderBy: { stepIndex: "asc" } } },
    });
    const targetStep = turnRow?.steps.find((s) => s.stepIndex === stepIndex);
    if (!turnRow || !targetStep || !["FAILED", "CANCELLED"].includes(targetStep.status)) {
      return NextResponse.json(
        { error: "Step is not eligible for retry.", code: "CONVERSATION_TURN_CONFLICT" },
        { status: 409 },
      );
    }
    // H04 C03/C06 guard: never blind-retry a step with committed/dispatched/uncertain external writes.
    const turnKey = turnRow.userMessageId ?? "";
    if (turnKey) {
      const riskyProposal = await prisma.agentOperationProposal.findFirst({
        where: {
          userId,
          conversationId,
          turnKey,
          OR: [
            { status: "APPROVED" },
            { dispatchedAt: { not: null } },
            { outcomeStatus: "UNCERTAIN" },
          ],
        },
        select: { id: true, outcomeStatus: true },
      });
      if (riskyProposal) {
        return NextResponse.json(
          {
            error: "This step has a committed or uncertain write receipt and cannot be automatically retried.",
            code: "CONVERSATION_TURN_CONFLICT",
          },
          { status: 409 },
        );
      }
    }
    const step0 = turnRow.steps.find((s) => s.stepIndex === 0);
    existingRetryTurn = {
      id: turnRow.id,
      step1MessageId: step0?.messageId ?? null,
      step1Role: step0?.role === "voca" || step0?.role === "general" ? step0.role : normalizeAgentRole(step0?.role) ?? "pilot",
      step1Objective: step0?.objective ?? "",
      retryStepId: targetStep.id,
      retryRole: targetStep.role === "voca" || targetStep.role === "general" ? targetStep.role as UnifiedStepRole : normalizeAgentRole(targetStep.role) ?? "pilot",
      retryObjective: targetStep.objective ?? userText,
      handoffJson: targetStep.handoffJson ?? null,
    };
  }

  // VOCA-S3: routing is retired. A unified row is one global Voca step;
  // a legacy role-bound row keeps exactly its persisted role surface, with
  // NULL using the pre-multi-agent general surface rather than widening.
  const stepRole: UnifiedStepRole =
    conversation.chatMode === "UNIFIED"
      ? existingRetryTurn && existingRetryTurn.retryRole !== "voca"
        ? existingRetryTurn.retryRole
        : "voca"
      : currentActiveRole ?? "general";
  const stepObjective = existingRetryTurn?.retryObjective ?? userText;
  const routeLayer = conversation.chatMode === "UNIFIED" ? "voca" : "legacy";
  const routeReason =
    operation === "retry_step"
      ? "retry_step"
      : stepRole === "voca"
        ? "global_voca"
        : stepRole === "general"
          ? "legacy_general"
          : "legacy_role_bound";

  const turnCorrelationContext = {
    conversationId,
    requestId: request.requestId,
    turnKey: turnKeyForConversationRequest(request),
    executionPath: "APP_ORCHESTRATED",
  };
  const alreadyMappedErrors = new Set<string>();

  // Fail fast before opening the stream. The resolver still pins explicit
  // composer selections; otherwise Voca resolves GLOBAL_DEFAULT first, then a
  // legacy AGENT_PILOT row, then legacy CAREER_DIALOGUE (read-only fallback).
  let precheckedSteps: ResolvedUnifiedStepTarget[];
  try {
    precheckedSteps = await precheckUnifiedPlanSteps(
      userId,
      [{ role: stepRole, objective: stepObjective }],
      { conversationId, explicitSelection, forceAppOrchestrated },
    );
  } catch (error) {
    return NextResponse.json(agentErrorEnvelope(error, turnCorrelationContext), { status: 503 });
  }

  const executionAbort = new AbortController();
  request.abort = () => executionAbort.abort();
  const turnSignal = AbortSignal.any([
    executionAbort.signal,
    req.signal,
    AbortSignal.timeout(APP_CONSTANTS.AGENT_CHAT_TIMEOUT_MS),
  ]);

  let turnFailed = false;
  let lastCompletedRole: UnifiedStepRole | null = null;
  let lastManagedStep: ResolvedUnifiedStepTarget | null = null;
  let createdTurnId: string | null = existingRetryTurn?.id ?? null;
  const producedMessages: UIMessage[] = [];
  const receiptMessages = new Map<string, UIMessage>();
  const recordTodayPlanReceipt = (messageId: string, metadata: UIMessage["metadata"], data: AgentNativeToolPartData) => {
    if (!data.todayPlanReceipt) return;
    const message: UIMessage = receiptMessages.get(messageId) ?? { id: messageId, role: "assistant", metadata, parts: [] };
    message.parts.push({
      type: AGENT_NATIVE_TOOL_PART_TYPE,
      id: `native-tool-${data.itemId}`,
      data,
    } as UIMessage["parts"][number]);
    receiptMessages.set(messageId, message);
  };
  request.responseMessageIds = [];

  const stream = createUIMessageStream({
    originalMessages: messages,
    execute: async ({ writer }) => {
      const emitStatus = (data: AgentUnifiedStatusData) => {
        writer.write({
          type: AGENT_UNIFIED_STATUS_PART_TYPE,
          transient: true,
          data,
        });
      };

      request.onCheckpoint = () =>
        writer.write({
          type: "data-conversation",
          transient: true,
          data: {
            conversationId,
            requestId: request.requestId,
            revision: request.revision,
            durable: true,
            released: false,
            wrote: request.wrote,
          },
        });

      // --- Step A: one pre-locked step (VOCA-S3; no Layer 0/1 routing) ---
      const lockedSteps = precheckedSteps;

      // --- Step B: Persist ChatTurn + ChatTurnStep rows ---
      const userMessageId =
        [...messages].reverse().find((m) => m.role === "user")?.id ?? null;

      let stepRowIds: string[] = [];
      if (existingRetryTurn) {
        createdTurnId = existingRetryTurn.id;
        const target = lockedSteps[0];
        await prisma.chatTurnStep.update({
          where: { id: existingRetryTurn.retryStepId },
          data: {
            resolvedConnectionId: target.connectionId,
            resolvedModel: target.model,
            executionPath: target.executionPath,
            configSource: target.configSource,
            status: "PENDING",
            errorCode: null,
          },
        });
        await prisma.chatTurn.update({
          where: { id: existingRetryTurn.id },
          data: { status: "RUNNING", requestId: request.requestId },
        });
        stepRowIds = [existingRetryTurn.retryStepId];
      } else {
        const turnRow = await prisma.chatTurn.create({
          data: {
            userId,
            conversationId,
            requestId: request.requestId,
            userMessageId,
            operation,
            routeLayer,
            routeReason,
            plannedStepCount: lockedSteps.length,
            status: "RUNNING",
            steps: {
              create: lockedSteps.map((step, idx) => ({
                userId,
                conversationId,
                stepIndex: idx,
                role: step.role,
                objective: step.objective,
                resolvedConnectionId: step.connectionId,
                resolvedModel: step.model,
                executionPath: step.executionPath,
                configSource: step.configSource,
                status: "PENDING",
              })),
            },
          },
          include: { steps: { orderBy: { stepIndex: "asc" } } },
        });
        createdTurnId = turnRow.id;
        stepRowIds = turnRow.steps.map((s) => s.id);
      }

      // --- Step C: Strictly sequential execution (1 or max 2 steps, D03) ---
      // Working message timeline shared across Step 1 -> Step 2.
      const workingMessages: UIMessage[] = [...messages];
      // D04: M2.1 session-frozen memory block stays stable across role switches.
      const frozenManagedMemory =
        (await managedMemoryBlockForConversation(userId, conversationId).catch(() => "")) ||
        undefined;

      for (let i = 0; i < lockedSteps.length; i += 1) {
        if (turnSignal.aborted) {
          for (let j = i; j < stepRowIds.length; j += 1) {
            await prisma.chatTurnStep.update({
              where: { id: stepRowIds[j] },
              data: { status: "CANCELLED" },
            });
          }
          break;
        }

        const step = lockedSteps[i];
        const stepIsVoca = step.role === "voca";
        const stepAgentRole: AgentRole | null =
          step.role === "voca" || step.role === "general" ? null : step.role;
        const nativeRoleKey =
          step.role === "general" ? LEGACY_NATIVE_ROLE_KEY : step.role;
        const stepId = stepRowIds[i];
        const isStep2 = i === 1 || (existingRetryTurn !== null && input.retryStepIndex === 1);
        const stepMessageId =
          operation === "approval" && workingMessages.at(-1)?.role === "assistant"
            ? workingMessages.at(-1)!.id
            : generateId();

        request.responseMessageId = stepMessageId;
        if (!request.responseMessageIds!.includes(stepMessageId)) {
          request.responseMessageIds!.push(stepMessageId);
        }

        // Build Step 2 programmatic handoff payload (D03: 0 extra LLM calls).
        let handoffInstruction = "";
        let handoffPayload: StepHandoffPayload | null = null;
        if (isStep2) {
          if (existingRetryTurn?.handoffJson) {
            try {
              handoffPayload = JSON.parse(existingRetryTurn.handoffJson) as StepHandoffPayload;
            } catch {
              handoffPayload = null;
            }
          }
          if (!handoffPayload) {
            const step1Message = existingRetryTurn
              ? workingMessages.find((m) => m.id === existingRetryTurn.step1MessageId)
              : producedMessages[0];
            handoffPayload = buildStepHandoffPayload({
              step1Role: (existingRetryTurn ? existingRetryTurn.step1Role : lockedSteps[0].role) as AgentRole,
              step1Objective: existingRetryTurn ? existingRetryTurn.step1Objective : lockedSteps[0].objective,
              step2Objective: step.objective,
              step1Message,
            });
          }
          handoffInstruction = formatStepHandoffInstruction(handoffPayload);
        }

        await prisma.chatTurnStep.update({
          where: { id: stepId },
          data: {
            status: "RUNNING",
            messageId: stepMessageId,
            ...(handoffPayload ? { handoffJson: JSON.stringify(handoffPayload) } : {}),
          },
        });

        emitStatus({
          phase: i === 0 ? "step_running" : "step_handoff",
          turnId: createdTurnId!,
          stepIndex: existingRetryTurn ? input.retryStepIndex! : i,
          stepCount: existingRetryTurn ? 2 : lockedSteps.length,
          ...(stepAgentRole ? { role: stepAgentRole } : {}),
          ...(lockedSteps[i + 1] && lockedSteps[i + 1].role !== "voca" && lockedSteps[i + 1].role !== "general" ? { nextRole: lockedSteps[i + 1].role as AgentRole } : {}),
        });

        const stepMetadata: UnifiedMessageMetadata = {
          ...(stepIsVoca
            ? { assistantIdentity: "voca" as const }
            : stepAgentRole
              ? { agentRole: stepAgentRole }
              : {}),
          turnId: createdTurnId!,
          stepIndex: existingRetryTurn ? input.retryStepIndex! : i,
          stepCount: existingRetryTurn ? 2 : lockedSteps.length,
          model: step.model,
          connectionId: step.connectionId,
          executionPath: step.executionPath,
          configSource: step.configSource,
          stepStatus: "COMPLETED",
        };

        turnCorrelationContext.executionPath = step.executionPath;

        // VOCA-S1 monotonic unlocks persist to the conversation row mid-turn.
        // Later role steps of the SAME user turn re-read them so a group
        // unlocked by an earlier step is already visible instead of requiring
        // one redundant re-unlock round-trip. Union semantics can never
        // narrow the turn-start snapshot.
        let stepUnlockedToolGroups = conversationContext.unlockedToolGroups;
        if (i > 0) {
          const freshContextRow = await prisma.chatConversation.findFirst({
            where: { id: conversationId, userId },
            select: { context: true },
          });
          const reparsed = parseConversationContext(freshContextRow?.context ?? null);
          stepUnlockedToolGroups = mergeToolGroupIds(
            conversationContext.unlockedToolGroups,
            reparsed.unlockedToolGroups ?? [],
          ).unlockedToolGroups;
        }

        const executionPlan = resolveTurnExecutionPlan({
          executionPath: step.executionPath,
          freshNativeFull,
          canonicalJobs,
          agentRole: stepAgentRole,
          voca: stepIsVoca,
          permissionMode,
          notionTools,
          feishuTools,
          taskExtraTools: taskSession?.extraTools,
          unified: true,
          forceTodayPlanSuggestOnly: isStep2,
          pastConversationsSearchEnabled,
          longTermMemoryEnabled,
          unlockedToolGroups: stepUnlockedToolGroups,
        });

        try {
          if (step.executionPath === NATIVE_PATH) {
            // --- Native Codex Step (D08-Q2 per-role binding) ---
            const nativeMemory = await nativeMemoryBlockForConversation(userId, conversationId);
            const binding = await prisma.nativeConversationBinding.findUnique({
              where: {
                conversationId_roleKey: { conversationId, roleKey: nativeRoleKey },
              },
              select: { lastSyncedMessageId: true },
            });
            const timeZone = await getUserTimeZone(userId).catch(() => "UTC");
            const anchors = await resolveVerifiedBusinessAnchors(prisma, {
              userId,
              conversationId,
              context: conversationContext,
              locale,
              timeZone,
            }).catch(() => null);

            const tailCanBeInjected = workingMessages.at(-1)?.role === "user";
            const syncPrefix = buildNativeCrossRoleSyncPrefix({
              messages: workingMessages,
              lastSyncedMessageId: binding?.lastSyncedMessageId ?? null,
              currentRole: stepAgentRole,
              fallbackRole: currentActiveRole,
              handoffBlock: handoffInstruction || undefined,
              businessAnchorLine: anchors?.renderedBlock || undefined,
              pastedText: i === 0 ? pastedText : undefined,
              fileTexts: i === 0 ? fileTexts : undefined,
            });
            const promptText = syncPrefix
              ? `${syncPrefix}\n\n[CURRENT USER REQUEST]\n${userText}`
              : userText;

            const allowedBusinessTools = executionPlan.allowedToolNames;
            const turnKey = userMessageId ?? request.requestId;
            const instructions =
              buildAgentChatSystemPrompt(locale, {
                freshNativeFull,
                agentRole: stepAgentRole,
                voca: stepIsVoca,
                notionTools,
                feishuTools,
                taskExtraTools: taskSession?.extraTools,
                unified: true,
              }) +
              permissionInstructions(permissionMode) +
              personalInstructionsBlock(personalInstructions) +
              nativeMemory;

            const searchParts = new Map<string, AgentNativeSearchPartData>();
            const toolParts = new Map<string, AgentNativeToolPartData>();
            let textPartIndex = 0;
            let activeTextId: string | null = null;
            let collectedText = "";
            let nativeCreatedProposal = false;

            const closeText = () => {
              if (!activeTextId) return;
              writer.write({ type: "text-end", id: activeTextId });
              activeTextId = null;
            };

            writer.write({
              type: "start",
              messageId: stepMessageId,
              messageMetadata: stepMetadata,
            });

            for await (const event of executeNativeTurn({
              request,
              connectionId: step.connectionId,
              model: step.model,
              prompt: promptText,
              // Images attached to this turn's user message go to the step
              // receiving it (i === 0) and nowhere else — later steps see
              // only the text placeholder in their sync prefix.
              images: i === 0 ? request.nativeImages : undefined,
              instructions,
              signal: turnSignal,
              origin: req.nextUrl.origin,
              allowedBusinessTools,
              unlockableBusinessTools: executionPlan.unlockableToolNames,
              unlockedToolGroups: executionPlan.unlockedToolGroups,
              permissionMode,
              agentRole: stepAgentRole,
              voca: stepIsVoca,
              turnKey,
              freshNativeFull,
              canonicalJobs,
              pageJobId: pageContext?.jobId ?? null,
              pageResumeId: pageContext?.resumeId ?? null,
              taskExtraTools: executionPlan.taskExtraTools,
              pastConversationsSearchEnabled: executionPlan.memoryFlags.pastConversationsSearchEnabled,
              longTermMemoryEnabled: executionPlan.memoryFlags.longTermMemoryEnabled,
              roleKey: nativeRoleKey,
              unified: true,
              stepId,
              forceTodayPlanSuggestOnly: isStep2,
              lastSyncedMessageId: stepMessageId,
              tailCanBeInjected,
            })) {
              if (turnSignal.aborted) throw new DOMException("Stopped", "AbortError");
              if (event.type === "native-session") {
                writer.write({
                  type: "data-native-session",
                  transient: true,
                  data: {
                    conversationId,
                    requestId: request.requestId,
                    resumed: event.resumed,
                  },
                });
              } else if (event.type === "native-event" && event.kind === "search") {
                closeText();
                const payload = event.payload as Extract<
                  typeof event.payload,
                  { actionType?: unknown }
                >;
                const prev = searchParts.get(event.itemId);
                const merged: AgentNativeSearchPartData = {
                  version: 1,
                  kind: "search",
                  itemId: event.itemId,
                  status: (payload as { status: AgentNativeSearchPartData["status"] }).status,
                  actionType: (payload.actionType as AgentNativeSearchPartData["actionType"]) ?? prev?.actionType ?? "other",
                  query: (payload as { query?: string }).query || prev?.query || "",
                  queries: (payload as { queries?: string[] }).queries ?? prev?.queries ?? [],
                  sources: (payload as { sources?: AgentNativeSearchPartData["sources"] }).sources ?? prev?.sources ?? [],
                  occurredAt: event.occurredAt,
                };
                searchParts.set(event.itemId, merged);
                writer.write({
                  type: AGENT_NATIVE_SEARCH_PART_TYPE,
                  id: `native-search-${event.itemId}`,
                  data: merged,
                });
              } else if (event.type === "native-event") {
                closeText();
                const payload = event.payload as Extract<
                  typeof event.payload,
                  { tool?: unknown }
                >;
                if (
                  payload.status === "approval_required" &&
                  payload.tool !== "today_plan"
                ) {
                  nativeCreatedProposal = true;
                }
                const merged: AgentNativeToolPartData = {
                  version: 1,
                  kind: "tool",
                  itemId: event.itemId,
                  tool: String(payload.tool ?? ""),
                  status: payload.status as AgentNativeToolPartData["status"],
                  ...(payload.argumentsSummary ? { argumentsSummary: String(payload.argumentsSummary) } : {}),
                  ...(payload.resultSummary ? { resultSummary: String(payload.resultSummary) } : {}),
                  ...(payload.todayPlanReceipt ? { todayPlanReceipt: payload.todayPlanReceipt } : {}),
                  ...(payload.proposalId ? { proposalId: String(payload.proposalId) } : {}),
                  ...(payload.approvalId ? { approvalId: String(payload.approvalId) } : {}),
                  ...(payload.taskId ? { taskId: String(payload.taskId) } : {}),
                  ...(payload.expiresAt ? { expiresAt: String(payload.expiresAt) } : {}),
                  occurredAt: event.occurredAt,
                };
                toolParts.set(event.itemId, merged);
                recordTodayPlanReceipt(stepMessageId, stepMetadata, merged);
                writer.write({
                  type: AGENT_NATIVE_TOOL_PART_TYPE,
                  id: `native-tool-${event.itemId}`,
                  data: merged,
                });
              } else if (event.type === "text-delta") {
                if (!activeTextId) {
                  activeTextId = textPartIndex === 0 ? stepMessageId : `${stepMessageId}-text-${textPartIndex}`;
                  textPartIndex += 1;
                  writer.write({ type: "text-start", id: activeTextId });
                }
                collectedText += event.delta;
                writer.write({ type: "text-delta", id: activeTextId, delta: event.delta });
              }
            }
            closeText();

            const persistedNativeParts = [
              ...[...searchParts.values()].map((data) => ({
                type: AGENT_NATIVE_SEARCH_PART_TYPE,
                id: `native-search-${data.itemId}`,
                data,
              })),
              ...[...toolParts.values()].map((data) => ({
                type: AGENT_NATIVE_TOOL_PART_TYPE,
                id: `native-tool-${data.itemId}`,
                data,
              })),
            ] as UIMessage["parts"];
            const stepMessage: UIMessage = {
              id: stepMessageId,
              role: "assistant",
              metadata: {
                ...stepMetadata,
                ...(nativeCreatedProposal && lockedSteps[i + 1]
                  ? {
                      stepStatus: "BLOCKED_APPROVAL",
                      skippedNextRole: lockedSteps[i + 1].role as AgentRole,
                      skippedNextObjective: lockedSteps[i + 1].objective,
                    }
                  : {}),
              },
              parts: [
                ...persistedNativeParts,
                ...(collectedText ? [{ type: "text" as const, text: collectedText }] : []),
              ],
            };
            producedMessages.push(stepMessage);
            workingMessages.push(stepMessage);

            if (nativeCreatedProposal) {
              await prisma.chatTurnStep.update({
                where: { id: stepId },
                data: { status: "BLOCKED_APPROVAL" },
              });
              if (stepRowIds[i + 1]) {
                await prisma.chatTurnStep.update({
                  where: { id: stepRowIds[i + 1] },
                  data: { status: "SKIPPED", errorCode: "STEP1_APPROVAL_REQUIRED" },
                });
                emitStatus({
                  phase: "step_blocked",
                  turnId: createdTurnId!,
                  stepIndex: i,
                  stepCount: lockedSteps.length,
                  ...(stepAgentRole ? { role: stepAgentRole } : {}),
                  ...(lockedSteps[i + 1] ? { nextRole: lockedSteps[i + 1].role as AgentRole } : {}),
                });
              }
              writer.write({ type: "finish" });
              lastCompletedRole = step.role;
              break;
            }

            await prisma.chatTurnStep.update({
              where: { id: stepId },
              data: { status: "COMPLETED" },
            });
            lastCompletedRole = step.role;
            writer.write({ type: "finish" });
          } else if (step.executionPath === ACCOUNT_BUSINESS_MCP_PATH) {
            // --- Single-turn account CLI business MCP step ---
            // The CLI owns its in-turn MCP tool loop. The backend assembles a
            // budgeted, tool-result-paired transcript once, mints the turn
            // ticket, then only projects verified bridge events into the UI.
            const nativeMemory = await nativeMemoryBlockForConversation(userId, conversationId);
            const resolvedBudgets = resolveCareerDialogueBudgets({
              model: step.model,
              upstreamModelId: undefined,
              provider: step.provider,
              backendKind: step.backendKind,
            });
            if (currentUserExceedsContextBudget(workingMessages, resolvedBudgets.budgets)) {
              throw new AIBusinessError(
                "AI_REQUEST_TOO_LARGE",
                "Current user message exceeds the Career Dialogue input budget",
              );
            }

            const summaryStatus = await loadConversationSummaryStatus({
              userId,
              conversationId,
              messages: workingMessages,
              maxSummaryTokens: resolvedBudgets.budgets.summaryTokens,
            });

            let businessAnchorLine: string | undefined;
            if (summaryStatus.freshSummary) {
              try {
                const timeZone = await getUserTimeZone(userId).catch(() => "UTC");
                const anchors = await resolveVerifiedBusinessAnchors(prisma, {
                  userId,
                  conversationId,
                  context: conversationContext,
                  locale,
                  timeZone,
                });
                if (anchors.renderedBlock) businessAnchorLine = anchors.renderedBlock;
              } catch {
                // Best-effort grounding; never fail a live turn.
              }
            }

            // buildNativeModelMessages appends tail deltas/receipts only to a
            // fresh user-turn tail. Approval continuations and later orchestrated
            // steps end on an assistant message; selecting receipts there would
            // mark them delivered without putting them on the model wire.
            const tailCanBeInjected = workingMessages.at(-1)?.role === "user";
            const turnTail: Awaited<ReturnType<typeof prepareNativeTurnTailDelivery>> = tailCanBeInjected
              ? await prepareNativeTurnTailDelivery({
                  userId,
                  conversationId,
                  conversationContext,
                  path: "codex",
                  db: prisma,
                }).catch(() => ({ proposalReceipts: [] }))
              : { proposalReceipts: [] };
            if (turnTail.context) {
              conversationContext.observedEntityState = turnTail.context.observedEntityState;
            }

            const systemPrompt = buildNativeSystemPrompt({
              baseSystemPrompt:
                buildAgentChatSystemPrompt(locale, {
                  freshNativeFull,
                  agentRole: stepAgentRole,
                  voca: stepIsVoca,
                  notionTools,
                  feishuTools,
                  taskExtraTools: taskSession?.extraTools,
                  unified: true,
                }) +
                personalInstructionsBlock(personalInstructions) +
                permissionInstructions(permissionMode) +
                handoffInstruction,
              longTermMemoryLine: nativeMemory,
              toolsEnabled: true,
              hasVerifiedFeishuCapabilities: Boolean(feishuTools.length),
            });

            const built = await buildNativeModelMessages({
              systemPrompt,
              messages: workingMessages,
              pageContext,
              conversationContext: turnTail.context ?? conversationContext,
              workspaceTruthDeltaBlock: turnTail.workspaceTruthDeltaBlock,
              operationProposalReceiptBlock: turnTail.operationProposalReceiptBlock,
              pastedText: i === 0 ? pastedText : undefined,
              fileTexts: i === 0 ? fileTexts : undefined,
              mediaAttachments: i === 0 ? request.mediaAttachments : undefined,
              summary: summaryStatus.freshSummary,
              businessAnchorLine,
              longTermMemoryLine: nativeMemory,
              agentTaskId: taskSession?.taskId,
              budgets: resolvedBudgets.budgets,
              autoCompactTriggerTokens: isStep2
                ? Number.MAX_SAFE_INTEGER
                : resolvedBudgets.autoCompactTriggerTokens,
              lastAssistantTimestampMs: input.lastAssistantTimestampMs,
              freshNativeFull,
              agentRole: stepAgentRole,
              request,
            });
            const promptText = flattenSingleTurnModelMessages(
              systemPrompt,
              built.modelMessages,
              nativeBusinessToolHistoryBlock(workingMessages),
            );

            const toolParts = new Map<string, AgentNativeToolPartData>();
            let textPartIndex = 0;
            let activeTextId: string | null = null;
            let collectedText = "";
            let nativeCreatedProposal = false;

            const closeText = () => {
              if (!activeTextId) return;
              writer.write({ type: "text-end", id: activeTextId });
              activeTextId = null;
            };
            const openTextIfNeeded = () => {
              if (activeTextId) return;
              activeTextId = textPartIndex === 0 ? stepMessageId : `${stepMessageId}-text-${textPartIndex}`;
              textPartIndex += 1;
              writer.write({ type: "text-start", id: activeTextId });
            };

            writer.write({
              type: "start",
              messageId: stepMessageId,
              messageMetadata: stepMetadata,
            });

            for await (const event of executeAccountBusinessTurn({
              request,
              connectionId: step.connectionId,
              provider: step.provider,
              connectionDisplayName: step.connectionDisplayName,
              model: step.model,
              prompt: promptText,
              attachments: i === 0 ? request.mediaAttachments : undefined,
              signal: turnSignal,
              origin: req.nextUrl.origin,
              allowedBusinessTools: executionPlan.allowedToolNames,
              unlockableBusinessTools: executionPlan.unlockableToolNames,
              unlockedToolGroups: executionPlan.unlockedToolGroups,
              permissionMode,
              agentRole: stepAgentRole,
              voca: stepIsVoca,
              turnKey: userMessageId ?? request.requestId,
              freshNativeFull,
              canonicalJobs,
              pageJobId: pageContext?.jobId ?? null,
              pageResumeId: pageContext?.resumeId ?? null,
              taskExtraTools: executionPlan.taskExtraTools,
              pastConversationsSearchEnabled: executionPlan.memoryFlags.pastConversationsSearchEnabled,
              longTermMemoryEnabled: executionPlan.memoryFlags.longTermMemoryEnabled,
              unified: true,
              stepId,
              forceTodayPlanSuggestOnly: isStep2,
              proposalReceipts: turnTail.proposalReceipts,
            })) {
              if (turnSignal.aborted) throw new DOMException("Stopped", "AbortError");
              if (event.type === "native-event" && event.kind !== "search") {
                closeText();
                const payload = event.payload as Extract<
                  typeof event.payload,
                  { tool?: unknown }
                >;
                if (
                  payload.status === "approval_required" &&
                  payload.tool !== "today_plan"
                ) {
                  nativeCreatedProposal = true;
                }
                const merged: AgentNativeToolPartData = {
                  version: 1,
                  kind: "tool",
                  itemId: event.itemId,
                  tool: String(payload.tool ?? ""),
                  status: payload.status as AgentNativeToolPartData["status"],
                  ...(payload.argumentsSummary ? { argumentsSummary: String(payload.argumentsSummary) } : {}),
                  ...(payload.resultSummary ? { resultSummary: String(payload.resultSummary) } : {}),
                  ...(payload.todayPlanReceipt ? { todayPlanReceipt: payload.todayPlanReceipt } : {}),
                  ...(payload.proposalId ? { proposalId: String(payload.proposalId) } : {}),
                  ...(payload.approvalId ? { approvalId: String(payload.approvalId) } : {}),
                  ...(payload.taskId ? { taskId: String(payload.taskId) } : {}),
                  ...(payload.expiresAt ? { expiresAt: String(payload.expiresAt) } : {}),
                  occurredAt: event.occurredAt,
                };
                toolParts.set(event.itemId, merged);
                recordTodayPlanReceipt(stepMessageId, stepMetadata, merged);
                writer.write({
                  type: AGENT_NATIVE_TOOL_PART_TYPE,
                  id: `native-tool-${event.itemId}`,
                  data: merged,
                });
              } else if (event.type === "text-delta") {
                openTextIfNeeded();
                collectedText += event.delta;
                writer.write({ type: "text-delta", id: activeTextId!, delta: event.delta });
              } else if (event.type === "completed" && !collectedText && event.text) {
                openTextIfNeeded();
                collectedText = event.text;
                writer.write({ type: "text-delta", id: activeTextId!, delta: event.text });
              }
            }
            closeText();

            const persistedNativeParts = [...toolParts.values()].map((data) => ({
              type: AGENT_NATIVE_TOOL_PART_TYPE,
              id: `native-tool-${data.itemId}`,
              data,
            })) as UIMessage["parts"];
            const stepMessage: UIMessage = {
              id: stepMessageId,
              role: "assistant",
              metadata: {
                ...stepMetadata,
                ...(nativeCreatedProposal && lockedSteps[i + 1]
                  ? {
                      stepStatus: "BLOCKED_APPROVAL",
                      skippedNextRole: lockedSteps[i + 1].role as AgentRole,
                      skippedNextObjective: lockedSteps[i + 1].objective,
                    }
                  : {}),
              },
              parts: [
                ...persistedNativeParts,
                ...(collectedText ? [{ type: "text" as const, text: collectedText }] : []),
              ],
            };
            producedMessages.push(stepMessage);
            workingMessages.push(stepMessage);

            if (nativeCreatedProposal) {
              await prisma.chatTurnStep.update({
                where: { id: stepId },
                data: { status: "BLOCKED_APPROVAL" },
              });
              if (stepRowIds[i + 1]) {
                await prisma.chatTurnStep.update({
                  where: { id: stepRowIds[i + 1] },
                  data: { status: "SKIPPED", errorCode: "STEP1_APPROVAL_REQUIRED" },
                });
                emitStatus({
                  phase: "step_blocked",
                  turnId: createdTurnId!,
                  stepIndex: i,
                  stepCount: lockedSteps.length,
                  ...(stepAgentRole ? { role: stepAgentRole } : {}),
                  ...(lockedSteps[i + 1] ? { nextRole: lockedSteps[i + 1].role as AgentRole } : {}),
                });
              }
              writer.write({ type: "finish" });
              lastCompletedRole = step.role;
              break;
            }

            await prisma.chatTurnStep.update({
              where: { id: stepId },
              data: { status: "COMPLETED" },
            });
            lastCompletedRole = step.role;
            writer.write({ type: "finish" });
          } else {
            // --- Managed / BYOK / Account Orchestrated Step ---
            const systemPrompt =
              buildAgentChatSystemPrompt(locale, {
                freshNativeFull,
                agentRole: stepAgentRole,
                voca: stepIsVoca,
                notionTools,
                feishuTools,
                taskExtraTools: taskSession?.extraTools,
                unified: true,
              }) +
              personalInstructionsBlock(personalInstructions) +
              permissionInstructions(permissionMode) +
              buildResumeEvidencePromptAddendum({ messages: workingMessages, agentRole: stepAgentRole }) +
              handoffInstruction;

            const managedTurn = step.managedAiProvenance
              ? {
                  provenance: step.managedAiProvenance,
                  resourceKey: `conversation:${conversationId}`,
                  operationId: `dialogue:${conversationId}:${request.requestId}:s${i}`,
                }
              : undefined;

            const resolvedBudgets = resolveCareerDialogueBudgets({
              model: step.model,
              upstreamModelId: managedTurn?.provenance.upstreamModelId,
              provider: step.provider,
              backendKind: step.backendKind,
            });
            if (currentUserExceedsContextBudget(workingMessages, resolvedBudgets.budgets)) {
              throw new AIBusinessError(
                "AI_REQUEST_TOO_LARGE",
                "Current user message exceeds the Career Dialogue input budget",
              );
            }

            const prepared = await prepareCareerDialogueTurn({
              messages: workingMessages,
              pageContext,
              connection: {
                backendKind: step.backendKind,
                provider: step.provider,
              },
              managed: managedTurn
                ? { userId, model: step.model, structuredVerified: true }
                : undefined,
            });
            if (!prepared.ok) throw prepared.error;

            const summaryStatus = await loadConversationSummaryStatus({
              userId,
              conversationId,
              messages: workingMessages,
              maxSummaryTokens: resolvedBudgets.budgets.summaryTokens,
            });

            let businessAnchorLine: string | undefined;
            if (summaryStatus.freshSummary) {
              try {
                const timeZone = await getUserTimeZone(userId).catch(() => "UTC");
                const anchors = await resolveVerifiedBusinessAnchors(prisma, {
                  userId,
                  conversationId,
                  context: conversationContext,
                  locale,
                  timeZone,
                });
                if (anchors.renderedBlock) businessAnchorLine = anchors.renderedBlock;
              } catch {
                // Best-effort grounding
              }
            }

            // Capture chunks emitted during this step so Step 1 -> Step 2 handoff
            // and multi-step durable persistence always have each step's exact UIMessage.
            const stepChunks: UIMessageChunk[] = [];
            const stepWriter = createStepCaptureWriter(writer, stepChunks);
            let stepContextSize: CareerDialogueContextSize | undefined;
            const result = await runCareerDialogueTurn({
              userId,
              conversationId,
              connectionId: step.connectionId,
              provider: step.provider,
              backendKind: step.backendKind,
              modelName: step.model,
              managed: managedTurn,
              systemPrompt,
              messages: workingMessages,
              pastedText: i === 0 ? pastedText : undefined,
              fileTexts: i === 0 ? fileTexts : undefined,
              mediaAttachments: i === 0 ? request.mediaAttachments : undefined,
              pageContext,
              conversationContext,
              lastAssistantTimestampMs: input.lastAssistantTimestampMs,
              summary: summaryStatus.freshSummary,
              budgets: resolvedBudgets.budgets,
              // D04: never auto-insert L2 compaction between Step 1 and Step 2.
              autoCompactTriggerTokens: isStep2
                ? Number.MAX_SAFE_INTEGER
                : resolvedBudgets.autoCompactTriggerTokens,
              businessAnchorLine,
              longTermMemoryLine: frozenManagedMemory,
              writer: stepWriter,
              signal: turnSignal,
              decision: prepared.decision,
              routerDurationMs: prepared.routerDurationMs,
              freshNativeFull,
              canonicalJobs,
              request,
              agentRole: stepAgentRole,
              voca: stepIsVoca,
              notionTools,
              feishuTools,
              permissionMode,
              agentTaskId: taskSession?.taskId,
              handoffLine: taskSession?.handoffLine,
              taskExtraTools: taskSession?.extraTools,
              unified: true,
              forceTodayPlanSuggestOnly: isStep2,
              messageMetadata: stepMetadata,
              pastConversationsSearchEnabled: executionPlan.memoryFlags.pastConversationsSearchEnabled,
              longTermMemoryEnabled: executionPlan.memoryFlags.longTermMemoryEnabled,
              executionPlan,
            });

            stepContextSize = result.contextSize;
            lastManagedStep = step;

            if (stepContextSize && i === lockedSteps.length - 1) {
              const usage: AgentContextUsage = {
                conversationId,
                requestId: request.requestId,
                profile: stepContextSize.contextProfile,
                estimatedInputTokens: stepContextSize.estimatedInputTokens,
                recentTurnCount: stepContextSize.recentTurnCount,
                droppedTurnCount: stepContextSize.droppedTurnCount,
                modelContextWindowTokens: resolvedBudgets.contextWindowTokens,
                modelContextWindowSource: resolvedBudgets.contextWindowSource,
                autoCompactTriggerTokens: resolvedBudgets.autoCompactTriggerTokens,
                microCompactedToolCount: stepContextSize.microCompactedToolCount,
                compactedTurnCount: stepContextSize.compactedTurnCount,
                hasSummary: Boolean(summaryStatus.freshSummary),
                circuitBreakerOpen: summaryStatus.circuitBreakerOpen,
                failureCount: summaryStatus.failureCount,
                tokens: {
                  system: stepContextSize.systemTokens,
                  currentUser: stepContextSize.currentUserTokens,
                  history: stepContextSize.historyTokens,
                  explicitContext: stepContextSize.explicitContextTokens,
                  toolResult: stepContextSize.toolResultTokens,
                  summary: stepContextSize.summaryTokens,
                  dynamic: stepContextSize.dynamicTokens,
                  ...(stepContextSize.businessAnchorTokens > 0
                    ? { businessAnchor: stepContextSize.businessAnchorTokens }
                    : {}),
                  ...(stepContextSize.handoffTokens > 0
                    ? { handoff: stepContextSize.handoffTokens }
                    : {}),
                  ...(stepContextSize.longTermMemoryTokens > 0
                    ? { longTermMemory: stepContextSize.longTermMemoryTokens }
                    : {}),
                },
                budgets: { ...resolvedBudgets.budgets },
              };
              writer.write({
                type: AGENT_CONTEXT_USAGE_PART_TYPE,
                transient: true,
                data: usage,
              });
            }

            // Assemble the complete step UIMessage from captured stream chunks (falling back to checkpointed parts).
            const assembledStepMsg = await assembleStepMessage(
              stepChunks,
              stepMessageId,
              stepMetadata,
            );
            const latestStepMsg =
              assembledStepMsg.parts.length > 0
                ? assembledStepMsg
                : (request.messages.find((m) => m.id === stepMessageId) ??
                  assembledStepMsg);

            // D03: if Step 1 paused on a blocking PROPOSED approval, stop immediately & skip Step 2!
            const pausedBlocking =
              result.paused &&
              blockingPendingApprovals([latestStepMsg]).length > 0;
            const finalStepMsg: UIMessage =
              result.paused && lockedSteps[i + 1]
                ? {
                    ...latestStepMsg,
                    metadata: {
                      ...stepMetadata,
                      ...(readMessageMetadata(latestStepMsg) ?? {}),
                      stepStatus: pausedBlocking ? "BLOCKED_APPROVAL" : "COMPLETED",
                      skippedNextRole: lockedSteps[i + 1].role as AgentRole,
                      skippedNextObjective: lockedSteps[i + 1].objective,
                    },
                  }
                : latestStepMsg;
            producedMessages.push(finalStepMsg);
            workingMessages.push(finalStepMsg);

            if (result.paused) {
              await prisma.chatTurnStep.update({
                where: { id: stepId },
                data: { status: pausedBlocking ? "BLOCKED_APPROVAL" : "COMPLETED" },
              });
              if (stepRowIds[i + 1]) {
                await prisma.chatTurnStep.update({
                  where: { id: stepRowIds[i + 1] },
                  data: { status: "SKIPPED", errorCode: "STEP1_APPROVAL_REQUIRED" },
                });
                emitStatus({
                  phase: "step_blocked",
                  turnId: createdTurnId!,
                  stepIndex: i,
                  stepCount: lockedSteps.length,
                  ...(stepAgentRole ? { role: stepAgentRole } : {}),
                  ...(lockedSteps[i + 1] ? { nextRole: lockedSteps[i + 1].role as AgentRole } : {}),
                });
              }
              lastCompletedRole = step.role;
              break;
            }

            await prisma.chatTurnStep.update({
              where: { id: stepId },
              data: { status: "COMPLETED" },
            });
            lastCompletedRole = step.role;
          }
        } catch (stepError) {
          const isAbort =
            turnSignal.aborted ||
            (stepError instanceof Error && stepError.name === "AbortError");
          const errCode =
            stepError instanceof AIBusinessError ? stepError.code : "STEP_EXECUTION_FAILED";
          await prisma.chatTurnStep.update({
            where: { id: stepId },
            data: {
              status: isAbort ? "CANCELLED" : "FAILED",
              errorCode: isAbort ? "CANCELLED" : errCode,
            },
          });
          for (let j = i + 1; j < stepRowIds.length; j += 1) {
            await prisma.chatTurnStep.update({
              where: { id: stepRowIds[j] },
              data: { status: isAbort ? "CANCELLED" : "SKIPPED" },
            });
          }
          // D05/D07: if Step 1 succeeded and Step 2 failed at runtime, preserve Step 1
          // and surface honest Step 2 failure with single-step retry metadata instead of aborting Step 1!
          if (i > 0 && !isAbort) {
            const stepMapped = formatAgentStreamError(stepError, {
              provider: step.provider,
              model: step.model,
              connectionDisplayName: step.connectionDisplayName,
              conversationId,
              requestId: request.requestId,
              turnKey: userMessageId ?? request.requestId,
              executionPath: step.executionPath,
            });
            alreadyMappedErrors.add(stepMapped);
            emitStatus({
              phase: "step_failed",
              turnId: createdTurnId!,
              stepIndex: i,
              stepCount: lockedSteps.length,
              ...(stepAgentRole ? { role: stepAgentRole } : {}),
              errorCode: errCode,
              message: stepMapped,
            });
            break;
          }
          throw stepError;
        }
      }

      emitStatus({ phase: "done", turnId: createdTurnId ?? undefined });
    },
    onError: (error) => {
      if (!turnSignal.aborted && !(error instanceof Error && error.name === "AbortError")) {
        turnFailed = true;
      }
      const message = error instanceof Error ? error.message : "";
      if (alreadyMappedErrors.has(message)) return message;
      const mapped = formatAgentStreamError(error, {
        ...turnCorrelationContext,
        aborted: turnSignal.aborted,
      });
      alreadyMappedErrors.add(mapped);
      return mapped;
    },
    onFinish: async ({ messages: finalMessages, isAborted }) => {
      const stopped = isAborted || turnSignal.aborted;
      if (stopped && !turnFailed) {
        if (createdTurnId) {
          await prisma.chatTurn
            .update({
              where: { id: createdTurnId },
              data: { status: "CANCELLED" },
            })
            .catch(() => undefined);
        }
        // A stopped unified turn intentionally persists the AI SDK's merged
        // partial response. The ordered parts preserve completed tool results
        // and half-written text even when a cross-role turn stops mid-step.
        await finishConversationRequest(
          request,
          stubConsumedPastes(markStoppedAssistantMessages(finalMessages, messages, {
            responseMessageIds: request.responseMessageIds ?? [],
          })),
        );
        return;
      }
      if (stopped || turnFailed) {
        if (createdTurnId) {
          await prisma.chatTurn
            .update({
              where: { id: createdTurnId },
              data: { status: stopped ? "CANCELLED" : "FAILED" },
            })
            .catch(() => undefined);
        }
        if (receiptMessages.size > 0) {
          const completed = new Set(producedMessages.map(message => message.id));
          await finishConversationRequest(request, stubConsumedPastes([
            ...messages,
            ...producedMessages,
            ...[...receiptMessages.values()].filter(message => !completed.has(message.id)),
          ]));
        } else {
          await cancelConversationRequest(userId, conversationId, request.requestId);
        }
        return;
      }

      const finalRole =
        stepRole === "voca" || stepRole === "general"
          ? null
          : (lastCompletedRole && lastCompletedRole !== "voca" && lastCompletedRole !== "general"
              ? lastCompletedRole
              : currentActiveRole);
      // For multi-step turns (or Step 2 runtime failure preserving Step 1, or approval stop),
      // persist each step as its own UIMessage with immutable role metadata instead of AI SDK's
      // single merged response message.
      let persistedMessages: UIMessage[];
      if (producedMessages.length > 1) {
        persistedMessages = [...messages, ...producedMessages];
      } else if (producedMessages.length === 1) {
        const only = producedMessages[0];
        if (operation === "approval" && messages.at(-1)?.id === only.id) {
          // For approval continuation, let finalMessages keep the resolved approval parts while preserving metadata.
          persistedMessages = finalMessages.map((m) =>
            m.id === only.id
              ? {
                  ...m,
                  metadata: {
                    ...(readMessageMetadata(only) ?? {}),
                    ...(readMessageMetadata(m) ?? {}),
                  },
                }
              : m,
          );
        } else if (only.parts.length > 0) {
          persistedMessages = [...messages, only];
        } else {
          persistedMessages = finalMessages;
        }
      } else {
        persistedMessages = finalMessages;
      }
      for (const [id, receiptMessage] of receiptMessages) {
        const messageIndex = persistedMessages.findIndex(message => message.id === id);
        if (messageIndex === -1) persistedMessages.push(receiptMessage);
        else {
          const message = persistedMessages[messageIndex];
          const receiptIds = new Set(message.parts.filter(isAgentNativeToolPart)
            .filter(part => part.data.todayPlanReceipt).map(part => part.data.itemId));
          const missing = receiptMessage.parts.filter(part =>
            isAgentNativeToolPart(part) && !receiptIds.has(part.data.itemId));
          if (missing.length > 0) persistedMessages[messageIndex] = { ...message, parts: [...message.parts, ...missing] };
        }
      }
      await finishConversationRequest(request, stubConsumedPastes(persistedMessages));
      await prisma.chatConversation
        .updateMany({
          where: { id: conversationId, userId },
          data: { activeRole: finalRole },
        })
        .catch(() => undefined);

      if (createdTurnId) {
        const steps = await prisma.chatTurnStep.findMany({
          where: { turnId: createdTurnId },
          select: { status: true },
        });
        const anyFailed = steps.some((s) => s.status === "FAILED");
        const anyBlocked = steps.some((s) => s.status === "BLOCKED_APPROVAL");
        const turnStatus = anyBlocked
          ? "BLOCKED_APPROVAL"
          : anyFailed
            ? "PARTIAL"
            : "COMPLETED";
        await prisma.chatTurn
          .update({
            where: { id: createdTurnId },
            data: { status: turnStatus },
          })
          .catch(() => undefined);
      }

      // M1 summary (session-level, only when a managed/BYOK/account orchestrated step ran).
      if (lastManagedStep) {
        scheduleCareerDialogueSummary({
          userId,
          conversationId,
          resolvedConnectionId: lastManagedStep.connectionId,
          resolvedModel: lastManagedStep.model,
          resolvedProvider: lastManagedStep.provider,
          resolvedBackendKind: lastManagedStep.backendKind,
          resolvedUpstreamModelId: lastManagedStep.managedAiProvenance?.upstreamModelId,
          messages: request.messages,
        });
      }

      // D04: M2.1 background memory curation fires ONCE per Turn.
      scheduleLongTermMemoryExtraction({ userId, conversationId });

      if (taskSession) {
        try {
          scheduleTaskHandoff({
            userId,
            conversationId,
            taskId: taskSession.taskId,
            messages: request.messages,
          });
        } catch {
          log.info("[agent-task] handoff", { status: "failed", reason: "trigger" });
        }
      }
    },
  });

  return createUIMessageStreamResponse({
    stream: conversationCommitStream(stream, request),
  });
}
