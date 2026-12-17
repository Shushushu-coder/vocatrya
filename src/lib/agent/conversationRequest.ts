import { decodeHistory } from "./historyCodec";
import {
  contextWithObservedCaptures,
  contextWithWorkspaceTruthDelta,
  observedEntityCapturesFromToolOutput,
  parseConversationContext,
  serializeConversationContext,
  type ObservedEntityCapture,
} from "./conversationContext";
import { permissionModeOfContext, type PermissionMode } from "./preferences";
import { isLowRiskOptimisticWriteInput } from "./toolPermissions";
import { optimisticUndoMetaOf } from "./optimisticUndo";
import "server-only";
import type { Prisma, PrismaClient } from "@prisma/client";
import { getToolName, isToolUIPart, type UIMessage } from "ai";
import prisma from "@/lib/db";
import { APP_CONSTANTS } from "@/lib/constants";
import type { AIMediaAttachment } from "@/lib/ai/media";
import {
  AGENT_IMAGE_PART_TYPE,
  AGENT_MEDIA_PART_TYPE,
  isAgentImagePart,
  isAgentMediaPart,
} from "@/models/agent.model";
import {
  decodeAgentImageDataUrl,
  decodeAgentMediaDataUrl,
  imagePartMetadata,
  mediaPartMetadata,
} from "./agentImages";
import { isTodayPlanSuggestApprovalPart } from "./paste";
import {
  diffEditedInput,
  mergeUserEditedFields,
  userEditedFieldsFromPart,
} from "./approvalEdits";
import { hasWriteReceipt, regenerateTailHasWriteReceipt } from "./writeReceipt";
import { validateQuestionsWriteInput } from "./questionWrite";
import { validateDeckWriteInput } from "./deckWrite";
import { previewDeckWrite, previewQuestionsWrite } from "./writeDiffPreview.server";
import {
  createProposalsForResponseMessage,
  decideOperationProposalInTx,
  isDetachedWriteTool,
  reconcileConversationProposals,
} from "./operationProposal";
import { upsertConversationSearchDoc } from "./conversationSearchIndex.server";

// Server-side shape check for data-file parts (AWU-FILES): the composer
// builds them from endpoint-extracted text, but admission re-verifies count
// and bounds regardless — a client can put anything in newMessage.parts.
function validFileParts(parts: UIMessage["parts"]): boolean {
  const files = parts.filter(p => p.type === "data-file");
  if (files.length > APP_CONSTANTS.AGENT_FILE_MAX_PER_MESSAGE) return false;
  const slack = 1024;
  return files.every(p => {
    const d = (p as { data?: Record<string, unknown> }).data;
    return !!d &&
      typeof d.id === "string" && d.id.length > 0 &&
      typeof d.name === "string" && d.name.length > 0 && d.name.length <= 255 &&
      typeof d.mediaType === "string" &&
      typeof d.size === "number" && d.size >= 0 &&
      typeof d.chars === "number" &&
      typeof d.truncated === "boolean" &&
      typeof d.text === "string" && d.text.length > 0 &&
      d.text.length <= APP_CONSTANTS.AGENT_FILE_MAX_EXTRACTED_CHARS + slack;
  });
}

// Multimodal media inputs (images, audio, video): every wire media part must
// carry a strict `data:<mime>;base64,` dataUrl whose decoded bytes match the
// declared mediaType (magic sniff) and size, within per-message count and
// per-file byte budgets. Returns both protocol-shaped `nativeImages` (for
// Codex native sessions) and provider-neutral `mediaAttachments` (for all
// execution paths) — fail closed null otherwise.
const CODEX_NATIVE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);
function admitMultimodalInputs(parts: UIMessage["parts"]): {
  nativeImages: { type: "image"; url: string }[];
  mediaAttachments: AIMediaAttachment[];
  imageBytes: number;
  totalBytes: number;
} | null {
  const imageParts = parts.filter(isAgentImagePart);
  const mediaParts = parts.filter(isAgentMediaPart);
  if (imageParts.length + mediaParts.length > APP_CONSTANTS.AGENT_IMAGE_MAX_PER_MESSAGE) {
    return null;
  }
  const nativeImages: { type: "image"; url: string }[] = [];
  const mediaAttachments: AIMediaAttachment[] = [];
  let imageBytes = 0;
  let totalBytes = 0;
  for (const part of imageParts) {
    const dataUrl = part.data.dataUrl;
    if (typeof dataUrl !== "string" || dataUrl.length > 8 * 1024 * 1024) return null;
    const decoded = decodeAgentImageDataUrl(dataUrl);
    if (!decoded || decoded.mediaType !== part.data.mediaType || decoded.bytes.length !== part.data.size) {
      return null;
    }
    if (CODEX_NATIVE_IMAGE_MIMES.has(decoded.mediaType)) {
      nativeImages.push({ type: "image", url: dataUrl });
    }
    mediaAttachments.push({
      type: "image",
      mediaType: decoded.mediaType,
      dataUrl,
      name: part.data.name,
    });
    imageBytes += decoded.bytes.length;
    totalBytes += decoded.bytes.length;
  }
  for (const part of mediaParts) {
    const dataUrl = part.data.dataUrl;
    if (typeof dataUrl !== "string" || dataUrl.length > 28 * 1024 * 1024) return null;
    const decoded = decodeAgentMediaDataUrl(dataUrl);
    if (
      !decoded ||
      decoded.kind !== part.data.kind ||
      decoded.mediaType !== part.data.mediaType ||
      decoded.bytes.length !== part.data.size
    ) {
      return null;
    }
    mediaAttachments.push({
      type: decoded.kind,
      mediaType: decoded.mediaType,
      dataUrl,
      name: part.data.name,
    });
    totalBytes += decoded.bytes.length;
  }
  return { nativeImages, mediaAttachments, imageBytes, totalBytes };
}

// Re-validates transient wire attachments re-supplied by the client during an
// in-session regenerate / retry_step. Only permitted when the
// target turn's persisted user message actually recorded media parts (prevents
// smuggling new bytes onto a text-only turn); never persisted to SQLite.
function admitWireMediaAttachments(
  attachments: AIMediaAttachment[],
  messages: UIMessage[],
): {
  nativeImages: { type: "image"; url: string }[];
  mediaAttachments: AIMediaAttachment[];
} | null {
  if (attachments.length > APP_CONSTANTS.AGENT_IMAGE_MAX_PER_MESSAGE) {
    return null;
  }
  const latestUser = [...messages].reverse().find((m) => m.role === "user");
  const expectedMediaCount = (latestUser?.parts ?? []).filter(
    (p) => isAgentImagePart(p) || isAgentMediaPart(p),
  ).length;
  if (expectedMediaCount === 0 || attachments.length > expectedMediaCount) {
    return null;
  }
  const nativeImages: { type: "image"; url: string }[] = [];
  const mediaAttachments: AIMediaAttachment[] = [];
  for (const item of attachments) {
    if (typeof item.dataUrl !== "string") return null;
    if (item.type === "image") {
      if (item.dataUrl.length > 8 * 1024 * 1024) return null;
      const decoded = decodeAgentImageDataUrl(item.dataUrl);
      if (!decoded || decoded.mediaType !== item.mediaType) return null;
      if (CODEX_NATIVE_IMAGE_MIMES.has(decoded.mediaType)) {
        nativeImages.push({ type: "image", url: item.dataUrl });
      }
      mediaAttachments.push({
        type: "image",
        mediaType: decoded.mediaType,
        dataUrl: item.dataUrl,
        ...(item.name ? { name: item.name } : {}),
      });
    } else {
      if (item.dataUrl.length > 28 * 1024 * 1024) return null;
      const decoded = decodeAgentMediaDataUrl(item.dataUrl);
      if (
        !decoded ||
        decoded.kind !== item.type ||
        decoded.mediaType !== item.mediaType
      ) {
        return null;
      }
      mediaAttachments.push({
        type: decoded.kind,
        mediaType: decoded.mediaType,
        dataUrl: item.dataUrl,
        ...(item.name ? { name: item.name } : {}),
      });
    }
  }
  return { nativeImages, mediaAttachments };
}

// Cumulative declared bytes over already-admitted image and audio/video parts.
function conversationMediaBytes(messages: UIMessage[]): { imageBytes: number; totalBytes: number } {
  let imageBytes = 0;
  let totalBytes = 0;
  for (const message of messages) {
    for (const part of message.parts ?? []) {
      if (isAgentImagePart(part) && typeof part.data.size === "number") {
        imageBytes += part.data.size;
        totalBytes += part.data.size;
      } else if (isAgentMediaPart(part) && typeof part.data.size === "number") {
        totalBytes += part.data.size;
      }
    }
  }
  return { imageBytes, totalBytes };
}

export type ConversationErrorCode = "CONVERSATION_NOT_FOUND" | "CONVERSATION_STALE_WRITE" | "CONVERSATION_TURN_CONFLICT" | "CONVERSATION_PERSISTENCE_FAILED" | "CONVERSATION_ARCHIVED" | "CONVERSATION_ARCHIVED_CONTENT" | "NATIVE_IMAGE_INPUT_INVALID";
export class ConversationRequestError extends Error {
  constructor(readonly code: ConversationErrorCode) {
    super(code);
    this.name = "ConversationRequestError";
  }
}
export type ConversationApprovalDecision = {
  approvalId: string;
  decision: boolean;
  reason?: string;
  editedInput?: Record<string, unknown>;
};
export type ConversationOperation = {
  operation: "send" | "regenerate" | "approval" | "retry_step";
  newMessage?: UIMessage;
  targetMessageId?: string;
  approvalId?: string;
  decision?: boolean;
  reason?: string;
  editedInput?: Record<string, unknown>;
  decisions?: ConversationApprovalDecision[];
  turnId?: string;
  stepIndex?: number;
  role?: "pilot" | "insight" | "reflect";
  attachments?: AIMediaAttachment[];
};
export type ConversationRequest = {
  operation?: ConversationOperation["operation"];
  approvalToolCallId?: string;
  approvalToolCallIds?: string[];
  permissionMode?: PermissionMode;
  userId: string;
  conversationId: string;
  requestId: string;
  revision: number;
  messages: UIMessage[];
  responseMessageId: string;
  /** All assistant message ids minted during this request (1 or 2 for compound turns). */
  responseMessageIds?: string[];
  released: boolean;
  wrote: boolean;
  // Wire-only multimodal items for the turn receiving this user message —
  // never persisted anywhere; the message parts that produced them were
  // stripped of bytes at admission.
  nativeImages?: { type: "image"; url: string }[];
  mediaAttachments?: AIMediaAttachment[];
  failure?: ConversationRequestError;
  abort?: () => void;
  onCheckpoint?: () => void;
};

const fail = (code: ConversationErrorCode): never => { throw new ConversationRequestError(code); };
const APPROVAL_BOUND_TOOL_RECEIPTS = new Set([
  "add_job",
  "questions_write",
  "update_job",
  "update_application_status",
  "match_job",
  // The adopt-plan approval must settle under its own admitted toolCall.
  "today_plan",
  // Interview writes execute only inside their own admitted approval turn.
  "interview_write",
  // USER_MANUAL memory overwrites/deletes execute only inside their own
  // admitted approval turn; non-manual rules-mode upserts never reach here.
  "user_memory",
  // DECK-STUDIO-S3: deck writes execute only inside their own admitted
  // approval turn so the freeze-time CAS basis stays bound to the card.
  "deck_write",
  // EXT-NOTION writes execute only inside their own admitted approval.
  "notion_create_page",
  "notion_append_content",
  "notion_update_record",
  "notion_delete_pages",
]);
export function pendingApprovals(messages: UIMessage[]) {
  return messages.flatMap(message => message.parts.filter(isToolUIPart)
    .filter(part => part.state === "approval-requested").map(part => ({ message, part })));
}
/** D04/D06: pending approvals that strictly block new turns (excludes non-blocking today_plan draft cards). */
export function blockingPendingApprovals(messages: UIMessage[]) {
  return pendingApprovals(messages).filter(
    ({ part }) => !isTodayPlanSuggestApprovalPart(part),
  );
}
export { hasWriteReceipt };

export function admittedApprovalToolCallIds(request: ConversationRequest): string[] {
  if (request.approvalToolCallIds?.length) return request.approvalToolCallIds;
  return request.approvalToolCallId ? [request.approvalToolCallId] : [];
}

export async function admitConversationRequest(input: ConversationOperation & {
  userId: string; conversationId: string; requestId: string; expectedRevision: number;
}, db: PrismaClient = prisma): Promise<ConversationRequest> {
  try {
    const result = await db.$transaction(async tx => {
      const row = await tx.chatConversation.findFirst({ where: { id: input.conversationId, userId: input.userId } });
      if (!row) return { error: "CONVERSATION_NOT_FOUND" as const };
      // Archived conversations are read-only for AI: no send/regenerate/
      // approval admission, and no request may acquire the row.
      if (row.archivedAt) return { error: "CONVERSATION_ARCHIVED" as const };
      const now = new Date();
      if (row.activeRequestId && (!row.activeRequestExpiresAt || row.activeRequestExpiresAt <= now)) {
        const cleaned = await tx.chatConversation.updateMany({
          where: { id: row.id, userId: input.userId, revision: row.revision, activeRequestId: row.activeRequestId },
          data: { revision: { increment: 1 }, activeRequestId: null, activeRequestExpiresAt: null },
        });
        if (cleaned.count !== 1) return { error: "CONVERSATION_STALE_WRITE" as const };
        // Commit cleanup even though the caller must reload its new revision.
        return { error: "CONVERSATION_STALE_WRITE" as const };
      }
      if (row.activeRequestId) return { error: "CONVERSATION_TURN_CONFLICT" as const };
      if (row.revision !== input.expectedRevision) return { error: "CONVERSATION_STALE_WRITE" as const };
      const messages = JSON.parse(decodeHistory(row.messages)) as UIMessage[];
      // Durable proposals are the authority: externally decided proposals
      // mirror into the transcript, expired ones close out, and pre-H05
      // orphan parts are marked not-continuable instead of deadlocking.
      await reconcileConversationProposals(tx, { id: row.id, userId: row.userId }, messages);
      const pending = pendingApprovals(messages);
      const blockingTranscript = blockingPendingApprovals(messages);
      // D04/D08 (H04 D3): also enforce conversation-level blocking for active
      // native/detached PROPOSED rows (messageId may be null on native MCP Slice 2),
      // while keeping today_plan suggest draft cards non-blocking.
      const blockingProposal =
        input.operation !== "approval"
          ? await tx.agentOperationProposal.findFirst({
              where: {
                userId: input.userId,
                conversationId: row.id,
                status: "PROPOSED",
                expiresAt: { gt: now },
                toolName: { not: "today_plan" },
              },
              select: { id: true },
            })
          : null;
      const hasBlockingPending =
        blockingTranscript.length > 0 || Boolean(blockingProposal);
      let approvalToolCallId: string | undefined;
      let approvalToolCallIds: string[] | undefined;
      let approvedWriteTask = false;
      let nativeImages: ConversationRequest["nativeImages"];
      let mediaAttachments: ConversationRequest["mediaAttachments"];
      if (input.operation === "send") {
        if (hasBlockingPending) return { error: "CONVERSATION_TURN_CONFLICT" as const };
        const message = input.newMessage;
        if (!message || message.role !== "user" || !message.id || !Array.isArray(message.parts) || messages.some(m => m.id === message.id) ||
          message.parts.some(p => p.type !== "text" && p.type !== "data-paste" && p.type !== "data-file" && p.type !== AGENT_IMAGE_PART_TYPE && p.type !== AGENT_MEDIA_PART_TYPE) ||
          !validFileParts(message.parts)) return { error: "CONVERSATION_TURN_CONFLICT" as const };
        const hasMedia = message.parts.some(p => isAgentImagePart(p) || isAgentMediaPart(p));
        if (!hasMedia) {
          messages.push(message);
        } else {
          // Multimodal attachments are admitted across all AI configuration
          // paths (Native Codex, Unified, App-Orchestrated, BYOK, Managed).
          // Malformed, disguised, or over-budget inputs still fail closed.
          const admitted = admitMultimodalInputs(message.parts);
          const priorBytes = admitted ? conversationMediaBytes(messages) : null;
          const nextImageBytes = admitted && priorBytes ? priorBytes.imageBytes + admitted.imageBytes : Infinity;
          const nextTotalBytes = admitted && priorBytes ? priorBytes.totalBytes + admitted.totalBytes : Infinity;
          if (
            !admitted ||
            nextImageBytes > APP_CONSTANTS.AGENT_IMAGE_MAX_CONVERSATION_BYTES ||
            nextTotalBytes > APP_CONSTANTS.AGENT_MEDIA_MAX_CONVERSATION_BYTES
          ) {
            return { error: "NATIVE_IMAGE_INPUT_INVALID" as const };
          }
          if (admitted.nativeImages.length > 0) nativeImages = admitted.nativeImages;
          if (admitted.mediaAttachments.length > 0) mediaAttachments = admitted.mediaAttachments;
          // Persisted parts keep metadata only — the data URL rides the
          // request, never the transcript.
          messages.push({
            ...message,
            parts: message.parts.map(p =>
              isAgentImagePart(p)
                ? { ...p, data: imagePartMetadata(p.data) }
                : isAgentMediaPart(p)
                  ? { ...p, data: mediaPartMetadata(p.data) }
                  : p,
            ),
          });
        }
      } else if (input.operation === "retry_step") {
        if (hasBlockingPending || !input.turnId || input.stepIndex === undefined) {
          return { error: "CONVERSATION_TURN_CONFLICT" as const };
        }
        const step = await tx.chatTurnStep.findUnique({
          where: { turnId_stepIndex: { turnId: input.turnId, stepIndex: input.stepIndex } },
          select: { userId: true, conversationId: true, status: true },
        });
        if (!step || step.userId !== input.userId || step.conversationId !== row.id || !["FAILED", "CANCELLED"].includes(step.status)) {
          return { error: "CONVERSATION_TURN_CONFLICT" as const };
        }
        if (input.attachments?.length) {
          const admitted = admitWireMediaAttachments(input.attachments, messages);
          if (!admitted) return { error: "NATIVE_IMAGE_INPUT_INVALID" as const };
          if (admitted.nativeImages.length > 0) nativeImages = admitted.nativeImages;
          if (admitted.mediaAttachments.length > 0) mediaAttachments = admitted.mediaAttachments;
        }
      } else if (input.operation === "regenerate") {
        const index = messages.findIndex(m => m.id === input.targetMessageId);
        const tail = messages.at(-1);
        const stoppedTurn = tail?.role === "user" && (index < 0 || index === messages.length - 1);
        if (stoppedTurn) {
          if (hasBlockingPending) return { error: "CONVERSATION_TURN_CONFLICT" as const };
        } else {
          if (hasBlockingPending || index < 0 || index !== messages.length - 1 || messages[index].role !== "assistant" || regenerateTailHasWriteReceipt(messages))
            return { error: "CONVERSATION_TURN_CONFLICT" as const };
          const tailToolCallIds = messages[index].parts
            .filter(part => isToolUIPart(part) && isDetachedWriteTool(getToolName(part)))
            .map(part => (isToolUIPart(part) ? part.toolCallId : ""))
            .filter(Boolean);
          if (tailToolCallIds.length) {
            const committed = await tx.agentOperationProposal.findFirst({
              where: {
                conversationId: row.id,
                toolCallId: { in: tailToolCallIds },
                status: "APPROVED",
              },
            });
            if (committed) return { error: "CONVERSATION_TURN_CONFLICT" as const };
          }
          messages.splice(index);
        }
        if (input.attachments?.length) {
          const admitted = admitWireMediaAttachments(input.attachments, messages);
          if (!admitted) return { error: "NATIVE_IMAGE_INPUT_INVALID" as const };
          if (admitted.nativeImages.length > 0) nativeImages = admitted.nativeImages;
          if (admitted.mediaAttachments.length > 0) mediaAttachments = admitted.mediaAttachments;
        }
      } else {
        const wireDecisions: ConversationApprovalDecision[] = input.decisions ?? [
          {
            approvalId: input.approvalId ?? "",
            decision: input.decision === true,
            ...(input.reason ? { reason: input.reason } : {}),
            ...(input.editedInput ? { editedInput: input.editedInput } : {}),
          },
        ];
        const approvalIds = wireDecisions.map((item) => item.approvalId);
        if (
          wireDecisions.length < 1 ||
          wireDecisions.length > 20 ||
          new Set(approvalIds).size !== approvalIds.length ||
          wireDecisions.some((item) => !item.approvalId || typeof item.decision !== "boolean")
        ) {
          return { error: "CONVERSATION_TURN_CONFLICT" as const };
        }
        const admittedIds: string[] = [];
        const seenToolCallIds = new Set<string>();
        for (const item of wireDecisions) {
          const proposal = pending.find(p => p.part.approval?.id === item.approvalId);
          const isDraftAdopt = proposal ? isTodayPlanSuggestApprovalPart(proposal.part) : false;
          if (
            !proposal ||
            proposal.message.role !== "assistant" ||
            (!isDraftAdopt && proposal.message.id !== messages.at(-1)?.id) ||
            typeof item.decision !== "boolean" ||
            !proposal.part.toolCallId ||
            !proposal.part.type.startsWith("tool-") ||
            proposal.part.input === undefined ||
            seenToolCallIds.has(proposal.part.toolCallId)
          )
            return { error: "CONVERSATION_TURN_CONFLICT" as const };
          seenToolCallIds.add(proposal.part.toolCallId);

          const detached = isDetachedWriteTool(getToolName(proposal.part));
          if (item.editedInput !== undefined) {
            // External detached proposals are immutable by contract: the row's
            // hash is the exact remote payload the user approved. Local tool
            // inputs remain execution-validated by their tool schemas below.
            if (
              detached ||
              item.decision !== true ||
              typeof item.editedInput !== "object" ||
              item.editedInput === null ||
              Array.isArray(item.editedInput) ||
              JSON.stringify(item.editedInput).length > 100_000
            ) {
              return { error: "CONVERSATION_TURN_CONFLICT" as const };
            }
            let committedEditedInput = item.editedInput as Record<string, unknown>;
            let correctionInput = committedEditedInput;
            let questionEditPreview: Awaited<ReturnType<typeof previewQuestionsWrite>> | null = null;
            let deckEditPreview: Awaited<ReturnType<typeof previewDeckWrite>> | null = null;
            if (getToolName(proposal.part) === "questions_write") {
              // Admission revalidates the exact edited write rather than
              // freezing malformed JSON into a card that can only fail after
              // approval. The execution schema remains the final authority.
              const validatedEdit = validateQuestionsWriteInput(item.editedInput);
              if (!validatedEdit.ok) {
                return { error: "CONVERSATION_TURN_CONFLICT" as const };
              }
              const proposed = proposal.part.input && typeof proposal.part.input === "object" && !Array.isArray(proposal.part.input)
                ? proposal.part.input as Record<string, unknown>
                : {};
              const edited = validatedEdit.data as Record<string, unknown>;
              correctionInput = edited;
              // Editing may tune the approved content, but a new action or a
              // new target is a different write and must be proposed again.
              if (proposed.action !== edited.action) {
                return { error: "CONVERSATION_TURN_CONFLICT" as const };
              }
              if (proposed.action === "update" && proposed.questionId !== edited.questionId) {
                return { error: "CONVERSATION_TURN_CONFLICT" as const };
              }
              questionEditPreview = await previewQuestionsWrite({
                userId: input.userId,
                rawInput: edited,
                db: tx,
              });
              if (questionEditPreview.inputError) {
                return { error: "CONVERSATION_TURN_CONFLICT" as const };
              }
              // Strip semantic no-op fields from the committed write exactly
              // like a fresh proposal. The all-no-op edge keeps the valid
              // edited input because action+questionId alone is schema-invalid;
              // execution then settles as an honest noChanges receipt.
              committedEditedInput = (questionEditPreview.noChanges
                ? edited
                : questionEditPreview.input) as Record<string, unknown>;
            }
            if (getToolName(proposal.part) === "deck_write") {
              // DECK-STUDIO-S3: identical edit-admission contract — validate
              // the exact edited write, forbid retargeting action/deckId,
              // re-preview for display material only.
              const validatedEdit = validateDeckWriteInput(item.editedInput);
              if (!validatedEdit.ok) {
                return { error: "CONVERSATION_TURN_CONFLICT" as const };
              }
              const proposed = proposal.part.input && typeof proposal.part.input === "object" && !Array.isArray(proposal.part.input)
                ? proposal.part.input as Record<string, unknown>
                : {};
              const edited = validatedEdit.data as Record<string, unknown>;
              correctionInput = edited;
              if (proposed.action !== edited.action) {
                return { error: "CONVERSATION_TURN_CONFLICT" as const };
              }
              if (proposed.action === "update" && proposed.deckId !== edited.deckId) {
                return { error: "CONVERSATION_TURN_CONFLICT" as const };
              }
              deckEditPreview = await previewDeckWrite({
                userId: input.userId,
                rawInput: edited,
                db: tx,
              });
              if (deckEditPreview.inputError) {
                return { error: "CONVERSATION_TURN_CONFLICT" as const };
              }
              committedEditedInput = (deckEditPreview.noChanges
                ? edited
                : deckEditPreview.input) as Record<string, unknown>;
            }
            const userEditedFields = diffEditedInput(proposal.part.input, correctionInput);
            Object.assign(proposal.part, {
              input: committedEditedInput,
              ...(userEditedFields ? { userEditedFields } : {}),
            });
            const editPreview = questionEditPreview ?? deckEditPreview;
            if (editPreview) {
              const priorMetadata = proposal.part.toolMetadata && typeof proposal.part.toolMetadata === "object" && !Array.isArray(proposal.part.toolMetadata)
                ? proposal.part.toolMetadata as Record<string, unknown>
                : {};
              const priorVocatrya = priorMetadata.vocatrya && typeof priorMetadata.vocatrya === "object" && !Array.isArray(priorMetadata.vocatrya)
                ? priorMetadata.vocatrya as Record<string, unknown>
                : {};
              const nextVocatrya: Record<string, unknown> = { ...priorVocatrya };
              delete nextVocatrya.fieldDiffs;
              delete nextVocatrya.writeTarget;
              delete nextVocatrya.createItems;
              if (editPreview.fieldDiffs.length > 0) {
                nextVocatrya.fieldDiffs = editPreview.fieldDiffs;
              }
              // originalVersions deliberately survives unchanged: it is the
              // proposal-freeze CAS basis, not a decision-time re-freeze. The
              // freeze captured every writable question field, so even a field
              // first introduced by this edit already has a trusted baseline.
              if (editPreview.target) {
                nextVocatrya.writeTarget = editPreview.target;
              }
              if (questionEditPreview?.createItems?.length) {
                nextVocatrya.createItems = questionEditPreview.createItems;
              }
              Object.assign(proposal.part, {
                toolMetadata: { ...priorMetadata, vocatrya: nextVocatrya },
              });
            }
          }

          // Detached writes: the proposal row takes the decision in the same
          // transaction — an approve CAS mints the harness task here, so the
          // resumed turn's tool execute can only read real persisted state.
          if (detached) {
            const decision = await decideOperationProposalInTx(tx, {
              userId: input.userId,
              toolCallId: proposal.part.toolCallId,
              decision: item.decision ? "approve" : "reject",
              reason: item.reason,
              mirrorPart: false,
            }).catch(() => null);
            if (decision?.state === "approved") approvedWriteTask = true;
            else if (decision?.state !== "rejected")
              return { error: "CONVERSATION_TURN_CONFLICT" as const };
          }
          Object.assign(proposal.part, {
            state: "approval-responded",
            approval: {
              id: item.approvalId,
              approved: item.decision,
              ...(item.reason ? { reason: item.reason } : {}),
            },
          });
          admittedIds.push(proposal.part.toolCallId);
        }
        approvalToolCallId = admittedIds[0];
        approvalToolCallIds = admittedIds;
      }
      const updated = await tx.chatConversation.updateMany({
        where: { id: row.id, userId: input.userId, revision: input.expectedRevision, activeRequestId: null },
        data: { messages: JSON.stringify(messages), revision: { increment: 1 }, activeRequestId: input.requestId, activeRequestExpiresAt: new Date(now.getTime() + 300000) },
      });
      if (updated.count !== 1) return { error: "CONVERSATION_TURN_CONFLICT" as const };
      // M3: the admitted message joins the searchable mirror in the same
      // transaction as the transcript (3B realtime sync).
      await upsertConversationSearchDoc(tx, {
        userId: input.userId,
        conversationId: row.id,
        title: row.title,
        context: row.context,
        rawMessages: JSON.stringify(messages),
      });
      return { request: { operation: input.operation, approvalToolCallId, permissionMode: permissionModeOfContext(row.context), userId: input.userId, conversationId: row.id, requestId: input.requestId, revision: row.revision + 1, messages, responseMessageId: "", released: false, wrote: false, nativeImages, mediaAttachments, approvalToolCallIds }, kickWrite: approvedWriteTask };
    });
    if ("error" in result) return fail(result.error!);
    if (result.kickWrite) {
      void import("@/lib/harness/runner")
        .then((m) => m.kickHarnessRunner(db))
        .catch(() => undefined);
    }
    return result.request;
  } catch (error) {
    if (error instanceof ConversationRequestError) throw error;
    // SQLite may reject a concurrent transaction before its conditional write.
    if (["P1008", "P2028", "P2034"].includes((error as { code?: string }).code ?? "")) return fail("CONVERSATION_TURN_CONFLICT");
    return fail("CONVERSATION_PERSISTENCE_FAILED");
  }
}

function ownedWhere(request: ConversationRequest) {
  return { id: request.conversationId, userId: request.userId, revision: request.revision, activeRequestId: request.requestId, activeRequestExpiresAt: { gt: new Date() }, archivedAt: null };
}
// Preserve durable terminal receipts when SDK completion contains an older part.
export function mergeDurableMessages(durable: UIMessage[], incoming: UIMessage[]): UIMessage[] {
  const merged = structuredClone(durable);
  for (const message of incoming) {
    const index = merged.findIndex(m => m.id === message.id);
    if (index < 0) { merged.push(message); continue; }
    const parts = structuredClone(message.parts);
    for (const part of merged[index].parts) {
      if (!isToolUIPart(part)) continue;
      const at = parts.findIndex(p => isToolUIPart(p) && p.toolCallId === part.toolCallId);
      if (at < 0) parts.push(part);
      else if (["output-available", "output-denied", "output-error"].includes(part.state)) parts[at] = part;
    }
    merged[index] = { ...message, parts };
  }
  return merged;
}

function observedCapturesFromMessages(
  messages: readonly UIMessage[],
  skipToolCallIds: ReadonlySet<string> = new Set(),
): ObservedEntityCapture[] {
  const captures: ObservedEntityCapture[] = [];
  for (const message of messages) {
    for (const part of message.parts ?? []) {
      if (!isToolUIPart(part) || part.state !== "output-available") continue;
      if (skipToolCallIds.has(part.toolCallId)) continue;
      captures.push(...observedEntityCapturesFromToolOutput(getToolName(part), part.input, part.output));
    }
  }
  return captures;
}

function settledToolCallIds(messages: readonly UIMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    for (const part of message.parts ?? []) {
      if (isToolUIPart(part) && part.state === "output-available") ids.add(part.toolCallId);
    }
  }
  return ids;
}

// AWG-S3: only receipts settled in *this* turn advance the watermark. The
// incoming transcript also replays every historical read; re-applying those
// old OBSERVED values would clobber a newer USER_CONFIRMED watermark that a
// workspace-truth-delta recorded at the start of the turn.
function contextWithObservedMessageReceipts(
  contextRaw: string | null | undefined,
  messages: readonly UIMessage[],
  priorMessages: readonly UIMessage[] = [],
): string | undefined {
  const captures = observedCapturesFromMessages(messages, settledToolCallIds(priorMessages));
  if (captures.length === 0) return undefined;
  const context = contextWithObservedCaptures(parseConversationContext(contextRaw), captures, "OBSERVED");
  const serialized = serializeConversationContext(context);
  return serialized === (contextRaw ?? "") ? undefined : serialized;
}

export async function checkpointConversationTool<T>(request: ConversationRequest, receipt: { toolName: string; toolCallId: string; input: unknown }, mutate: (tx: Prisma.TransactionClient) => Promise<T>, db: PrismaClient = prisma): Promise<T> {
  const committed = await db.$transaction(async tx => {
    // A write CAS acquires SQLite's write lock before executing business writes.
    const acquired = await tx.chatConversation.updateMany({ where: ownedWhere(request), data: { revision: { increment: 1 } } });
    if (acquired.count !== 1) return fail("CONVERSATION_STALE_WRITE");
    const row = await tx.chatConversation.findFirst({ where: { id: request.conversationId, userId: request.userId } });
    if (!row) return fail("CONVERSATION_NOT_FOUND");
    const messages = JSON.parse(decodeHistory(row.messages)) as UIMessage[];
    const previousReceipt = messages.flatMap(m => m.parts).find(p => isToolUIPart(p) && p.toolCallId === receipt.toolCallId && p.state === "output-available");
    if (previousReceipt && isToolUIPart(previousReceipt)) {
      if (previousReceipt.type !== `tool-${receipt.toolName}` || JSON.stringify(previousReceipt.input) !== JSON.stringify(receipt.input)) return fail("CONVERSATION_TURN_CONFLICT");
      return { output: previousReceipt.output as T, messages };
    }
    // Approval-gated tools bind their execution to the admitted approval's
    // own toolCall: a stale or re-proposed call id on a different turn must
    // not inherit the earlier approval.
    if (request.operation === "approval" && APPROVAL_BOUND_TOOL_RECEIPTS.has(receipt.toolName) && !admittedApprovalToolCallIds(request).includes(receipt.toolCallId)) return fail("CONVERSATION_TURN_CONFLICT");
    const rawOutput = await mutate(tx);
    const undo = (
      receipt.toolName === "user_memory" ||
      (request.permissionMode === "rules" && isLowRiskOptimisticWriteInput(receipt.toolName, receipt.input, "rules"))
    )
      ? optimisticUndoMetaOf(receipt.toolName, receipt.input, rawOutput)
      : null;
    const output = undo && rawOutput && typeof rawOutput === "object" && !Array.isArray(rawOutput)
      ? { ...(rawOutput as Record<string, unknown>), undo } as T
      : rawOutput;
    let message = messages.find(m => m.id === request.responseMessageId);
    if (!message) { message = { id: request.responseMessageId, role: "assistant", parts: [] }; messages.push(message); }
    const at = message.parts.findIndex(p => isToolUIPart(p) && p.toolCallId === receipt.toolCallId);
    const previous = at < 0 ? undefined : message.parts[at];
    const correctedOutput = mergeUserEditedFields(output, userEditedFieldsFromPart(previous));
    const part = { ...previous, type: `tool-${receipt.toolName}`, toolCallId: receipt.toolCallId, input: receipt.input, state: "output-available", output: correctedOutput } as UIMessage["parts"][number];
    if (at < 0) message.parts.push(part); else message.parts[at] = part;
    const receiptCaptures = observedEntityCapturesFromToolOutput(receipt.toolName, receipt.input, correctedOutput);
    let nextContextObject = receiptCaptures.length > 0
      ? contextWithObservedCaptures(parseConversationContext(row.context), receiptCaptures, "OBSERVED")
      : null;
    const correctedRecord = correctedOutput && typeof correctedOutput === "object" && !Array.isArray(correctedOutput)
      ? correctedOutput as Record<string, unknown>
      : null;
    if (
      nextContextObject &&
      correctedRecord?.userEditedFields &&
      typeof correctedRecord.userEditedFields === "object" &&
      Object.keys(correctedRecord.userEditedFields as Record<string, unknown>).length > 0 &&
      Array.isArray(correctedRecord.fieldDiffs)
    ) {
      for (const capture of receiptCaptures) {
        const updatedFields: Record<string, { before: unknown; after: unknown }> = {};
        for (const diffRow of correctedRecord.fieldDiffs as Array<Record<string, unknown>>) {
          if (!diffRow || typeof diffRow.field !== "string" || diffRow.field.includes(".")) continue;
          updatedFields[diffRow.field] = { before: diffRow.before, after: diffRow.after };
        }
        nextContextObject = contextWithWorkspaceTruthDelta({
          context: nextContextObject,
          entityKey: capture.entityKey,
          source: "approval_edit",
          updatedFields,
        });
      }
    }
    const nextContext = nextContextObject ? serializeConversationContext(nextContextObject) : null;
    const saved = await tx.chatConversation.updateMany({
      where: { ...ownedWhere(request), revision: request.revision + 1 },
      data: {
        messages: JSON.stringify(messages),
        ...(nextContext && nextContext !== row.context ? { context: nextContext } : {}),
      },
    });
    if (saved.count !== 1) return fail("CONVERSATION_STALE_WRITE");
    return { output: correctedOutput, messages };
  }).catch(error => {
    const failure = error instanceof ConversationRequestError ? error : (typeof error?.code === "string" && error.code.startsWith("P")) ? new ConversationRequestError("CONVERSATION_PERSISTENCE_FAILED") : error;
    if (failure instanceof ConversationRequestError) { request.failure = failure; request.abort?.(); }
    throw failure;
  });
  request.revision += 1;
  request.messages = committed.messages;
  request.wrote = true;
  request.onCheckpoint?.();
  return committed.output;
}

export async function finishConversationRequest(request: ConversationRequest, incoming: UIMessage[], db: PrismaClient = prisma) {
  if (request.failure) throw request.failure;
  if (request.released) return fail("CONVERSATION_STALE_WRITE");
  const messages = await db.$transaction(async tx => {
    const row = await tx.chatConversation.findFirst({ where: ownedWhere(request) });
    if (!row) return fail("CONVERSATION_STALE_WRITE");
    const priorMessages = JSON.parse(decodeHistory(row.messages)) as UIMessage[];
    const finalMessages = mergeDurableMessages(priorMessages, incoming);
    // Persist a durable proposal for every detached-write approval part the
    // finished turn produced — the proposal outlives this HTTP round. Only
    // the response message mints rows; older proposal-less parts are
    // orphans for reconcile, never re-armed.
    const responseIds = new Set<string>([
      ...(request.responseMessageIds ?? []),
      ...(request.responseMessageId ? [request.responseMessageId] : []),
    ]);
    const turnKey = [...finalMessages].reverse().find(m => m.role === "user")?.id ?? "";
    for (const msgId of responseIds) {
      const responseMessage = finalMessages.find(m => m.id === msgId);
      if (!responseMessage) continue;
      await createProposalsForResponseMessage(tx, {
        userId: request.userId,
        conversationId: request.conversationId,
        turnKey,
        message: responseMessage,
      });
    }
    await reconcileConversationProposals(tx, { id: row.id, userId: row.userId }, finalMessages);
    const nextContext = contextWithObservedMessageReceipts(row.context, incoming, priorMessages);
    await tx.nativeConversationBinding.updateMany({
      where: {
        conversationId: request.conversationId,
        userId: request.userId,
        initializationState: "IN_FLIGHT",
      },
      data: { initializationState: "READY" },
    });
    const saved = await tx.chatConversation.updateMany({ where: ownedWhere(request), data: { messages: JSON.stringify(finalMessages), revision: { increment: 1 }, activeRequestId: null, activeRequestExpiresAt: null,
      ...(row.executionPath === "NATIVE_CODEX_V1" ? { nativeInitializationState: "READY" } : {}),
      ...(nextContext ? { context: nextContext } : {}),
    } });
    if (saved.count !== 1) return fail("CONVERSATION_STALE_WRITE");
    // M3: the finished turn's assistant text joins the mirror atomically.
    await upsertConversationSearchDoc(tx, {
      userId: request.userId,
      conversationId: request.conversationId,
      title: row.title,
      context: row.context,
      rawMessages: JSON.stringify(finalMessages),
    });
    return finalMessages;
  });
  request.revision += 1;
  request.messages = messages;
  request.released = true;
  return request.revision;
}

export async function cancelConversationRequest(userId: string, conversationId: string, requestId: string, db: PrismaClient = prisma) {
  return db.$transaction(async tx => {
    const row = await tx.chatConversation.findFirst({
      where: { id: conversationId, userId, activeRequestId: requestId },
      select: { id: true, executionPath: true, nativeInitializationState: true },
    });
    if (!row) return false;
    // If a native conversation already has a persisted thread binding, a
    // failed/aborted subsequent turn must return the row to READY so the next
    // user message can resume that thread. An unbound first turn stays
    // IN_FLIGHT (fail-closed) so unknown thread/start outcomes never silently
    // create a duplicate thread.
    let resetNativeReady = false;
    if (row.executionPath === "NATIVE_CODEX_V1" && row.nativeInitializationState === "IN_FLIGHT") {
      const binding = await tx.nativeConversationBinding.findFirst({
        where: { conversationId, userId },
        select: { id: true },
      });
      resetNativeReady = Boolean(binding);
    }
    // D08: also recover any per-role native bindings whose turn was aborted
    // once a threadId was already persisted.
    await tx.nativeConversationBinding.updateMany({
      where: { conversationId, userId, initializationState: "IN_FLIGHT" },
      data: { initializationState: "READY" },
    });
    const saved = await tx.chatConversation.updateMany({
      where: { id: conversationId, userId, activeRequestId: requestId },
      data: {
        revision: { increment: 1 },
        activeRequestId: null,
        activeRequestExpiresAt: null,
        ...(resetNativeReady ? { nativeInitializationState: "READY" } : {}),
      },
    });
    return saved.count === 1;
  });
}
