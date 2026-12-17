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
import {
  contextWithObservedEntityFields,
  contextWithOperationProposalReceiptDeliveries,
  contextWithWorkspaceTruthDelta,
  normalizeObservedEntityState,
  parseConversationContext,
  serializeConversationContext,
  workspaceTruthDeltaForPath,
  observedValuesEqual,
  type AgentConversationContextV1,
  type WorkspaceTruthPath,
} from "./conversationContext";
import {
  listUndeliveredOperationProposalReceipts,
  type OperationProposalReceipt,
} from "./operationProposal";
import prisma from "@/lib/db";
import type { PrismaClient } from "@prisma/client";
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


type DbLike = PrismaClient;

function compactDeltaValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return "null";
  const raw = typeof value === "string" ? value : JSON.stringify(value);
  const flat = String(raw).replace(/\s+/g, " ").trim();
  return flat.length > 80 ? `${flat.slice(0, 79)}…` : flat;
}

async function currentWorkspaceObservedFields(
  db: DbLike,
  userId: string,
  entityKey: string,
  observedFields: readonly string[],
): Promise<Record<string, unknown> | null> {
  const [kind, id] = entityKey.split(/:(.*)/);
  if (!id) return null;
  if (kind === "job") {
    const canonical = await db.jobOpportunity.findFirst({
      where: { id, userId, archivedAt: null },
      select: {
        title: true,
        locationText: true,
        employmentType: true,
        workplaceType: true,
        sourceLabel: true,
        sourceUrl: true,
        deadline: true,
        deadlineOn: true,
        salaryText: true,
        company: { select: { label: true } },
      },
    }).catch(() => null);
    if (canonical) {
      return {
        company: canonical.company.label,
        jobTitle: canonical.title,
        location: canonical.locationText,
        source: canonical.sourceLabel,
        jobType: canonical.employmentType,
        workplaceType: canonical.workplaceType,
        jobUrl: canonical.sourceUrl,
        salaryRange: canonical.salaryText,
        deadlineOn: canonical.deadlineOn,
        dueDate: canonical.deadline?.toISOString() ?? null,
      };
    }
    const legacy = await db.job.findFirst({
      where: { id, userId, Status: { isNot: { value: "archived" } } },
      select: {
        jobType: true,
        workplaceType: true,
        salaryRange: true,
        dueDate: true,
        jobUrl: true,
        Company: { select: { label: true } },
        JobTitle: { select: { label: true } },
        Location: { select: { label: true } },
        JobSource: { select: { label: true } },
      },
    }).catch(() => null);
    if (!legacy) return null;
    return {
      company: legacy.Company?.label ?? null,
      jobTitle: legacy.JobTitle?.label ?? null,
      location: legacy.Location?.label ?? null,
      source: legacy.JobSource?.label ?? null,
      jobType: legacy.jobType,
      workplaceType: legacy.workplaceType,
      jobUrl: legacy.jobUrl,
      salaryRange: legacy.salaryRange,
      dueDate: legacy.dueDate?.toISOString() ?? null,
    };
  }
  if (kind === "task") {
    const row = await db.task.findFirst({
      where: { id, userId },
      select: { title: true, description: true, status: true, priority: true, percentComplete: true, dueOn: true },
    }).catch(() => null);
    return row ? { ...row } : null;
  }
  if (kind === "interview") {
    const row = await db.applicationProcessStep.findFirst({
      where: { id, applicationAttempt: { userId } },
      select: { label: true, status: true, scheduledAt: true, result: true, interviewDetail: { select: { interviewFormat: true } } },
    }).catch(() => null);
    return row
      ? {
          label: row.label,
          status: row.status,
          scheduledAt: row.scheduledAt?.toISOString() ?? null,
          result: row.result,
          format: row.interviewDetail?.interviewFormat ?? null,
        }
      : null;
  }
  if (kind === "profile") {
    const row = id === "candidate_profile"
      ? await db.candidateProfile.findUnique({ where: { userId } }).catch(() => null)
      : id === "job_search_preference"
        ? await db.jobSearchPreference.findUnique({ where: { userId } }).catch(() => null)
        : null;
    if (!row) return null;
    const out: Record<string, unknown> = {};
    for (const field of observedFields) {
      const value = (row as Record<string, unknown>)[field];
      if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") out[field] = value;
    }
    return out;
  }
  return null;
}

/** AWG-S3 one-shot tail truth delta. Detection is deterministic: compare the
 * persisted watermark with current SQLite rows, advance the watermark to the
 * authoritative value, and mark this exact path as notified in the same
 * conversation-context update. History bytes and the system prompt are never
 * rewritten. */
export async function prepareWorkspaceTruthDelta(input: {
  userId: string;
  conversationId?: string;
  conversationContext?: AgentConversationContextV1;
  path: WorkspaceTruthPath;
  db?: DbLike;
}): Promise<{ block?: string; context?: AgentConversationContextV1 }> {
  const state = normalizeObservedEntityState(input.conversationContext?.observedEntityState);
  if (!input.conversationContext || !state) return {};
  const db = input.db ?? prisma;
  let context = input.conversationContext;
  const changedByEntity = new Map<string, Record<string, { before: unknown; after: unknown }>>();

  for (const [entityKey, fields] of Object.entries(state.observedFields).slice(0, 24)) {
    const current = await currentWorkspaceObservedFields(db, input.userId, entityKey, Object.keys(fields)).catch(() => null);
    if (!current) continue;
    const changes: Record<string, { before: unknown; after: unknown }> = {};
    const authoritative: Record<string, unknown> = {};
    for (const [field, observed] of Object.entries(fields).slice(0, 32)) {
      if (!(field in current)) continue;
      const nextValue = current[field];
      if (observedValuesEqual(observed.value, nextValue)) continue;
      changes[field] = { before: observed.value, after: nextValue };
      authoritative[field] = nextValue;
    }
    if (Object.keys(changes).length === 0) continue;
    context = contextWithObservedEntityFields({
      context,
      entityKey,
      fields: authoritative,
      authority: "USER_CONFIRMED",
    });
    context = contextWithWorkspaceTruthDelta({
      context,
      entityKey,
      source: "user_edit",
      updatedFields: changes,
    });
    changedByEntity.set(entityKey, changes);
  }

  const consumed = workspaceTruthDeltaForPath(context, input.path);
  context = consumed.context;
  if (consumed.entries.length === 0) return { context };
  const blocks = consumed.entries.slice(0, 4).map(([entityKey, entry]) => {
    const updated = Object.entries(entry.updatedFields)
      .slice(0, 12)
      .map(([field, change]) => `${field}=${compactDeltaValue(change.after)}`)
      .join(",");
    const idAttribute =
      entry.entity === "job" ? "jobId" :
      entry.entity === "question" ? "questionId" :
      entry.entity === "deck" ? "deckId" :
      entry.entity === "task" ? "taskId" :
      entry.entity === "interview" ? "stepId" :
      entry.entity === "material" ? "materialId" :
      "entityId";
    const idAttr = entry.entityId ? ` ${idAttribute}="${escapeXmlAttr(entry.entityId)}"` : "";
    return `<workspace-truth-delta entity="${escapeXmlAttr(entry.entity)}"${idAttr} updatedFields="${escapeXmlAttr(updated)}" source="${entry.source}" />`;
  });
  if (input.conversationId) {
    const serialized = serializeConversationContext(context);
    await db.chatConversation.updateMany({
      where: { id: input.conversationId, userId: input.userId },
      data: { context: serialized },
    }).catch(() => ({ count: 0 }));
  }
  return { block: blocks.join("\n"), context };
}

function receiptAttr(value: string | undefined, max = 180): string | undefined {
  if (!value?.trim()) return undefined;
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > max ? `${normalized.slice(0, max - 1)}…` : normalized;
}

/** AWR-S3 receipt tail lines. They are evidence-only records keyed by durable
 * proposal identity and revision; no tool name/input pair here is permission
 * to replay a business write. */
export function formatOperationProposalReceiptBlock(
  receipts: readonly OperationProposalReceipt[],
): string | undefined {
  if (receipts.length === 0) return undefined;
  return receipts.map((receipt) => {
    const attrs: string[] = [
      `proposalId="${escapeXmlAttr(receipt.proposalId)}"`,
      `revision="${receipt.revision}"`,
      `tool="${escapeXmlAttr(receipt.toolName)}"`,
      `decision="${receipt.decision}"`,
      `outcome="${receipt.outcome}"`,
    ];
    if (receipt.entity) attrs.push(`entity="${escapeXmlAttr(receipt.entity)}"`);
    if (receipt.entityId) attrs.push(`entityId="${escapeXmlAttr(receipt.entityId)}"`);
    if (receipt.entityIds?.length) {
      attrs.push(`entityIds="${escapeXmlAttr(receipt.entityIds.join(","))}"`);
    }
    const target = receiptAttr(receipt.target, 120);
    if (target) attrs.push(`target="${escapeXmlAttr(target)}"`);
    const summary = receiptAttr(receipt.contentSummary, 180);
    if (summary) attrs.push(`summary="${escapeXmlAttr(summary)}"`);
    if (receipt.editedFields.length > 0) {
      attrs.push(`editedFields="${escapeXmlAttr(receipt.editedFields.join(","))}"`);
    }
    if (receipt.changedFields.length > 0) {
      attrs.push(`changedFields="${escapeXmlAttr(receipt.changedFields.join(","))}"`);
    }
    if (receipt.noChanges) attrs.push(`noChanges="true"`);
    if (receipt.partial) attrs.push(`partial="true"`);
    if (receipt.conflict) attrs.push(`conflict="true"`);
    if (receipt.conflictFields.length > 0) {
      attrs.push(`conflictFields="${escapeXmlAttr(receipt.conflictFields.join(","))}"`);
    }
    const detail = receiptAttr(receipt.detail, 240);
    if (detail) attrs.push(`detail="${escapeXmlAttr(detail)}"`);
    attrs.push(`terminalAt="${escapeXmlAttr(receipt.terminalAt)}"`);
    return `<operation-proposal-receipt ${attrs.join(" ")} />`;
  }).join("\n");
}

/** Select undelivered receipts against the freshest persisted conversation
 * context available at assembly time. Selection itself writes nothing: the
 * batch is marked only after the model request/turn successfully advances. */
export async function prepareOperationProposalReceipts(input: {
  userId: string;
  conversationId?: string;
  conversationContext?: AgentConversationContextV1;
  path: WorkspaceTruthPath;
  db?: DbLike;
  limit?: number;
}): Promise<{ block?: string; receipts: OperationProposalReceipt[] }> {
  if (!input.conversationId) return { receipts: [] };
  const db = input.db ?? prisma;
  let context = input.conversationContext;
  const row = await db.chatConversation.findFirst({
    where: { id: input.conversationId, userId: input.userId },
    select: { context: true },
  }).catch(() => null);
  if (!row) return { receipts: [] };
  context = parseConversationContext(row.context);
  const receipts = await listUndeliveredOperationProposalReceipts(db, {
    userId: input.userId,
    conversationId: input.conversationId,
    path: input.path,
    receiptState: context?.operationProposalReceipts,
    limit: input.limit ?? 4,
  });
  return { block: formatOperationProposalReceiptBlock(receipts), receipts };
}

function contextJsonWithReceiptDeliveries(
  rawContext: string | null,
  context: AgentConversationContextV1,
  receipts: readonly OperationProposalReceipt[],
  path: WorkspaceTruthPath,
): string {
  const next = contextWithOperationProposalReceiptDeliveries(
    context,
    receipts.map((receipt) => ({
      proposalId: receipt.proposalId,
      revision: receipt.revision,
      path,
      terminalAt: receipt.terminalAt,
    })),
  );
  try {
    const raw = rawContext ? JSON.parse(rawContext) : null;
    if (
      raw &&
      typeof raw === "object" &&
      !Array.isArray(raw) &&
      (raw as { version?: unknown }).version === 1 &&
      Array.isArray((raw as { items?: unknown }).items)
    ) {
      // Replace only the receipt-delivery field in the freshly-read JSON.
      // Unknown/future sibling fields belong to their concurrent writers and
      // must survive every CAS retry byte-for-byte in value, not just the
      // fields the current parser already understands.
      return JSON.stringify({
        ...(raw as Record<string, unknown>),
        operationProposalReceipts: next.operationProposalReceipts,
      });
    }
  } catch {
    // Malformed stored JSON falls back to the normalized canonical shape.
  }
  return serializeConversationContext(next);
}

/** Two-phase receipt delivery marker. Every attempt rereads the current
 * context and uses the exact prior serialized context as a CAS token; on a
 * concurrent unlock/observation write the merge retries against the winner's
 * bytes instead of overwriting them. Failure leaves the batch undelivered so
 * a later user turn can resend it. */
export async function markOperationProposalReceiptsDelivered(input: {
  userId: string;
  conversationId: string;
  path: WorkspaceTruthPath;
  receipts: readonly OperationProposalReceipt[];
  db?: DbLike;
}): Promise<boolean> {
  if (input.receipts.length === 0) return true;
  const db = input.db ?? prisma;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const row = await db.chatConversation.findFirst({
      where: { id: input.conversationId, userId: input.userId },
      select: { context: true },
    }).catch(() => null);
    if (!row) return false;
    const context = parseConversationContext(row.context);
    const nextContextJson = contextJsonWithReceiptDeliveries(
      row.context,
      context,
      input.receipts,
      input.path,
    );
    const updated = await db.chatConversation.updateMany({
      where: { id: input.conversationId, userId: input.userId, context: row.context },
      data: { context: nextContextJson },
    }).catch(() => ({ count: 0 }));
    if (updated.count === 1) return true;
  }
  return false;
}

/** Shared tail assembly for AWG-S3 entity truth deltas and AWR-S3 proposal
 * receipts. Both blocks occupy the same post-history tail region in every
 * execution path; receipt delivery state is intentionally not written here. */
export async function prepareNativeTurnTailDelivery(input: {
  userId: string;
  conversationId?: string;
  conversationContext?: AgentConversationContextV1;
  path: WorkspaceTruthPath;
  db?: DbLike;
}): Promise<{
  block?: string;
  workspaceTruthDeltaBlock?: string;
  operationProposalReceiptBlock?: string;
  context?: AgentConversationContextV1;
  proposalReceipts: OperationProposalReceipt[];
}> {
  const truth = await prepareWorkspaceTruthDelta(input);
  const receipts = await prepareOperationProposalReceipts({
    ...input,
    conversationContext: truth.context ?? input.conversationContext,
  });
  const block = [truth.block, receipts.block].filter((value): value is string => Boolean(value?.trim())).join("\n");
  return {
    ...(block ? { block } : {}),
    ...(truth.block ? { workspaceTruthDeltaBlock: truth.block } : {}),
    ...(receipts.block ? { operationProposalReceiptBlock: receipts.block } : {}),
    ...(truth.context ? { context: truth.context } : {}),
    proposalReceipts: receipts.receipts,
  };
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
  workspaceTruthDeltaBlock?: string;
  operationProposalReceiptBlock?: string;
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

  if (lastIsUser && input.workspaceTruthDeltaBlock?.trim()) {
    modelMessages.push({ role: "user", content: input.workspaceTruthDeltaBlock.trim() });
  }

  if (lastIsUser && input.operationProposalReceiptBlock?.trim()) {
    modelMessages.push({ role: "user", content: input.operationProposalReceiptBlock.trim() });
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
