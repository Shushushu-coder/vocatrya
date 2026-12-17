import { decodeHistory } from "./historyCodec";
import "server-only";

import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { isToolUIPart, type UIMessage } from "ai";
import prisma from "@/lib/db";
import { hashCanonical } from "@/lib/career/hash";
import {
  DETACHED_WRITE_SPECS,
  detachedConnectionMaterial,
  detachedProviderOf,
  detachedWriteInputHash,
  isDetachedToolAllowed,
  isDetachedWriteTool,
} from "./detachedWrite";
import {
  HARNESS_TASK_EVENT,
  HARNESS_TASK_KIND,
  HARNESS_TASK_STATUS,
  TERMINAL_TASK_STATUSES,
} from "@/lib/harness/types";
import { appendTaskEvent } from "@/lib/harness/taskService";
import {
  AGENT_PROPOSAL_DECISION_TTL_MS,
  AGENT_PROPOSAL_OUTCOME,
  AGENT_PROPOSAL_REASON,
  AGENT_PROPOSAL_STATUS,
  type AgentOperationProposalDTO,
  type AgentProposalDerived,
  type AgentProposalStatus,
} from "./operationProposalContract";
import { effectiveAgentToolNames } from "./toolPermissions";
import { normalizeAgentRole, type AgentRole } from "./agentRoles";
import { readMessageAgentRole } from "./unifiedChatTypes";
import {
  isLocalProposalWriteTool,
  localProposalInputHash,
  localProposalSummaryOf,
  validateLocalProposalInput,
} from "./localProposalWrite";
import { diffEditedInput, readUserEditedFields } from "./approvalEdits";
import { readAgentWriteFieldDiffs } from "./writeDiffs";
import { previewDeckWrite, previewQuestionsWrite } from "./writeDiffPreview.server";
import {
  compareOperationProposalReceiptCursors,
  normalizeOperationProposalReceiptState,
  type OperationProposalReceiptStateV1,
  type WorkspaceTruthPath,
} from "./conversationContext";

type Db = PrismaClient | Prisma.TransactionClient;

export const AGENT_WRITE_TASK_INPUT_VERSION = "1";

export class OperationProposalError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
    this.name = "OperationProposalError";
  }
}

const fail = (code: string, message?: string): never => {
  throw new OperationProposalError(code, message);
};

function parseJsonObject(json: string | null | undefined): Record<string, unknown> {
  if (!json) return {};
  try {
    const parsed = JSON.parse(json) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function userEditOfMaterial(material: Record<string, unknown>): {
  proposedInput?: Record<string, unknown>;
  userEditedFields?: Record<string, { proposed?: unknown; committed: unknown }>;
} {
  const raw = material.awgUserEdit;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const row = raw as Record<string, unknown>;
  const proposedInput =
    row.proposedInput && typeof row.proposedInput === "object" && !Array.isArray(row.proposedInput)
      ? row.proposedInput as Record<string, unknown>
      : undefined;
  const userEditedFields = readUserEditedFields(row.userEditedFields);
  return {
    ...(proposedInput ? { proposedInput } : {}),
    ...(userEditedFields ? { userEditedFields } : {}),
  };
}

// ---------------------------------------------------------------------------
// Transcript-part helpers (the part is display, the row is authority)
// ---------------------------------------------------------------------------

function toolNameOfPart(part: unknown): string | null {
  if (!part || typeof part !== "object") return null;
  const type = (part as { type?: string }).type;
  if (typeof type !== "string" || !type.startsWith("tool-")) return null;
  return type.slice("tool-".length);
}

function flipPartToResponded(
  part: UIMessage["parts"][number],
  input: { approved: boolean; reason?: string },
): void {
  const approval = isToolUIPart(part) ? part.approval : undefined;
  Object.assign(part, {
    state: "approval-responded",
    approval: {
      id: approval?.id ?? randomUUID(),
      approved: input.approved,
      ...(input.reason ? { reason: input.reason } : {}),
    },
  });
}

function parseMaterialAgentRole(materialJson: string | null | undefined): AgentRole | null {
  if (!materialJson) return null;
  try {
    const parsed = JSON.parse(materialJson) as { agentRole?: unknown };
    return normalizeAgentRole(parsed?.agentRole);
  } catch {
    return null;
  }
}

/**
 * Resolve the role whose tool ceiling authorizes approving a proposal:
 * - Legacy role-bound conversations keep `conversation.agentRole` strictly
 *   (NULL stays legacy general registry and never widens to Pilot-only writes).
 * - Unified conversations (`chatMode === "UNIFIED"`) store `agentRole = NULL`
 *   by design (D08); bind authorization to the proposal's own stamped
 *   `material.agentRole`, falling back to `conversation.activeRole` for
 *   pre-existing unified proposals created before role stamping.
 */
export function resolveProposalApprovalSurface(
  conversation: {
    chatMode?: string | null;
    agentRole: string | null;
    activeRole?: string | null;
  },
  materialJson?: string | null,
): { agentRole: AgentRole | null; voca: boolean } {
  if (conversation.chatMode !== "UNIFIED") {
    return { agentRole: normalizeAgentRole(conversation.agentRole), voca: false };
  }
  const stampedRole =
    parseMaterialAgentRole(materialJson) ??
    normalizeAgentRole(conversation.activeRole);
  // VOCA-S3 unified conversations use global Voca (agentRole=null, activeRole=null)
  // unless a historical unified proposal/conversation carries an explicit named role.
  return stampedRole
    ? { agentRole: stampedRole, voca: false }
    : { agentRole: null, voca: true };
}

export function resolveProposalApprovalRole(
  conversation: {
    chatMode?: string | null;
    agentRole: string | null;
    activeRole?: string | null;
  },
  materialJson?: string | null,
): AgentRole | null {
  return resolveProposalApprovalSurface(conversation, materialJson).agentRole;
}

// ---------------------------------------------------------------------------
// Proposal creation (finish-time, inside the finish transaction)
// ---------------------------------------------------------------------------

/**
 * Create PROPOSED rows for detached write-tool parts on the message this
 * request just produced. Only the response message is scanned — older
 * proposal-less approval parts are legacy orphans handled by reconcile,
 * never re-armed. Parts whose input fails the tool schema get no row: an
 * unexecutable proposal is marked not-continuable by the same pass.
 */
export async function createProposalsForResponseMessage(
  tx: Prisma.TransactionClient,
  input: {
    userId: string;
    conversationId: string;
    turnKey: string;
    message: UIMessage;
  },
): Promise<number> {
  const parts = input.message.parts.filter(
    (part) =>
      isToolUIPart(part) &&
      part.state === "approval-requested" &&
      isDetachedWriteTool(toolNameOfPart(part) ?? ""),
  );
  if (parts.length === 0) return 0;
  let created = 0;
  for (const part of parts) {
    if (!isToolUIPart(part)) continue;
    const toolName = toolNameOfPart(part)!;
    const spec = DETACHED_WRITE_SPECS[toolName];
    const parsed = spec?.schema.safeParse(part.input);
    if (!parsed?.success) continue;
    // The proposal binds the connection it was created under — a later
    // dispatch under a different workspace/app refuses WORKSPACE_CHANGED.
    const baseMaterial = await detachedConnectionMaterial(
      input.userId,
      toolName,
      tx,
    );
    const messageRole = readMessageAgentRole(input.message);
    const material = messageRole
      ? { ...baseMaterial, agentRole: messageRole }
      : baseMaterial;
    try {
      await tx.agentOperationProposal.create({
        data: {
          userId: input.userId,
          conversationId: input.conversationId,
          messageId: input.message.id,
          toolCallId: part.toolCallId,
          approvalId: part.approval?.id ?? randomUUID(),
          turnKey: input.turnKey,
          toolName,
          inputJson: JSON.stringify(parsed.data),
          inputHash: detachedWriteInputHash(parsed.data),
          materialJson: JSON.stringify(material),
          status: AGENT_PROPOSAL_STATUS.PROPOSED,
          expiresAt: new Date(Date.now() + AGENT_PROPOSAL_DECISION_TTL_MS),
        },
      });
      created += 1;
    } catch (error) {
      // A replayed finish lands on the same toolCallId — the winner's
      // row is authoritative, creation is idempotent.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      )
        continue;
      throw error;
    }
  }
  return created;
}

/**
 * Create a durable PROPOSED row directly from the native business MCP bridge
 * without waiting for a chat finish pass. `messageId` is intentionally null so
 * `reconcileConversationProposals` never prematurely supersedes it while the
 * native turn finishes; it remains decidable across turns, reloads & restarts
 * and still obeys delete/archive/expiry/role-surface gates.
 *
 * Idempotent within the same turn: if an active PROPOSED row with identical
 * (userId, conversationId, turnKey, toolName, inputHash) already exists, it is
 * returned instead of creating a duplicate card.
 */
export async function createNativeOperationProposal(
  db: PrismaClient,
  input: {
    userId: string;
    conversationId: string;
    turnKey: string;
    toolName: string;
    validatedInput: Record<string, unknown>;
    inputHash: string;
    material: Record<string, unknown>;
    agentRole?: string | null;
    now?: Date;
  },
): Promise<{
  id: string;
  approvalId: string;
  toolCallId: string;
  expiresAt: Date;
  reused: boolean;
}> {
  const now = input.now ?? new Date();
  const existing = await db.agentOperationProposal.findFirst({
    where: {
      userId: input.userId,
      conversationId: input.conversationId,
      turnKey: input.turnKey,
      toolName: input.toolName,
      inputHash: input.inputHash,
      status: AGENT_PROPOSAL_STATUS.PROPOSED,
      expiresAt: { gt: now },
    },
    orderBy: { createdAt: "desc" },
    select: { id: true, approvalId: true, toolCallId: true, expiresAt: true },
  });
  if (existing) {
    return { ...existing, reused: true };
  }
  const toolCallId = `native-mcp-${randomUUID()}`;
  const approvalId = randomUUID();
  const expiresAt = new Date(now.getTime() + AGENT_PROPOSAL_DECISION_TTL_MS);
  const stampedRole = normalizeAgentRole(input.agentRole);
  const material = stampedRole
    ? { ...input.material, agentRole: stampedRole }
    : input.material;
  const created = await db.agentOperationProposal.create({
    data: {
      userId: input.userId,
      conversationId: input.conversationId,
      messageId: null,
      toolCallId,
      approvalId,
      turnKey: input.turnKey,
      toolName: input.toolName,
      inputJson: JSON.stringify(input.validatedInput),
      inputHash: input.inputHash,
      materialJson: JSON.stringify(material),
      status: AGENT_PROPOSAL_STATUS.PROPOSED,
      expiresAt,
    },
    select: { id: true, approvalId: true, toolCallId: true, expiresAt: true },
  });
  return { ...created, reused: false };
}

/**
 * Full-access detached external write: atomically persist the proposal row and
 * pre-authorize it into a queued AGENT_TOOL_WRITE harness task. Never claims
 * saved:true — the caller returns an honest queued receipt.
 */
export async function createAndApproveFullAccessProposal(
  db: PrismaClient,
  input: {
    userId: string;
    conversationId: string;
    turnKey: string;
    toolName: string;
    validatedInput: Record<string, unknown>;
    inputHash: string;
    material: Record<string, unknown>;
  },
): Promise<{
  proposalId: string;
  approvalId: string;
  taskId: string;
}> {
  return db.$transaction(async (tx) => {
    const toolCallId = `native-mcp-${randomUUID()}`;
    const approvalId = randomUUID();
    const expiresAt = new Date(Date.now() + AGENT_PROPOSAL_DECISION_TTL_MS);
    const created = await tx.agentOperationProposal.create({
      data: {
        userId: input.userId,
        conversationId: input.conversationId,
        messageId: null,
        toolCallId,
        approvalId,
        turnKey: input.turnKey,
        toolName: input.toolName,
        inputJson: JSON.stringify(input.validatedInput),
        inputHash: input.inputHash,
        materialJson: JSON.stringify(input.material),
        status: AGENT_PROPOSAL_STATUS.PROPOSED,
        expiresAt,
      },
      select: { id: true, approvalId: true },
    });
    const decided = await decideOperationProposalInTx(tx, {
      userId: input.userId,
      proposalId: created.id,
      decision: "approve",
      reason: "FULL_ACCESS_PREAUTHORIZED",
      mirrorPart: false,
    });
    if (decided.state !== "approved") {
      return fail("PROPOSAL_APPROVAL_FAILED");
    }
    return {
      proposalId: created.id,
      approvalId: created.approvalId,
      taskId: decided.taskId,
    };
  });
}

// ---------------------------------------------------------------------------
// Reconcile — proposal row is authority, transcript part is its display
// ---------------------------------------------------------------------------

/**
 * Align transcript parts with the proposal ledger before any admission
 * decision is computed (D3/C08):
 *  - proposal decided elsewhere → part mirrors the stored decision;
 *  - proposal expired → part reads as expired;
 *  - no proposal row (pre-H05 orphan) → part is marked not-continuable —
 *    never silently re-armed, never left to deadlock the conversation;
 *  - a PROPOSED row whose part is gone/decided is SUPERSEDED — an
 *    approval-responded part never auto-approves a row.
 */
export async function reconcileConversationProposals(
  tx: Prisma.TransactionClient,
  conversation: { id: string; userId: string },
  messages: UIMessage[],
  now: Date = new Date(),
): Promise<{ changed: boolean }> {
  let changed = false;
  const pendingToolCallIds = new Set<string>();
  for (const message of messages) {
    for (const part of message.parts) {
      if (!isToolUIPart(part)) continue;
      const toolName = toolNameOfPart(part);
      if (!toolName || !isDetachedWriteTool(toolName)) continue;
      if (part.state !== "approval-requested") continue;
      const proposal = await tx.agentOperationProposal.findUnique({
        where: { toolCallId: part.toolCallId },
      });
      if (!proposal || proposal.userId !== conversation.userId) {
        flipPartToResponded(part, {
          approved: false,
          reason: AGENT_PROPOSAL_REASON.LEGACY_NOT_CONTINUABLE,
        });
        changed = true;
        continue;
      }
      if (
        proposal.status === AGENT_PROPOSAL_STATUS.PROPOSED &&
        proposal.expiresAt <= now
      ) {
        await tx.agentOperationProposal.updateMany({
          where: { id: proposal.id, status: AGENT_PROPOSAL_STATUS.PROPOSED },
          data: { status: AGENT_PROPOSAL_STATUS.EXPIRED, revision: { increment: 1 } },
        });
        flipPartToResponded(part, {
          approved: false,
          reason: AGENT_PROPOSAL_REASON.EXPIRED,
        });
        changed = true;
        continue;
      }
      if (proposal.status === AGENT_PROPOSAL_STATUS.PROPOSED) {
        pendingToolCallIds.add(part.toolCallId);
        continue;
      }
      flipPartToResponded(part, {
        approved: proposal.status === AGENT_PROPOSAL_STATUS.APPROVED,
        reason:
          proposal.decisionReason ??
          (proposal.status === AGENT_PROPOSAL_STATUS.EXPIRED
            ? AGENT_PROPOSAL_REASON.EXPIRED
            : proposal.status),
      });
      changed = true;
    }
  }
  // A PROPOSED row with no live approval-requested part cannot collect a
  // decision — the part was decided without it or removed from the tail.
  const dead = await tx.agentOperationProposal.updateMany({
    where: {
      conversationId: conversation.id,
      status: AGENT_PROPOSAL_STATUS.PROPOSED,
      // Re-proposals carry no transcript part — they stay decidable.
      messageId: { not: null },
      toolCallId: { notIn: [...pendingToolCallIds] },
    },
    data: { status: AGENT_PROPOSAL_STATUS.SUPERSEDED, revision: { increment: 1 } },
  });
  if (dead.count > 0) changed = true;
  return { changed };
}

/** Mirror a stored decision into the transcript part, best-effort CAS. */
async function mirrorProposalDecision(
  tx: Prisma.TransactionClient,
  proposal: {
    conversationId: string | null;
    toolCallId: string;
    userId: string;
  },
  input: { approved: boolean; reason?: string },
): Promise<void> {
  if (!proposal.conversationId) return;
  const row = await tx.chatConversation.findUnique({
    where: { id: proposal.conversationId },
    select: { revision: true, activeRequestId: true, messages: true },
  });
  if (!row || row.activeRequestId !== null) return;
  const messages = JSON.parse(decodeHistory(row.messages)) as UIMessage[];
  let hit = false;
  for (const message of messages) {
    for (const part of message.parts) {
      if (
        isToolUIPart(part) &&
        part.toolCallId === proposal.toolCallId &&
        part.state === "approval-requested"
      ) {
        flipPartToResponded(part, input);
        hit = true;
      }
    }
  }
  if (!hit) return;
  await tx.chatConversation.updateMany({
    where: {
      id: proposal.conversationId,
      revision: row.revision,
      activeRequestId: null,
    },
    data: { messages: JSON.stringify(messages), revision: { increment: 1 } },
  });
}

// ---------------------------------------------------------------------------
// Decide — CAS + atomic task creation (one proposal binds at most one task)
// ---------------------------------------------------------------------------

export type ProposalDecisionResult =
  | { state: "approved"; proposalId: string; taskId: string }
  | { state: "rejected"; proposalId: string }
  | { state: "already"; proposalId: string; status: string; taskId: string | null }
  | { state: "expired"; proposalId: string };

/**
 * The only path that turns PROPOSED into a decision. Same-decision replays
 * return the stored state; opposite/concurrent decisions conflict. APPROVED
 * creates its AGENT_TOOL_WRITE task in the same transaction — approval can
 * never commit without its executor row.
 */
export async function decideOperationProposalInTx(
  tx: Prisma.TransactionClient,
  input: {
    userId: string;
    proposalId?: string;
    toolCallId?: string;
    decision: "approve" | "reject";
    reason?: string;
    editedInput?: Record<string, unknown>;
    mirrorPart?: boolean;
  },
): Promise<ProposalDecisionResult> {
  const now = new Date();
  const row = await tx.agentOperationProposal.findFirst({
    where: {
      userId: input.userId,
      ...(input.proposalId ? { id: input.proposalId } : {}),
      ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
    },
  });
  if (!row) return fail("PROPOSAL_NOT_FOUND");

  if (
    row.status === AGENT_PROPOSAL_STATUS.PROPOSED &&
    row.expiresAt <= now
  ) {
    await tx.agentOperationProposal.updateMany({
      where: { id: row.id, status: AGENT_PROPOSAL_STATUS.PROPOSED },
      data: { status: AGENT_PROPOSAL_STATUS.EXPIRED, revision: { increment: 1 } },
    });
    return { state: "expired", proposalId: row.id };
  }
  if (row.status !== AGENT_PROPOSAL_STATUS.PROPOSED) {
    const same =
      (input.decision === "approve" &&
        row.status === AGENT_PROPOSAL_STATUS.APPROVED) ||
      (input.decision === "reject" &&
        row.status === AGENT_PROPOSAL_STATUS.REJECTED);
    if (same) {
      return {
        state: "already",
        proposalId: row.id,
        status: row.status,
        taskId: row.harnessTaskId,
      };
    }
    return fail("PROPOSAL_ALREADY_DECIDED");
  }

  if (input.editedInput !== undefined) {
    if (
      input.decision !== "approve" ||
      !isLocalProposalWriteTool(row.toolName) ||
      typeof input.editedInput !== "object" ||
      input.editedInput === null ||
      Array.isArray(input.editedInput) ||
      JSON.stringify(input.editedInput).length > 100_000
    ) {
      return fail("PROPOSAL_EDIT_NOT_ALLOWED");
    }
    const proposedInput = parseJsonObject(row.inputJson);
    const material = parseJsonObject(row.materialJson);
    const validated = validateLocalProposalInput(row.toolName, input.editedInput, material);
    if (!validated.ok) return fail("PROPOSAL_INPUT_INVALID", validated.error);

    // Question-write edits may tune the approved content, but they may not
    // retarget the write or change its action: that is a different proposal,
    // and reusing the old frozen originals would make the edit an overwrite
    // vector. The surviving edit is re-previewed at decision time so durable
    // material, input hash, diffs, and duplicate badges describe exactly the
    // input being approved; the original-value CAS basis itself stays frozen.
    let committedInput = validated.data;
    let questionPreview: Awaited<ReturnType<typeof previewQuestionsWrite>> | null = null;
    if (row.toolName === "questions_write") {
      if (proposedInput.action !== validated.data.action) {
        return fail(
          "PROPOSAL_INPUT_INVALID",
          "Changing the question write action requires a new proposal.",
        );
      }
      if (
        validated.data.action === "update" &&
        proposedInput.questionId !== validated.data.questionId
      ) {
        return fail(
          "PROPOSAL_INPUT_INVALID",
          "Changing the target question requires a new proposal.",
        );
      }
      questionPreview = await previewQuestionsWrite({
        userId: input.userId,
        rawInput: validated.data,
        db: tx,
      });
      if (questionPreview.inputError) {
        return fail("PROPOSAL_INPUT_INVALID", questionPreview.inputError);
      }
      // Normally the stripped preview input is the exact approved write. The
      // all-no-op edge is different: stripping every content key would leave
      // only action+questionId, which the write schema itself rejects. Keep
      // the user's valid edited input there; the executor re-diffs it and
      // settles as an honest noChanges result.
      committedInput = questionPreview.noChanges ? validated.data : questionPreview.input;
    }

    // DECK-STUDIO-S3: identical edit-admission contract for deck writes —
    // content may be tuned, never retargeted; the decision-time re-preview
    // refreshes display material only, and the frozen originalVersions CAS
    // basis deliberately survives unchanged.
    let deckPreview: Awaited<ReturnType<typeof previewDeckWrite>> | null = null;
    if (row.toolName === "deck_write") {
      if (proposedInput.action !== validated.data.action) {
        return fail(
          "PROPOSAL_INPUT_INVALID",
          "Changing the deck write action requires a new proposal.",
        );
      }
      if (
        validated.data.action === "update" &&
        proposedInput.deckId !== validated.data.deckId
      ) {
        return fail(
          "PROPOSAL_INPUT_INVALID",
          "Changing the target deck requires a new proposal.",
        );
      }
      deckPreview = await previewDeckWrite({
        userId: input.userId,
        rawInput: validated.data,
        db: tx,
      });
      if (deckPreview.inputError) {
        return fail("PROPOSAL_INPUT_INVALID", deckPreview.inputError);
      }
      committedInput = deckPreview.noChanges ? validated.data : deckPreview.input;
    }

    const userEditedFields = diffEditedInput(proposedInput, validated.data);
    if (userEditedFields) {
      const nextInputJson = JSON.stringify(committedInput);
      const nextMaterial: Record<string, unknown> = {
        ...material,
        awgUserEdit: { proposedInput, userEditedFields },
      };
      if (questionPreview) {
        delete nextMaterial.awgFieldDiffs;
        delete nextMaterial.awgWriteTarget;
        delete nextMaterial.awgQuestionCreateItems;
        if (questionPreview.fieldDiffs.length > 0) {
          nextMaterial.awgFieldDiffs = questionPreview.fieldDiffs;
        }
        // awgOriginalVersions deliberately survives unchanged: it is the
        // proposal-freeze CAS basis. Re-freezing it at decision time would
        // legitimize a waiting-period user edit merely because the approval
        // payload itself was edited. The freeze captured every writable
        // question field, so even an edit-introduced field has a baseline.
        if (questionPreview.target) {
          nextMaterial.awgWriteTarget = questionPreview.target;
        }
        if (questionPreview.createItems?.length) {
          nextMaterial.awgQuestionCreateItems = questionPreview.createItems;
        }
      }
      if (deckPreview) {
        delete nextMaterial.awgFieldDiffs;
        delete nextMaterial.awgWriteTarget;
        if (deckPreview.fieldDiffs.length > 0) {
          nextMaterial.awgFieldDiffs = deckPreview.fieldDiffs;
        }
        // Same rule as questions: awgOriginalVersions stays frozen — the
        // preview captured every writable deck field at proposal time.
        if (deckPreview.target) {
          nextMaterial.awgWriteTarget = deckPreview.target;
        }
      }
      const inputHash = localProposalInputHash(committedInput);
      const updated = await tx.agentOperationProposal.updateMany({
        where: {
          id: row.id,
          status: AGENT_PROPOSAL_STATUS.PROPOSED,
          revision: row.revision,
        },
        data: {
          inputJson: nextInputJson,
          inputHash,
          materialJson: JSON.stringify(nextMaterial),
          revision: { increment: 1 },
        },
      });
      if (updated.count !== 1) return fail("PROPOSAL_ALREADY_DECIDED");
      row.inputJson = nextInputJson;
      row.inputHash = inputHash;
      row.materialJson = JSON.stringify(nextMaterial);
      row.revision += 1;
    }
  }

  if (input.decision === "approve") {
    if (!row.conversationId) return fail("PROPOSAL_SOURCE_DELETED");
    const conversation = await tx.chatConversation.findUnique({
      where: { id: row.conversationId },
      select: { archivedAt: true, agentRole: true, chatMode: true, activeRole: true },
    });
    if (!conversation) return fail("PROPOSAL_SOURCE_DELETED");
    if (conversation.archivedAt) return fail("PROPOSAL_SOURCE_ARCHIVED");
    // The decision binds the tool surface the source conversation/step actually
    // exposes — legacy NULL never widens; unified conversations authorize
    // against the proposal's stamped role (or activeRole fallback).
    const isLocal = isLocalProposalWriteTool(row.toolName);
    const provider = isLocal ? null : detachedProviderOf(row.toolName);
    const approvalSurface = resolveProposalApprovalSurface(conversation, row.materialJson);
    const effective = effectiveAgentToolNames({
      agentRole: approvalSurface.agentRole,
      voca: approvalSurface.voca,
      ...(provider === "feishu"
        ? { feishuTools: [row.toolName] }
        : provider === "notion"
          ? { notionTools: [row.toolName] }
          : {}),
    });
    if (!effective.includes(row.toolName)) return fail("PROPOSAL_TOOL_FORBIDDEN");
    if (!isLocal && !(await isDetachedToolAllowed(input.userId, row.toolName, tx))) {
      return fail("PROPOSAL_CONNECTION_UNAVAILABLE");
    }
  }

  const next =
    input.decision === "approve"
      ? AGENT_PROPOSAL_STATUS.APPROVED
      : AGENT_PROPOSAL_STATUS.REJECTED;
  const decided = await tx.agentOperationProposal.updateMany({
    where: {
      id: row.id,
      status: AGENT_PROPOSAL_STATUS.PROPOSED,
      revision: row.revision,
    },
    data: {
      status: next,
      decidedAt: now,
      decisionReason: input.reason ?? null,
      revision: { increment: 1 },
    },
  });
  if (decided.count !== 1) {
    const current = await tx.agentOperationProposal.findUnique({
      where: { id: row.id },
    });
    if (current && current.status !== AGENT_PROPOSAL_STATUS.PROPOSED) {
      const same =
        (input.decision === "approve" &&
          current.status === AGENT_PROPOSAL_STATUS.APPROVED) ||
        (input.decision === "reject" &&
          current.status === AGENT_PROPOSAL_STATUS.REJECTED);
      if (same) {
        return {
          state: "already",
          proposalId: current.id,
          status: current.status,
          taskId: current.harnessTaskId,
        };
      }
    }
    return fail("PROPOSAL_ALREADY_DECIDED");
  }

  if (input.decision === "reject") {
    if (input.mirrorPart !== false) {
      await mirrorProposalDecision(tx, row, {
        approved: false,
        reason: input.reason,
      });
    }
    return { state: "rejected", proposalId: row.id };
  }

  const taskInputJson = JSON.stringify({
    v: AGENT_WRITE_TASK_INPUT_VERSION,
    proposalId: row.id,
    toolName: row.toolName,
    inputHash: row.inputHash,
  });
  const task = await tx.harnessTask.create({
    data: {
      userId: input.userId,
      kind: HARNESS_TASK_KIND.AGENT_TOOL_WRITE,
      status: HARNESS_TASK_STATUS.QUEUED,
      requestKey: row.id,
      inputHash: hashCanonical({
        kind: HARNESS_TASK_KIND.AGENT_TOOL_WRITE,
        input: taskInputJson,
      }),
      inputJson: taskInputJson,
      jobOpportunityId: null,
    },
  });
  await appendTaskEvent(tx, {
    taskId: task.id,
    epoch: 0,
    type: HARNESS_TASK_EVENT.TASK_CREATED,
    payload: {
      kind: HARNESS_TASK_KIND.AGENT_TOOL_WRITE,
      proposalId: row.id,
      toolName: row.toolName,
    },
  });
  await tx.agentOperationProposal.update({
    where: { id: row.id },
    data: { harnessTaskId: task.id },
  });
  if (input.mirrorPart !== false) {
    await mirrorProposalDecision(tx, row, { approved: true });
  }
  return { state: "approved", proposalId: row.id, taskId: task.id };
}

// ---------------------------------------------------------------------------
// Withdraw / cancel boundary
// ---------------------------------------------------------------------------

/**
 * PROPOSED discards the proposal; APPROVED only withdraws while the
 * dispatch boundary has not been crossed (dispatchedAt null) — after the
 * marker the remote call may already be out and only a real outcome can
 * settle it.
 */
export async function withdrawOperationProposal(
  db: PrismaClient,
  input: { userId: string; proposalId: string },
): Promise<{ state: string }> {
  return db.$transaction(async (tx) => {
    const row = await tx.agentOperationProposal.findFirst({
      where: { id: input.proposalId, userId: input.userId },
    });
    if (!row) return fail("PROPOSAL_NOT_FOUND");
    if (row.status === AGENT_PROPOSAL_STATUS.PROPOSED) {
      const done = await tx.agentOperationProposal.updateMany({
        where: { id: row.id, status: AGENT_PROPOSAL_STATUS.PROPOSED },
        data: {
          status: AGENT_PROPOSAL_STATUS.WITHDRAWN,
          decidedAt: new Date(),
          decisionReason: AGENT_PROPOSAL_REASON.WITHDRAWN,
          revision: { increment: 1 },
        },
      });
      if (done.count !== 1) return fail("PROPOSAL_ALREADY_DECIDED");
      await mirrorProposalDecision(tx, row, {
        approved: false,
        reason: AGENT_PROPOSAL_REASON.WITHDRAWN,
      });
      return { state: "withdrawn" };
    }
    if (row.status !== AGENT_PROPOSAL_STATUS.APPROVED) {
      return { state: row.status.toLowerCase() };
    }
    if (row.dispatchedAt !== null) return fail("PROPOSAL_ALREADY_DISPATCHED");
    if (row.outcomeStatus !== null) return { state: row.outcomeStatus.toLowerCase() };
    const done = await tx.agentOperationProposal.updateMany({
      where: {
        id: row.id,
        status: AGENT_PROPOSAL_STATUS.APPROVED,
        dispatchedAt: null,
        outcomeStatus: null,
      },
      data: {
        status: AGENT_PROPOSAL_STATUS.WITHDRAWN,
        outcomeStatus: AGENT_PROPOSAL_OUTCOME.CANCELLED,
        outcomeJson: JSON.stringify({
          status: "cancelled",
          code: AGENT_PROPOSAL_REASON.WITHDRAWN,
        }),
        revision: { increment: 1 },
      },
    });
    if (done.count !== 1) return fail("PROPOSAL_ALREADY_DISPATCHED");
    if (row.harnessTaskId) {
      const now = new Date();
      const queued = await tx.harnessTask.updateMany({
        where: { id: row.harnessTaskId, status: HARNESS_TASK_STATUS.QUEUED },
        data: {
          status: HARNESS_TASK_STATUS.CANCELLED,
          cancelRequestedAt: now,
          completedAt: now,
          leaseUntil: null,
        },
      });
      if (queued.count === 1) {
        await appendTaskEvent(tx, {
          taskId: row.harnessTaskId,
          epoch: 0,
          type: HARNESS_TASK_EVENT.TASK_CANCELLED,
          payload: { source: "withdraw" },
        });
      } else {
        const running = await tx.harnessTask.updateMany({
          where: { id: row.harnessTaskId, status: HARNESS_TASK_STATUS.RUNNING },
          data: {
            status: HARNESS_TASK_STATUS.CANCELLING,
            cancelRequestedAt: now,
          },
        });
        if (running.count === 1) {
          await appendTaskEvent(tx, {
            taskId: row.harnessTaskId,
            epoch: 0,
            type: HARNESS_TASK_EVENT.CANCEL_REQUESTED,
            payload: { source: "withdraw" },
          });
        }
      }
    }
    await mirrorProposalDecision(tx, row, {
      approved: false,
      reason: AGENT_PROPOSAL_REASON.WITHDRAWN,
    });
    return { state: "withdrawn" };
  });
}

// ---------------------------------------------------------------------------
// Hard-delete lifecycle (called inside the conversation delete tx)
// ---------------------------------------------------------------------------

/**
 * Source delete vs dispatch share one race boundary: PROPOSED rows die as
 * SUPERSEDED, APPROVED-but-undispatched rows are withdrawn with their task
 * cancelled, dispatched/UNCERTAIN/terminal rows keep their evidence —
 * SetNull on conversationId is the FK's part, nothing here re-arms them.
 */
export async function prepareConversationDelete(
  tx: Prisma.TransactionClient,
  input: { userId: string; conversationId: string },
): Promise<void> {
  const rows = await tx.agentOperationProposal.findMany({
    where: { conversationId: input.conversationId, userId: input.userId },
  });
  const now = new Date();
  for (const row of rows) {
    if (row.status === AGENT_PROPOSAL_STATUS.PROPOSED) {
      await tx.agentOperationProposal.updateMany({
        where: { id: row.id, status: AGENT_PROPOSAL_STATUS.PROPOSED },
        data: {
          status: AGENT_PROPOSAL_STATUS.SUPERSEDED,
          decisionReason: AGENT_PROPOSAL_REASON.SOURCE_DELETED,
          revision: { increment: 1 },
        },
      });
    } else if (
      row.status === AGENT_PROPOSAL_STATUS.APPROVED &&
      row.dispatchedAt === null &&
      row.outcomeStatus === null
    ) {
      const done = await tx.agentOperationProposal.updateMany({
        where: {
          id: row.id,
          status: AGENT_PROPOSAL_STATUS.APPROVED,
          dispatchedAt: null,
          outcomeStatus: null,
        },
        data: {
          status: AGENT_PROPOSAL_STATUS.WITHDRAWN,
          outcomeStatus: AGENT_PROPOSAL_OUTCOME.CANCELLED,
          outcomeJson: JSON.stringify({
            status: "cancelled",
            code: AGENT_PROPOSAL_REASON.SOURCE_DELETED,
          }),
          revision: { increment: 1 },
        },
      });
      if (done.count === 1 && row.harnessTaskId) {
        const queued = await tx.harnessTask.updateMany({
          where: { id: row.harnessTaskId, status: HARNESS_TASK_STATUS.QUEUED },
          data: {
            status: HARNESS_TASK_STATUS.CANCELLED,
            cancelRequestedAt: now,
            completedAt: now,
            leaseUntil: null,
          },
        });
        if (queued.count !== 1) {
          await tx.harnessTask.updateMany({
            where: { id: row.harnessTaskId, status: HARNESS_TASK_STATUS.RUNNING },
            data: {
              status: HARNESS_TASK_STATUS.CANCELLING,
              cancelRequestedAt: now,
            },
          });
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Re-proposal / manual resolution
// ---------------------------------------------------------------------------

/**
 * A re-execution is always a new proposal bound to the old one's history.
 * "No dispatch marker" is never proof the write never went out — an
 * APPROVED row without a settled outcome (backup-restored, crashed
 * pre-settle, or UNCERTAIN) must carry the user's manual attestation
 * before it can seed a retry. Rows with a live task stay active.
 */
export async function reproposeOperation(
  db: PrismaClient,
  input: { userId: string; proposalId: string },
): Promise<{ proposalId: string }> {
  const source = await db.agentOperationProposal.findFirst({
    where: { id: input.proposalId, userId: input.userId },
  });
  if (!source) return fail("PROPOSAL_NOT_FOUND");
  const now = new Date();
  if (
    source.status === AGENT_PROPOSAL_STATUS.PROPOSED &&
    source.expiresAt > now
  ) {
    return fail("PROPOSAL_STILL_ACTIVE");
  }
  if (source.status === AGENT_PROPOSAL_STATUS.APPROVED) {
    const task = source.harnessTaskId
      ? await db.harnessTask.findUnique({
          where: { id: source.harnessTaskId },
          select: { status: true },
        })
      : null;
    const taskLive =
      task !== null &&
      (
        [
          HARNESS_TASK_STATUS.QUEUED,
          HARNESS_TASK_STATUS.RUNNING,
          HARNESS_TASK_STATUS.CANCELLING,
        ] as string[]
      ).includes(task.status);
    if (taskLive) return fail("PROPOSAL_STILL_ACTIVE");
    // Outcome is absent or unresolved: the user must attest what Notion
    // shows before a re-execution may be proposed.
    const unresolved =
      source.outcomeStatus === null ||
      source.outcomeStatus === AGENT_PROPOSAL_OUTCOME.UNCERTAIN;
    if (unresolved && source.manualResolution === null) {
      return fail("PROPOSAL_NEEDS_RECONCILE");
    }
  }
  const toolCallId = `repropose-${randomUUID()}`;
  const created = await db.agentOperationProposal.create({
    data: {
      userId: source.userId,
      conversationId: source.conversationId,
      messageId: null,
      toolCallId,
      approvalId: randomUUID(),
      turnKey: `reproposal:${toolCallId}`,
      toolName: source.toolName,
      inputJson: source.inputJson,
      inputHash: source.inputHash,
      materialJson: source.materialJson,
      status: AGENT_PROPOSAL_STATUS.PROPOSED,
      expiresAt: new Date(Date.now() + AGENT_PROPOSAL_DECISION_TTL_MS),
      supersedesId: source.id,
    },
  });
  return { proposalId: created.id };
}

/** The user attests what Notion shows — recorded as evidence, never as a
 *  fabricated remote receipt. Attestation is accepted for UNCERTAIN
 *  outcomes and for APPROVED rows with no outcome and no live task —
 *  the backup-restore "unverified" state: no dispatch marker is not
 *  proof nothing was sent, but it is not auto-replayed either. */
export async function resolveUncertainProposal(
  db: PrismaClient,
  input: {
    userId: string;
    proposalId: string;
    resolution: "HAPPENED" | "NOT_HAPPENED" | "STILL_UNCERTAIN";
  },
): Promise<void> {
  const row = await db.agentOperationProposal.findFirst({
    where: { id: input.proposalId, userId: input.userId },
  });
  if (!row || row.status !== AGENT_PROPOSAL_STATUS.APPROVED) {
    return fail("PROPOSAL_NOT_UNCERTAIN");
  }
  let attestable = row.outcomeStatus === AGENT_PROPOSAL_OUTCOME.UNCERTAIN;
  if (!attestable && row.outcomeStatus === null) {
    const task = row.harnessTaskId
      ? await db.harnessTask.findUnique({
          where: { id: row.harnessTaskId },
          select: { status: true },
        })
      : null;
    attestable =
      task === null ||
      !(
        [
          HARNESS_TASK_STATUS.QUEUED,
          HARNESS_TASK_STATUS.RUNNING,
          HARNESS_TASK_STATUS.CANCELLING,
        ] as string[]
      ).includes(task.status);
  }
  if (!attestable) return fail("PROPOSAL_NOT_UNCERTAIN");
  const resolved = await db.agentOperationProposal.updateMany({
    where: {
      id: row.id,
      status: AGENT_PROPOSAL_STATUS.APPROVED,
    },
    data: {
      manualResolution: input.resolution,
      resolvedAt: new Date(),
    },
  });
  if (resolved.count !== 1) return fail("PROPOSAL_NOT_UNCERTAIN");
}

// ---------------------------------------------------------------------------
// Reads + DTO
// ---------------------------------------------------------------------------

type ProposalRow = Prisma.AgentOperationProposalGetPayload<object>;

function derivedOf(row: ProposalRow, task: { status: string } | null): AgentProposalDerived {
  const now = new Date();
  switch (row.status) {
    case AGENT_PROPOSAL_STATUS.PROPOSED:
      return row.expiresAt <= now ? "expired" : "pending";
    case AGENT_PROPOSAL_STATUS.APPROVED: {
      if (row.outcomeStatus === AGENT_PROPOSAL_OUTCOME.SUCCEEDED) return "succeeded";
      if (row.outcomeStatus === AGENT_PROPOSAL_OUTCOME.FAILED) return "failed";
      if (row.outcomeStatus === AGENT_PROPOSAL_OUTCOME.UNCERTAIN) return "uncertain";
      if (row.outcomeStatus === AGENT_PROPOSAL_OUTCOME.CANCELLED) return "cancelled";
      if (row.expiresAt <= now && row.dispatchedAt === null) return "expired";
      if (!task) return "unverified";
      if (task.status === HARNESS_TASK_STATUS.QUEUED) return "queued";
      if (task.status === HARNESS_TASK_STATUS.RUNNING) return "running";
      if (task.status === HARNESS_TASK_STATUS.CANCELLING) return "cancelling";
      if (task.status === HARNESS_TASK_STATUS.SUCCEEDED) return "succeeded";
      if (task.status === HARNESS_TASK_STATUS.FAILED) return "failed";
      return "cancelled";
    }
    case AGENT_PROPOSAL_STATUS.REJECTED:
      return "rejected";
    case AGENT_PROPOSAL_STATUS.WITHDRAWN:
      return "withdrawn";
    case AGENT_PROPOSAL_STATUS.SUPERSEDED:
      return "superseded";
    default:
      return "expired";
  }
}

export async function toProposalDTO(
  db: Db,
  row: ProposalRow,
): Promise<AgentOperationProposalDTO> {
  const [task, conversation] = await Promise.all([
    row.harnessTaskId
      ? db.harnessTask.findUnique({
          where: { id: row.harnessTaskId },
          select: { status: true },
        })
      : Promise.resolve(null),
    row.conversationId
      ? db.chatConversation.findUnique({
          where: { id: row.conversationId },
          select: { archivedAt: true },
        })
      : Promise.resolve(null),
  ]);
  let parsedInput: Record<string, unknown> = {};
  try {
    parsedInput = JSON.parse(row.inputJson) as Record<string, unknown>;
  } catch {
    // Corrupt rows display as empty input rather than crashing the card.
  }
  let outcome: unknown = null;
  try {
    outcome = row.outcomeJson ? JSON.parse(row.outcomeJson) : null;
  } catch {
    outcome = null;
  }
  const summary =
    DETACHED_WRITE_SPECS[row.toolName]?.summaryOf(parsedInput) ??
    (isLocalProposalWriteTool(row.toolName)
      ? localProposalSummaryOf(row.toolName, parsedInput)
      : {});
  const material = parseJsonObject(row.materialJson);
  const userEdit = userEditOfMaterial(material);
  const fieldDiffs = readAgentWriteFieldDiffs(material.awgFieldDiffs);
  const writeTarget =
    material.awgWriteTarget && typeof material.awgWriteTarget === "object" && !Array.isArray(material.awgWriteTarget)
      ? Object.fromEntries(
          Object.entries(material.awgWriteTarget as Record<string, unknown>)
            .filter((entry): entry is [string, string | null] => typeof entry[1] === "string" || entry[1] === null)
            .slice(0, 10),
        )
      : undefined;
  const derivedEvidence = material.awgDerivedEvidence && typeof material.awgDerivedEvidence === "object" && !Array.isArray(material.awgDerivedEvidence)
    ? Object.fromEntries(
        Object.entries(material.awgDerivedEvidence as Record<string, unknown>)
          .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].trim().length > 0)
          .slice(0, 20),
      )
    : undefined;
  const createItems = Array.isArray(material.awgQuestionCreateItems)
    ? (material.awgQuestionCreateItems as unknown[]).flatMap((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return [];
        const row = item as Record<string, unknown>;
        return typeof row.index === "number" && typeof row.question === "string"
          ? [{ index: row.index, question: row.question, duplicate: row.duplicate === true }]
          : [];
      }).slice(0, 200)
    : undefined;
  return {
    id: row.id,
    toolName: row.toolName,
    status: row.status as AgentProposalStatus,
    derived: derivedOf(row, task),
    revision: row.revision,
    input: parsedInput,
    ...(userEdit.proposedInput ? { proposedInput: userEdit.proposedInput } : {}),
    ...(userEdit.userEditedFields ? { userEditedFields: userEdit.userEditedFields } : {}),
    ...(fieldDiffs.length ? { fieldDiffs } : {}),
    ...(derivedEvidence && Object.keys(derivedEvidence).length ? { derivedEvidence } : {}),
    ...(writeTarget && Object.keys(writeTarget).length ? { writeTarget } : {}),
    ...(createItems && createItems.length ? { createItems } : {}),
    target: summary.target,
    contentSummary: summary.content,
    conversationId: row.conversationId,
    sourceArchived: conversation?.archivedAt != null,
    approvalId: row.approvalId,
    toolCallId: row.toolCallId,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    decidedAt: row.decidedAt?.toISOString() ?? null,
    decisionReason: row.decisionReason,
    dispatched: row.dispatchedAt !== null,
    taskId: row.harnessTaskId,
    taskStatus: task?.status ?? null,
    outcomeStatus: (row.outcomeStatus as AgentOperationProposalDTO["outcomeStatus"]) ?? null,
    outcome,
    manualResolution: row.manualResolution,
    supersedesId: row.supersedesId,
  };
}

export async function expireStaleProposals(
  db: Db,
  userId: string,
): Promise<void> {
  await db.agentOperationProposal.updateMany({
    where: {
      userId,
      status: AGENT_PROPOSAL_STATUS.PROPOSED,
      expiresAt: { lte: new Date() },
    },
    data: { status: AGENT_PROPOSAL_STATUS.EXPIRED, revision: { increment: 1 } },
  });
}

export type OperationProposalReceiptDecision =
  | "approved"
  | "approved_edit"
  | "rejected"
  | "withdrawn"
  | "expired"
  | "superseded";

export type OperationProposalReceiptOutcome =
  | "succeeded"
  | "noChanges"
  | "partial"
  | "conflict"
  | "failed"
  | "uncertain"
  | "cancelled"
  | "rejected"
  | "withdrawn"
  | "expired"
  | "superseded";

/** deterministic, bounded receipt selected for one model-turn tail. Identity
 * is always `(proposalId, revision)`; target/entity fields are evidence for
 * verification, never a replay command. */
export type OperationProposalReceipt = {
  proposalId: string;
  revision: number;
  toolName: string;
  decision: OperationProposalReceiptDecision;
  outcome: OperationProposalReceiptOutcome;
  outcomeStatus: string | null;
  edited: boolean;
  editedFields: string[];
  noChanges: boolean;
  partial: boolean;
  conflict: boolean;
  conflictFields: string[];
  entity?: string;
  entityId?: string;
  entityIds?: string[];
  target?: string;
  contentSummary?: string;
  changedFields: string[];
  detail?: string;
  terminalAt: string;
};

function objectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function shortReceiptText(value: unknown, max = 180): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > max ? `${normalized.slice(0, max - 1)}…` : normalized;
}

function receiptDecisionOf(dto: AgentOperationProposalDTO): OperationProposalReceiptDecision {
  switch (dto.status) {
    case AGENT_PROPOSAL_STATUS.REJECTED:
      return "rejected";
    case AGENT_PROPOSAL_STATUS.WITHDRAWN:
      return "withdrawn";
    case AGENT_PROPOSAL_STATUS.EXPIRED:
      return "expired";
    case AGENT_PROPOSAL_STATUS.SUPERSEDED:
      return "superseded";
    default:
      return dto.userEditedFields && Object.keys(dto.userEditedFields).length > 0
        ? "approved_edit"
        : "approved";
  }
}

function receiptFlags(outcome: unknown): { noChanges: boolean; partial: boolean; conflict: boolean } {
  const row = objectRecord(outcome);
  const items = Array.isArray(row.items) ? row.items : [];
  const partial =
    row.partial === true ||
    (typeof row.failedCount === "number" && row.failedCount > 0) ||
    items.some((item) => objectRecord(item).status === "failed");
  const conflict = Array.isArray(row.conflictFields) && row.conflictFields.length > 0;
  const batchNoChanges =
    row.action === "create" &&
    row.createdCount === 0 &&
    typeof row.duplicateCount === "number" &&
    (typeof row.failedCount !== "number" || row.failedCount === 0);
  return {
    noChanges: row.noChanges === true || batchNoChanges,
    partial,
    conflict,
  };
}

function receiptOutcomeOf(dto: AgentOperationProposalDTO): OperationProposalReceiptOutcome {
  if (dto.status === AGENT_PROPOSAL_STATUS.REJECTED) return "rejected";
  if (dto.status === AGENT_PROPOSAL_STATUS.WITHDRAWN) return "withdrawn";
  if (dto.status === AGENT_PROPOSAL_STATUS.EXPIRED) return "expired";
  if (dto.status === AGENT_PROPOSAL_STATUS.SUPERSEDED) return "superseded";
  // An approved row can expire before the dispatch boundary without a status
  // rewrite; that derived terminal state is still a deliverable receipt.
  if (dto.derived === "expired") return "expired";
  const flags = receiptFlags(dto.outcome);
  if (dto.outcomeStatus === AGENT_PROPOSAL_OUTCOME.UNCERTAIN) return "uncertain";
  if (dto.outcomeStatus === AGENT_PROPOSAL_OUTCOME.CANCELLED) return "cancelled";
  if (flags.conflict) return "conflict";
  if (flags.partial) return "partial";
  if (dto.outcomeStatus === AGENT_PROPOSAL_OUTCOME.FAILED) return "failed";
  if (flags.noChanges) return "noChanges";
  return "succeeded";
}

function receiptEntityOf(dto: AgentOperationProposalDTO): { entity?: string; entityId?: string; entityIds?: string[] } {
  const input = objectRecord(dto.input);
  const outcome = objectRecord(dto.outcome);
  const questionItemIds = Array.isArray(outcome.items)
    ? [...new Set(outcome.items.flatMap((value) => {
        const item = objectRecord(value);
        const id = firstNonEmptyString(item.questionId, item.existingQuestionId);
        return id ? [id] : [];
      }))].slice(0, 4)
    : [];
  const singleQuestionItem = questionItemIds.length === 1 ? questionItemIds[0] : undefined;
  const pair = (entity: string, id: string | undefined) =>
    id ? { entity, entityId: id } : {};
  if (dto.toolName === "questions_write") {
    const one = firstNonEmptyString(outcome.questionId, input.questionId, singleQuestionItem);
    if (one) return pair("question", one);
    return questionItemIds.length > 0 ? { entity: "question", entityIds: questionItemIds } : {};
  }
  if (dto.toolName === "deck_write") {
    return pair("deck", firstNonEmptyString(outcome.deckId, input.deckId));
  }
  if (["add_job", "update_job", "update_application_status", "match_job"].includes(dto.toolName)) {
    return pair("job", firstNonEmptyString(outcome.jobId, outcome.jobOpportunityId, input.jobId, input.jobOpportunityId));
  }
  if (dto.toolName === "task_write") {
    return pair("task", firstNonEmptyString(outcome.taskId, input.taskId));
  }
  if (dto.toolName === "job_note_write") {
    return pair("job_note", firstNonEmptyString(outcome.noteId, input.noteId));
  }
  if (dto.toolName === "resume_variant_write") {
    return pair("resume_variant", firstNonEmptyString(outcome.variantId, input.variantId));
  }
  if (dto.toolName === "automation_write") {
    return pair("automation", firstNonEmptyString(outcome.automationId, input.automationId));
  }
  if (dto.toolName === "today_plan") return { entity: "today_plan" };
  if (dto.toolName === "update_application_profile") return { entity: "profile" };
  if (dto.toolName === "interview_write") {
    return pair("interview", firstNonEmptyString(outcome.stepId, input.stepId));
  }
  if (dto.toolName === "reminder_write") {
    return pair("reminder", firstNonEmptyString(outcome.reminderId, input.reminderId));
  }
  if (dto.toolName === "save_contact") {
    return pair("contact", firstNonEmptyString(outcome.contactId, input.contactId));
  }
  const detachedProvider = detachedProviderOf(dto.toolName);
  if (detachedProvider === "notion") {
    const inputTargets = Array.isArray(input.targets)
      ? input.targets.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      : [];
    const outcomeIds = Array.isArray(outcome.pageIds)
      ? outcome.pageIds.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      : [];
    const ids = [...new Set([...outcomeIds, ...inputTargets])].slice(0, 4);
    const one = firstNonEmptyString(outcome.pageId, input.target, ids[0]);
    if (one) return pair("notion_page", one);
    return ids.length > 0 ? { entity: "notion_page", entityIds: ids } : {};
  }
  if (detachedProvider === "feishu") {
    return pair("feishu_doc", firstNonEmptyString(outcome.documentId, input.target));
  }
  return {};
}

function receiptTargetAndContent(dto: AgentOperationProposalDTO): { target?: string; contentSummary?: string } {
  if (dto.target || dto.contentSummary) {
    return {
      ...(dto.target ? { target: dto.target } : {}),
      ...(dto.contentSummary ? { contentSummary: dto.contentSummary } : {}),
    };
  }
  const input = objectRecord(dto.input);
  const outcome = objectRecord(dto.outcome);
  if (!detachedProviderOf(dto.toolName)) return {};
  const inputTargets = Array.isArray(input.targets)
    ? input.targets.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];
  const folderToken = firstNonEmptyString(input.folderToken);
  const properties = objectRecord(input.properties);
  const propertyFields = Object.keys(properties).filter(Boolean).slice(0, 8);
  const editCount = Array.isArray(input.edits) && input.edits.length > 0
    ? `${input.edits.length} edit${input.edits.length === 1 ? "" : "s"}`
    : undefined;
  return {
    target: firstNonEmptyString(
      input.target,
      inputTargets.length > 0 ? inputTargets.slice(0, 4).join(", ") : undefined,
      outcome.title,
      input.title,
      outcome.pageId,
      outcome.documentId,
      folderToken ? `folder:${folderToken}` : undefined,
      outcome.url,
    ),
    contentSummary: firstNonEmptyString(
      input.content,
      input.title,
      propertyFields.length > 0 ? `fields: ${propertyFields.join(", ")}` : undefined,
      editCount,
    ),
  };
}

function receiptBatchDetail(outcome: unknown): string | undefined {
  const row = objectRecord(outcome);
  const counts = [
    typeof row.createdCount === "number" ? `created=${row.createdCount}` : "",
    typeof row.duplicateCount === "number" ? `duplicates=${row.duplicateCount}` : "",
    typeof row.failedCount === "number" ? `failed=${row.failedCount}` : "",
  ].filter(Boolean);
  const items = Array.isArray(row.items)
    ? row.items.slice(0, 4).map((value, fallbackIndex) => {
        const item = objectRecord(value);
        const index = typeof item.index === "number" ? item.index : fallbackIndex;
        const status = firstNonEmptyString(item.status) ?? "unknown";
        const id = firstNonEmptyString(item.questionId, item.existingQuestionId, item.deckId, item.jobId, item.taskId);
        const itemDetail = shortReceiptText(item.detail, 60);
        return `item${index}=${status}${id ? `:${id}` : ""}${itemDetail ? ` (${itemDetail})` : ""}`;
      })
    : [];
  const detail = [...counts, ...items].join(" ").trim();
  return detail || undefined;
}

function receiptChangedFields(dto: AgentOperationProposalDTO): string[] {
  const outcome = objectRecord(dto.outcome);
  const outcomeHasChangedFields = Array.isArray(outcome.changedFields);
  const fromOutcome = outcomeHasChangedFields
    ? (outcome.changedFields as unknown[]).filter((field): field is string => typeof field === "string" && field.trim().length > 0)
    : [];
  const flags = receiptFlags(dto.outcome);
  // Approval-time diffs describe what was proposed, not what persisted. They
  // are only a fallback for a clean successful outcome that omitted its own
  // field receipt — never for noChanges, partial/conflict or any failure.
  const fromDiffs = !outcomeHasChangedFields &&
    dto.outcomeStatus === AGENT_PROPOSAL_OUTCOME.SUCCEEDED &&
    !flags.noChanges &&
    !flags.partial &&
    !flags.conflict &&
    Array.isArray(dto.fieldDiffs)
    ? dto.fieldDiffs.map((row) => row.field).filter((field) => typeof field === "string" && field.trim().length > 0)
    : [];
  return [...new Set([...fromOutcome, ...fromDiffs])].slice(0, 12);
}

function receiptFromDTO(dto: AgentOperationProposalDTO, terminalAt: string): OperationProposalReceipt {
  const outcome = objectRecord(dto.outcome);
  const flags = receiptFlags(dto.outcome);
  const editedFields = Object.keys(dto.userEditedFields ?? {})
    .filter((field) => field.trim().length > 0)
    .slice(0, 12);
  const detail = [
    receiptBatchDetail(outcome),
    shortReceiptText(outcome.detail, 100),
    shortReceiptText(outcome.validationError, 100),
    shortReceiptText(outcome.message, 100),
    shortReceiptText(outcome.error, 100),
    shortReceiptText(dto.decisionReason, 100),
  ].filter((value): value is string => Boolean(value)).join(" | ") || undefined;
  const targetContent = receiptTargetAndContent(dto);
  return {
    proposalId: dto.id,
    revision: dto.revision,
    toolName: dto.toolName,
    decision: receiptDecisionOf(dto),
    outcome: receiptOutcomeOf(dto),
    outcomeStatus: dto.outcomeStatus,
    edited: editedFields.length > 0,
    editedFields,
    noChanges: flags.noChanges,
    partial: flags.partial,
    conflict: flags.conflict,
    conflictFields: Array.isArray(outcome.conflictFields)
      ? outcome.conflictFields.filter((field): field is string => typeof field === "string" && field.trim().length > 0).slice(0, 12)
      : [],
    ...receiptEntityOf(dto),
    ...(targetContent.target ? { target: targetContent.target } : {}),
    ...(targetContent.contentSummary ? { contentSummary: targetContent.contentSummary } : {}),
    changedFields: receiptChangedFields(dto),
    ...(detail ? { detail } : {}),
    terminalAt,
  };
}

/** Select a bounded batch of terminal durable-proposal receipts not yet
 * delivered on this execution path. Rows are ordered by their authoritative
 * terminal watermark (`updatedAt,id`, or `expiresAt,id` for approved rows that
 * expire before dispatch); keyed `(proposalId,revision,path)` dedupe is
 * enforced independently so same-question repeated proposals never collapse
 * into one entity watermark. */
export async function listUndeliveredOperationProposalReceipts(
  db: PrismaClient,
  input: {
    userId: string;
    conversationId: string;
    path: WorkspaceTruthPath;
    receiptState?: OperationProposalReceiptStateV1 | unknown;
    limit?: number;
  },
): Promise<OperationProposalReceipt[]> {
  await expireStaleProposals(db, input.userId);
  const state = normalizeOperationProposalReceiptState(input.receiptState);
  const cursor = state?.cursors?.[input.path];
  const cursorDate = cursor ? new Date(cursor.updatedAt) : null;
  const hasCursor = Boolean(cursorDate && !Number.isNaN(cursorDate.getTime()));
  const knownReceiptIds = Object.keys(state?.delivered ?? {});
  const cursorAwareWhere = hasCursor
    ? {
        OR: [
          {
            OR: [
              { updatedAt: { gt: cursorDate! } },
              { updatedAt: cursorDate!, id: { gt: cursor!.proposalId } },
            ],
          },
          { id: { in: knownReceiptIds } },
        ],
      }
    : {};
  const expiredCursorAwareWhere = hasCursor
    ? {
        OR: [
          {
            OR: [
              { expiresAt: { gt: cursorDate! } },
              { expiresAt: cursorDate!, id: { gt: cursor!.proposalId } },
            ],
          },
          { id: { in: knownReceiptIds } },
        ],
      }
    : {};
  const limit = Math.max(1, Math.min(4, input.limit ?? 4));
  // Ordinary terminal rows are watermarked by the update that made them
  // terminal. Approved-but-undispatched expiry is time-derived instead, so it
  // is queried in expiresAt order and merged below; neither row shape can
  // crowd the other one out of the bounded candidate window.
  const ordinaryRows = await db.agentOperationProposal.findMany({
    where: {
      userId: input.userId,
      conversationId: input.conversationId,
      AND: [
        {
          OR: [
            {
              status: {
                in: [
                  AGENT_PROPOSAL_STATUS.REJECTED,
                  AGENT_PROPOSAL_STATUS.WITHDRAWN,
                  AGENT_PROPOSAL_STATUS.SUPERSEDED,
                  AGENT_PROPOSAL_STATUS.EXPIRED,
                ],
              },
            },
            {
              status: AGENT_PROPOSAL_STATUS.APPROVED,
              outcomeStatus: {
                in: [
                  AGENT_PROPOSAL_OUTCOME.SUCCEEDED,
                  AGENT_PROPOSAL_OUTCOME.FAILED,
                  AGENT_PROPOSAL_OUTCOME.UNCERTAIN,
                  AGENT_PROPOSAL_OUTCOME.CANCELLED,
                ],
              },
            },
          ],
        },
        ...(hasCursor ? [cursorAwareWhere] : []),
      ],
    },
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    take: 100,
  });
  const nowMs = Date.now();
  const expiredApprovedRows = await db.agentOperationProposal.findMany({
    where: {
      userId: input.userId,
      conversationId: input.conversationId,
      status: AGENT_PROPOSAL_STATUS.APPROVED,
      outcomeStatus: null,
      dispatchedAt: null,
      expiresAt: { lte: new Date(nowMs) },
      ...expiredCursorAwareWhere,
    },
    orderBy: [{ expiresAt: "asc" }, { id: "asc" }],
    take: 100,
  });
  const rowsById = new Map<string, (typeof ordinaryRows)[number]>();
  for (const row of [...ordinaryRows, ...expiredApprovedRows]) rowsById.set(row.id, row);
  const rows = [...rowsById.values()];
  const terminalAtOfRow = (row: (typeof rows)[number]): Date =>
    row.status === AGENT_PROPOSAL_STATUS.APPROVED &&
    row.outcomeStatus === null &&
    row.dispatchedAt === null &&
    row.expiresAt.getTime() <= nowMs
      ? row.expiresAt
      : row.updatedAt;
  const undelivered = rows
    .map((row) => ({ row, terminalAt: terminalAtOfRow(row) }))
    .filter(({ row, terminalAt }) => {
      const delivered = state?.delivered[row.id];
      if (delivered && delivered.revision !== row.revision) return true;
      if (delivered) {
        // A known identity is governed only by its exact per-path delivery
        // set. The cursor is an eviction watermark for identities that have
        // fallen out of the bounded set; it must not suppress a new revision
        // or the first delivery of the same revision on the other path.
        return !delivered.paths.includes(input.path);
      }
      if (cursor) {
        const comparison = compareOperationProposalReceiptCursors(
          { updatedAt: terminalAt.toISOString(), proposalId: row.id },
          cursor,
        );
        if (comparison <= 0) return false;
      }
      return true;
    })
    .sort((left, right) => {
      const byTime = left.terminalAt.getTime() - right.terminalAt.getTime();
      return byTime !== 0 ? byTime : left.row.id.localeCompare(right.row.id);
    });
  const selected: OperationProposalReceipt[] = [];
  for (const { row, terminalAt } of undelivered.slice(0, limit)) {
    selected.push(receiptFromDTO(await toProposalDTO(db, row), terminalAt.toISOString()));
  }
  return selected;
}

export async function getOperationProposal(
  db: PrismaClient,
  input: { userId: string; proposalId?: string; approvalId?: string; toolCallId?: string },
): Promise<AgentOperationProposalDTO | null> {
  await expireStaleProposals(db, input.userId);
  const row = await db.agentOperationProposal.findFirst({
    where: {
      userId: input.userId,
      ...(input.proposalId ? { id: input.proposalId } : {}),
      ...(input.approvalId ? { approvalId: input.approvalId } : {}),
      ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
    },
  });
  return row ? toProposalDTO(db, row) : null;
}

/** Batch hydrate the durable proposals visible in one transcript. Identity is
 * always the row id; approval ids are only lookup aliases, and duplicate rows
 * are returned once even when both aliases were requested. */
export async function getOperationProposals(
  db: PrismaClient,
  input: {
    userId: string;
    proposalIds?: readonly string[];
    approvalIds?: readonly string[];
  },
): Promise<AgentOperationProposalDTO[]> {
  const proposalIds = [...new Set((input.proposalIds ?? []).filter((id) => typeof id === "string" && id.trim()))].slice(0, 50);
  const approvalIds = [...new Set((input.approvalIds ?? []).filter((id) => typeof id === "string" && id.trim()))].slice(0, 50);
  if (proposalIds.length === 0 && approvalIds.length === 0) return [];
  await expireStaleProposals(db, input.userId);
  const rows = await db.agentOperationProposal.findMany({
    where: {
      userId: input.userId,
      OR: [
        ...(proposalIds.length > 0 ? [{ id: { in: proposalIds } }] : []),
        ...(approvalIds.length > 0 ? [{ approvalId: { in: approvalIds } }] : []),
      ],
    },
    take: 100,
  });
  const seen = new Set<string>();
  const dtos: AgentOperationProposalDTO[] = [];
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    dtos.push(await toProposalDTO(db, row));
  }
  return dtos;
}

/** Pending-decision + needs-attention entries for the chat surface. */
export async function listAttentionProposals(
  db: PrismaClient,
  userId: string,
): Promise<AgentOperationProposalDTO[]> {
  await expireStaleProposals(db, userId);
  const rows = await db.agentOperationProposal.findMany({
    where: {
      userId,
      OR: [
        { status: AGENT_PROPOSAL_STATUS.PROPOSED },
        {
          status: AGENT_PROPOSAL_STATUS.APPROVED,
          OR: [{ outcomeStatus: null }, { outcomeStatus: AGENT_PROPOSAL_OUTCOME.UNCERTAIN }],
        },
      ],
    },
    orderBy: { createdAt: "desc" },
    take: 50,
  });
  const dtos = await Promise.all(rows.map((row) => toProposalDTO(db, row)));
  return dtos.filter(
    (dto) =>
      dto.derived === "pending" ||
      dto.derived === "queued" ||
      dto.derived === "running" ||
      dto.derived === "cancelling" ||
      dto.derived === "uncertain" ||
      dto.derived === "unverified",
  );
}

/** Decide entrypoint used by the standalone actions (own transaction). */
export async function decideOperationProposal(
  db: PrismaClient,
  input: {
    userId: string;
    proposalId: string;
    decision: "approve" | "reject";
    reason?: string;
    editedInput?: Record<string, unknown>;
  },
): Promise<ProposalDecisionResult> {
  return db.$transaction(async (tx) => {
    const result = await decideOperationProposalInTx(tx, {
      userId: input.userId,
      proposalId: input.proposalId,
      decision: input.decision,
      reason: input.reason,
      editedInput: input.editedInput,
      mirrorPart: true,
    });
    // Expired reads still mirror the part so the pending card unblocks.
    if (result.state === "expired") {
      const row = await tx.agentOperationProposal.findUnique({
        where: { id: result.proposalId },
      });
      if (row) {
        await mirrorProposalDecision(tx, row, {
          approved: false,
          reason: AGENT_PROPOSAL_REASON.EXPIRED,
        });
      }
    }
    return result;
  });
}

export { isDetachedWriteTool, TERMINAL_TASK_STATUSES };
