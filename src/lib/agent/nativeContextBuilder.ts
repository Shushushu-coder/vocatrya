import "server-only";

import {
  convertToModelMessages,
  isToolUIPart,
  type ModelMessage,
  type ToolSet,
  type UIMessage,
} from "ai";
import { AI_MEDIA_DATA_URL_RE, decodeBase64Bytes, type AIMediaAttachment } from "@/lib/ai/media";
import { pageLocationOf } from "@/lib/agent/pageContext";
import {
  isAgentFilePart,
  isAgentImagePart,
  isAgentMediaPart,
  type PageContext,
} from "@/models/agent.model";
import { agentFilePlaceholder } from "./agentFiles";
import { agentImagePlaceholder, agentMediaPlaceholder } from "./agentImages";
import {
  buildCareerDialogueContext,
  type CareerDialogueContextBudgets,
  type CareerDialogueContextInput,
  type CareerDialogueContextSize,
} from "./contextBudget";
import type { AgentConversationContextV1 } from "./conversationContext";
import { admittedApprovalToolCallIds, type ConversationRequest } from "./conversationRequest";
import { truncateForModel } from "./paste.server";
import {
  AGENT_PASTE_ONLY_USER_MESSAGE,
  buildFileContextMessage,
  buildPasteContextMessage,
} from "./prompt";
import {
  activeSkillActivationFromMessages,
  declarativeSkillById,
  readActiveSkillMetadata,
} from "./skills/registry";

type AssistantContentPart = {
  type?: string;
  toolCallId?: string;
  toolName?: string;
  approvalId?: string;
  [key: string]: unknown;
};

type ToolMessagePart = {
  type?: string;
  toolCallId?: string;
  toolName?: string;
  approvalId?: string;
  [key: string]: unknown;
};

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[\r\n]+/g, " ")
    .trim();
}

/**
 * §4.1: Deterministic lexicographical ordering of tools[] so KV-cache
 * prefixes never drift due to registration order differences.
 */
export function sortToolsDeterministically(tools: ToolSet): ToolSet {
  const sorted: ToolSet = {};
  for (const name of Object.keys(tools).sort((a, b) => a.localeCompare(b))) {
    sorted[name] = tools[name];
  }
  return sorted;
}

/**
 * §4.4 / D5: Mandatory protocol pairing guard applied after history trimming
 * and immediately before dispatching `messages[]` to upstream LLM APIs.
 *
 * - Every `assistant` `tool-call` must have a matching `tool-result` (or active
 *   `tool-approval-request` + `tool-approval-response`) in the immediately
 *   following `tool` message(s). Orphan `tool-call`s receive a synthetic
 *   interrupted `tool-result` rather than dropping the `assistant` message.
 * - Orphan `tool-result` / `tool-approval-response` parts with no matching
 *   preceding `assistant` `tool-call` / `tool-approval-request` are stripped,
 *   and empty `tool` messages are removed.
 */
export function ensureToolResultPairing(messages: ModelMessage[]): ModelMessage[] {
  const out: ModelMessage[] = [];
  let i = 0;

  while (i < messages.length) {
    const msg = messages[i];
    if (!msg) {
      i += 1;
      continue;
    }

    if (msg.role === "tool") {
      // Standalone tool message with no preceding assistant message carrying
      // matching tool-calls: strip all tool-result / tool-approval-response parts.
      const parts = Array.isArray(msg.content) ? (msg.content as ToolMessagePart[]) : [];
      const kept = parts.filter(
        (p) => p.type !== "tool-result" && p.type !== "tool-approval-response",
      );
      if (kept.length > 0) {
        out.push({ ...msg, content: kept } as ModelMessage);
      }
      i += 1;
      continue;
    }

    if (msg.role !== "assistant" || !Array.isArray(msg.content)) {
      out.push(msg);
      i += 1;
      continue;
    }

    const assistantParts = msg.content as AssistantContentPart[];
    const toolCalls = assistantParts.filter(
      (p): p is AssistantContentPart & { toolCallId: string; toolName: string } =>
        p.type === "tool-call" && typeof p.toolCallId === "string" && typeof p.toolName === "string",
    );
    const approvalRequests = assistantParts.filter(
      (p): p is AssistantContentPart & { approvalId: string; toolCallId: string } =>
        p.type === "tool-approval-request" &&
        typeof p.approvalId === "string" &&
        typeof p.toolCallId === "string",
    );

    out.push(msg);

    if (toolCalls.length === 0) {
      i += 1;
      continue;
    }

    const expectedToolCallIds = new Set(toolCalls.map((tc) => tc.toolCallId));
    const expectedApprovalIds = new Set(approvalRequests.map((ar) => ar.approvalId));
    const approvalIdByToolCallId = new Map<string, string>();
    for (const ar of approvalRequests) {
      approvalIdByToolCallId.set(ar.toolCallId, ar.approvalId);
    }

    // Consume consecutive following tool messages belonging to this assistant message.
    const collectedToolParts: ToolMessagePart[] = [];
    let j = i + 1;
    let firstToolMsg: ModelMessage | undefined;
    while (j < messages.length && messages[j]?.role === "tool") {
      const toolMsg = messages[j]!;
      if (!firstToolMsg) firstToolMsg = toolMsg;
      const parts = Array.isArray(toolMsg.content)
        ? (toolMsg.content as ToolMessagePart[])
        : [];
      for (const part of parts) {
        if (part.type === "tool-result") {
          if (typeof part.toolCallId === "string" && expectedToolCallIds.has(part.toolCallId)) {
            collectedToolParts.push(part);
          }
          continue;
        }
        if (part.type === "tool-approval-response") {
          if (typeof part.approvalId === "string" && expectedApprovalIds.has(part.approvalId)) {
            collectedToolParts.push(part);
          }
          continue;
        }
        collectedToolParts.push(part);
      }
      j += 1;
    }

    const presentResultIds = new Set(
      collectedToolParts
        .filter((p) => p.type === "tool-result" && typeof p.toolCallId === "string")
        .map((p) => p.toolCallId as string),
    );
    const presentApprovalIds = new Set(
      collectedToolParts
        .filter((p) => p.type === "tool-approval-response" && typeof p.approvalId === "string")
        .map((p) => p.approvalId as string),
    );

    // Deduplicate tool-result by toolCallId and preserve original ordering for
    // any missing synthetic results.
    const seenResultIds = new Set<string>();
    const normalizedToolParts: ToolMessagePart[] = [];
    for (const part of collectedToolParts) {
      if (part.type === "tool-result" && typeof part.toolCallId === "string") {
        if (seenResultIds.has(part.toolCallId)) continue;
        seenResultIds.add(part.toolCallId);
      }
      normalizedToolParts.push(part);
    }

    for (const tc of toolCalls) {
      if (presentResultIds.has(tc.toolCallId)) continue;
      const approvalId = approvalIdByToolCallId.get(tc.toolCallId);
      if (approvalId && presentApprovalIds.has(approvalId)) continue;

      normalizedToolParts.push({
        type: "tool-result",
        toolCallId: tc.toolCallId,
        toolName: tc.toolName,
        output: {
          type: "json",
          value: {
            status: "interrupted",
            error: "Tool call did not complete before the turn ended.",
          },
        },
      });
    }

    if (normalizedToolParts.length > 0) {
      out.push({
        role: "tool",
        content: normalizedToolParts as unknown as Extract<ModelMessage, { role: "tool" }>["content"],
        ...(firstToolMsg?.providerOptions ? { providerOptions: firstToolMsg.providerOptions } : {}),
      });
    }

    i = j;
  }

  return out;
}

export type DeltaPageMetadata = {
  title?: string | null;
  company?: string | null;
  status?: string | null;
  version?: number | string | null;
  chars?: number | null;
};

/**
 * §4.2: Diff-only lightweight page pointer (`<opened-page ... />`, ~40–60 tokens).
 * Injects ONLY when `(location, entityId, version)` changes relative to the
 * previous turn's pointer key. Never includes long JD or resume body text.
 */
export function buildDeltaPagePointer(input: {
  pageContext?: PageContext;
  conversationContext?: AgentConversationContextV1;
  previousPointerKey?: string | null;
  metadata?: DeltaPageMetadata;
}): { pointerKey: string; block: string | null } {
  const location = pageLocationOf(input.pageContext);
  const entityId = input.pageContext?.jobId ?? input.pageContext?.resumeId ?? "";
  const version =
    input.metadata?.version !== undefined && input.metadata?.version !== null
      ? String(input.metadata.version)
      : "";
  const pointerKey = `${location}:${entityId}:${version}`;

  if (input.previousPointerKey && input.previousPointerKey === pointerKey) {
    return { pointerKey, block: null };
  }

  const attrs: string[] = [`location="${escapeXmlAttr(location)}"`];

  const contextSnapshot = entityId
    ? input.conversationContext?.items.find(
        (item) =>
          item.entityId === entityId &&
          ((location === "job" && item.kind === "job") ||
            (location === "resume" && item.kind === "resume")),
      )?.labelSnapshot
    : undefined;

  const title = input.metadata?.title ?? contextSnapshot;

  if (location === "job" && input.pageContext?.jobId) {
    attrs.push(`jobId="${escapeXmlAttr(input.pageContext.jobId)}"`);
    if (title) attrs.push(`title="${escapeXmlAttr(title)}"`);
    if (input.metadata?.company) attrs.push(`company="${escapeXmlAttr(input.metadata.company)}"`);
    if (input.metadata?.status) attrs.push(`status="${escapeXmlAttr(input.metadata.status)}"`);
    if (version) attrs.push(`jdVersion="${escapeXmlAttr(version)}"`);
    if (typeof input.metadata?.chars === "number" && Number.isFinite(input.metadata.chars)) {
      attrs.push(`jdChars="${Math.max(0, Math.round(input.metadata.chars))}"`);
    }
  } else if (location === "resume" && input.pageContext?.resumeId) {
    attrs.push(`resumeId="${escapeXmlAttr(input.pageContext.resumeId)}"`);
    if (title) attrs.push(`title="${escapeXmlAttr(title)}"`);
    if (version) attrs.push(`version="${escapeXmlAttr(version)}"`);
    if (typeof input.metadata?.chars === "number" && Number.isFinite(input.metadata.chars)) {
      attrs.push(`chars="${Math.max(0, Math.round(input.metadata.chars))}"`);
    }
  }

  return {
    pointerKey,
    block: `<opened-page ${attrs.join(" ")} />`,
  };
}

function buildActiveSkillBlock(skillId: string): string | null {
  const skill = declarativeSkillById(skillId);
  if (!skill || skill.mode !== "inline") return null;
  return [
    `<active-skill id="${escapeXmlAttr(skill.id)}">`,
    skill.instructions,
    "</active-skill>",
  ].join("\n");
}

export function isAnthropicRoutedModel(input: {
  provider?: string;
  modelName?: string;
  upstreamModelId?: string;
}): boolean {
  const candidates = [input.provider, input.modelName, input.upstreamModelId];
  return candidates.some(
    (value) => typeof value === "string" && /(^anthropic\/|claude)/i.test(value.trim()),
  );
}

/**
 * §4.1: Attaches Anthropic `cacheControl: { type: "ephemeral" }` breakpoint
 * to the tail message (`messages[last]`, or `messages[last - 1]` when
 * `skipCacheWrite` is set for forked side-tasks).
 */
export function applyAnthropicCacheBreakpoints(
  messages: ModelMessage[],
  options?: { skipCacheWrite?: boolean },
): ModelMessage[] {
  if (messages.length === 0) return messages;
  const targetIndex = options?.skipCacheWrite ? messages.length - 2 : messages.length - 1;
  if (targetIndex < 0) return messages;
  return messages.map((msg, idx) => {
    if (idx !== targetIndex) return msg;
    const existingAnthropic =
      msg.providerOptions && typeof msg.providerOptions.anthropic === "object"
        ? (msg.providerOptions.anthropic as Record<string, unknown>)
        : {};
    return {
      ...msg,
      providerOptions: {
        ...(msg.providerOptions ?? {}),
        anthropic: {
          ...existingAnthropic,
          cacheControl: { type: "ephemeral" },
        },
      },
    } as ModelMessage;
  });
}

const NATIVE_PARALLEL_TOOLS_SECTION =
  "Tool calling discipline: when multiple independent read-only lookups are needed (for example reading a resume, listing jobs, and checking interviews), invoke all independent read-only tools together in parallel in a single step rather than one by one. Tool outputs include entity IDs (such as jobId, resumeId, stepId, questionId) so you can chain subsequent tool calls; never read raw internal UUIDs aloud to the user unless they explicitly ask for an ID. When an <opened-page ... /> pointer appears, use its entity ID with get_job or get_resume on demand if you need the full text.";

const NATIVE_TEXT_ONLY_RUNTIME_SECTION =
  "Runtime capability notice: this connected runtime currently operates in text-only mode with no Vocatrya business tools registered. Never claim to have read saved jobs or resumes or saved/updated any workspace records.";

const NATIVE_TEXT_ONLY_FEISHU_SECTION =
  "Feishu passed capability checks in Extensions, but the AI connection used for this turn cannot call Feishu tools. This runtime limit takes precedence over any Feishu tool descriptions earlier in the prompt. When the user asks what they can do with Feishu or requests an action, lead with that distinction. Describe supported Feishu actions only as available in a tool-capable conversation. To use them, suggest starting a new conversation with a tool-capable API key (BYOK) model or a ready native Codex connection. Do not ask the user to reconnect Feishu or change its permissions to fix this runtime limit.";

export function buildNativeSystemPrompt(input: {
  baseSystemPrompt: string;
  longTermMemoryLine?: string;
  toolsEnabled: boolean;
  hasVerifiedFeishuCapabilities?: boolean;
}): string {
  const sections = [input.baseSystemPrompt.trim()];
  sections.push(
    input.toolsEnabled
      ? NATIVE_PARALLEL_TOOLS_SECTION
      : NATIVE_TEXT_ONLY_RUNTIME_SECTION,
  );
  if (!input.toolsEnabled && input.hasVerifiedFeishuCapabilities) {
    sections.push(NATIVE_TEXT_ONLY_FEISHU_SECTION);
  }
  if (input.longTermMemoryLine?.trim()) {
    sections.push(input.longTermMemoryLine.trim());
  }
  return sections.filter(Boolean).join("\n\n");
}

function repairEmptyUserShells(
  modelMessages: ModelMessage[],
  sourceMessages: UIMessage[],
): ModelMessage[] {
  const originalUsers = sourceMessages.filter((m) => m.role === "user");
  let originalUserIndex = 0;
  return modelMessages.flatMap((message) => {
    if (!(Array.isArray(message.content) && message.content.length === 0)) {
      if (message.role === "user") originalUserIndex += 1;
      return [message];
    }
    if (message.role !== "user") return [];
    const original = originalUsers[originalUserIndex];
    originalUserIndex += 1;
    const filePart = original?.parts.find(isAgentFilePart);
    const imagePart = original?.parts.find(isAgentImagePart);
    const mediaPart = original?.parts.find(isAgentMediaPart);
    const content = filePart
      ? agentFilePlaceholder(filePart.data.name)
      : imagePart
        ? agentImagePlaceholder(imagePart.data.name)
        : mediaPart
          ? agentMediaPlaceholder(mediaPart.data.kind, mediaPart.data.name)
          : AGENT_PASTE_ONLY_USER_MESSAGE;
    return [{ role: "user" as const, content }];
  });
}

function appendMediaToLastUserMessage(
  modelMessages: ModelMessage[],
  mediaAttachments: AIMediaAttachment[],
): void {
  const mediaParts = mediaAttachments.map((item) => {
    const match = AI_MEDIA_DATA_URL_RE.exec(item.dataUrl);
    const bytes = match ? decodeBase64Bytes(match[2]) : null;
    if (item.type === "image") {
      return {
        type: "image" as const,
        image: bytes ?? item.dataUrl,
        mediaType: item.mediaType,
      };
    }
    return {
      type: "file" as const,
      data: bytes ?? item.dataUrl,
      mediaType: item.mediaType,
      ...(item.name ? { filename: item.name } : {}),
    };
  });
  for (let idx = modelMessages.length - 1; idx >= 0; idx -= 1) {
    if (modelMessages[idx]?.role !== "user") continue;
    const existing = modelMessages[idx].content;
    const baseParts = Array.isArray(existing)
      ? existing
      : [{ type: "text" as const, text: String(existing ?? "") }];
    modelMessages[idx] = {
      ...modelMessages[idx],
      content: [...baseParts, ...mediaParts],
    } as ModelMessage;
    break;
  }
}

export async function buildNativeModelMessages(input: {
  systemPrompt: string;
  messages: UIMessage[];
  pageContext?: PageContext;
  conversationContext?: AgentConversationContextV1;
  previousPagePointerKey?: string | null;
  pageMetadata?: DeltaPageMetadata;
  pastedText?: string;
  fileTexts?: { name: string; text: string }[];
  mediaAttachments?: AIMediaAttachment[];
  summary?: CareerDialogueContextInput["summary"];
  businessAnchorLine?: string;
  longTermMemoryLine?: string;
  handoffLine?: string;
  agentTaskId?: string | null;
  budgets?: Partial<CareerDialogueContextBudgets>;
  autoCompactTriggerTokens?: number;
  lastAssistantTimestampMs?: number | null;
  nowMs?: number;
  freshNativeFull?: boolean;
  agentRole?: string | null;
  request?: ConversationRequest;
}): Promise<{
  modelMessages: ModelMessage[];
  contextSize: CareerDialogueContextSize;
  pointerKey: string;
  needsRecompaction: boolean;
}> {
  const messages = input.messages ?? [];
  const lastIsUser = messages[messages.length - 1]?.role === "user";
  const pasteBlock =
    input.pastedText && lastIsUser ? truncateForModel(input.pastedText).block : undefined;
  const fileBlocks =
    lastIsUser && input.fileTexts?.length
      ? input.fileTexts.map((file) => ({
          name: file.name,
          block: truncateForModel(file.text).block,
        }))
      : undefined;

  const budget = buildCareerDialogueContext({
    profile: "NATIVE_STREAM",
    messages,
    pageContext: input.pageContext,
    pasteBlock,
    fileBlocks,
    summary: input.summary,
    systemText: input.systemPrompt,
    fixedOverheadText: input.systemPrompt,
    budgets: input.budgets,
    autoCompactTriggerTokens: input.autoCompactTriggerTokens,
    lastAssistantTimestampMs: input.lastAssistantTimestampMs,
    nowMs: input.nowMs,
    freshNativeFull: input.freshNativeFull,
    agentRole: input.agentRole,
    agentTaskId: input.agentTaskId,
    handoffLine: input.handoffLine,
    businessAnchorLine: input.businessAnchorLine,
    longTermMemoryLine: input.longTermMemoryLine,
  });
  if (!budget.ok) {
    throw new Error("Current user message exceeds the Career Dialogue input budget");
  }

  // Normalize unapproved/stale approval parts: when a ConversationRequest is
  // provided, any approval part not matching request.approvalToolCallId is
  // stale; when omitted (direct unit tests), keep tail approval-responded
  // intact while normalizing leftover approval-requested parts.
  const executionMessages = budget.retainedMessages.map((message) => ({
    ...message,
    parts: (message.parts ?? []).map((part) => {
      if (!isToolUIPart(part)) return part;
      const isStaleApproval =
        input.request !== undefined
          ? (part.state === "approval-responded" || part.state === "approval-requested") &&
            !admittedApprovalToolCallIds(input.request).includes(part.toolCallId)
          : part.state === "approval-requested";
      if (isStaleApproval) {
        return {
          ...part,
          state: "output-error" as const,
          input: part.input ?? {},
          approval: undefined,
          errorText:
            part.state === "approval-requested"
              ? "This proposal is awaiting a separate user decision."
              : "The earlier request stopped before this operation was saved.",
        } as UIMessage["parts"][number];
      }
      return part;
    }),
  }));

  const rawConverted = await convertToModelMessages(executionMessages);
  let modelMessages = repairEmptyUserShells(rawConverted, budget.retainedMessages);

  // §4.1 / §4.4: Compaction boundary + summary + compaction-snapshot anchors
  // placed at the start of the history region when a fresh summary is active.
  if (budget.summary) {
    const boundaryParts = [
      `[COMPACT BOUNDARY]\nEarlier conversation summary:\n${budget.summary}`,
    ];
    if (input.businessAnchorLine?.trim()) {
      boundaryParts.push(input.businessAnchorLine.trim());
    }
    modelMessages = [
      { role: "user", content: boundaryParts.join("\n\n") },
      ...modelMessages,
    ];
  }

  // Arriving turn attachments and tail delta blocks.
  if (lastIsUser && input.mediaAttachments?.length) {
    appendMediaToLastUserMessage(modelMessages, input.mediaAttachments);
  }

  if (lastIsUser && input.agentTaskId && input.handoffLine?.trim()) {
    modelMessages.push({ role: "user", content: input.handoffLine.trim() });
  }

  const pointer = buildDeltaPagePointer({
    pageContext: input.pageContext,
    conversationContext: input.conversationContext,
    previousPointerKey: input.previousPagePointerKey,
    metadata: input.pageMetadata,
  });
  if (lastIsUser && pointer.block) {
    modelMessages.push({ role: "user", content: pointer.block });
  }

  const latestSkillActivation = lastIsUser
    ? readActiveSkillMetadata(messages[messages.length - 1]?.metadata)
    : null;
  const historySkillActivation = activeSkillActivationFromMessages(messages);
  const activeSkillId = latestSkillActivation !== null
    ? latestSkillActivation.skillId
    : historySkillActivation !== null
      ? historySkillActivation.skillId
      : input.conversationContext?.activeSkillId ?? null;
  if (lastIsUser && typeof activeSkillId === "string") {
    const activeSkillBlock = buildActiveSkillBlock(activeSkillId);
    if (activeSkillBlock) {
      modelMessages.push({ role: "user", content: activeSkillBlock });
    }
  } else if (lastIsUser && latestSkillActivation?.skillId === null) {
    modelMessages.push({ role: "user", content: `<active-skill status="closed" />` });
  }

  if (lastIsUser && pasteBlock) {
    modelMessages.push({ role: "user", content: buildPasteContextMessage(pasteBlock) });
  }
  if (lastIsUser && fileBlocks?.length) {
    for (const file of fileBlocks) {
      modelMessages.push({
        role: "user",
        content: buildFileContextMessage(file.name, file.block),
      });
    }
  }

  // Mandatory pairing guard before returning to the upstream LLM.
  modelMessages = ensureToolResultPairing(modelMessages);

  return {
    modelMessages,
    contextSize: budget.size,
    pointerKey: pointer.pointerKey,
    needsRecompaction: budget.size.needsRecompaction,
  };
}
