import { tool } from "ai";
import type { Prisma, PrismaClient } from "@prisma/client";
import {
  checkpointConversationTool,
  ConversationRequestError,
  type ConversationRequest,
} from "../conversationRequest";
import { AGENT_TOOL_DESCRIPTIONS } from "@/lib/agent/prompt";
import {
  AGENT_INTERVIEW_WRITE_ACTIONS,
  AgentInterviewWriteSchema,
  type AgentInterviewWriteInput,
} from "@/models/agent.schema";
import { applyInterviewWriteInTx } from "@/lib/agent/interviewWrite.server";
import { getUserTimeZone } from "@/lib/userSettings/timeZone.server";
import { CareerRuntimeError } from "@/lib/career/errors";
import { log } from "@/lib/telemetry";
import prisma from "@/lib/db";
import type { AgentInterviewWriteResult } from "@/models/agent.model";
import {
  consumeWriteDiffPreview,
  previewInterviewWrite,
  rememberWriteDiffPreview,
} from "../writeDiffPreview.server";
import { stripFieldEvidence, writeCasConflictPayload } from "../beforeWriteVerify";
import {
  resolveObservedEntityState,
  type ObservedEntityStateSource,
} from "../conversationContext";

const VALID_ACTIONS = new Set<string>(AGENT_INTERVIEW_WRITE_ACTIONS);

/**
 * Every call that could write is approval-gated — in every permission mode
 * (contract: interview writes never auto-run). The gate is skipped only for
 * an input that execute is already certain to reject, so a doomed call does
 * not spend a Confirm.
 */
export function buildInterviewWriteTool(
  userId: string,
  pageJobId?: string,
  options?: {
    request?: ConversationRequest;
    db?: PrismaClient;
    env?: NodeJS.ProcessEnv;
    observedEntityState?: ObservedEntityStateSource;
  },
) {
  return tool({
    description: AGENT_TOOL_DESCRIPTIONS.interview_write,
    inputSchema: AgentInterviewWriteSchema,
    needsApproval: async (input: { action?: string; jobId?: string }, approval) => {
      if (typeof input?.action !== "string" || !VALID_ACTIONS.has(input.action)) return false;
      const resolved = { ...(input as Record<string, unknown>) };
      if (resolved.jobId === undefined && pageJobId && input.action === "upsert_round") resolved.jobId = pageJobId;
      const preview = await previewInterviewWrite({ userId, rawInput: resolved, db: options?.db ?? prisma, observedEntityState: resolveObservedEntityState(options?.observedEntityState) });
      rememberWriteDiffPreview(approval.toolCallId, input ?? {}, preview);
      return !preview.noChanges && !preview.casConflict;
    },
    execute: async (raw, exec): Promise<AgentInterviewWriteResult> => {
      const parsed = AgentInterviewWriteSchema.safeParse(raw ?? {});
      if (!parsed.success) {
        return {
          status: "failed",
          action: "unknown",
          saved: false,
          message: parsed.error.issues
            .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
            .join("; "),
        };
      }
      const data = parsed.data;
      const resolved = { ...(data as Record<string, unknown>) };
      if (resolved.jobId === undefined && pageJobId && data.action === "upsert_round") {
        resolved.jobId = pageJobId;
      }
      const db = options?.db ?? prisma;
      const cachedPreview = consumeWriteDiffPreview(exec.toolCallId, raw ?? {});
      const writePreview = cachedPreview ?? await previewInterviewWrite({ userId, rawInput: resolved, db, observedEntityState: resolveObservedEntityState(options?.observedEntityState) });
      if (writePreview.casConflict) {
        return writeCasConflictPayload("interview_write", raw ?? {}, writePreview.casConflict) as AgentInterviewWriteResult;
      }
      if (writePreview.noChanges) {
        return {
          status: "ok",
          action: data.action,
          saved: true,
          stepId: writePreview.target?.stepId ?? "",
          jobId: writePreview.target?.jobId ?? "",
          noChanges: true,
          changedFields: [],
          fieldDiffs: [],
        };
      }
      const effectiveResolved = stripFieldEvidence(writePreview.input);
      const timeZone = await getUserTimeZone(userId, db).catch(() => "UTC");
      try {
        const mutate = async (tx: Prisma.TransactionClient) => {
          const result = await applyInterviewWriteInTx(
            tx,
            { userId, timeZone, env: options?.env },
            { ...effectiveResolved, action: data.action } as AgentInterviewWriteInput,
          );
          return result.status === "ok"
            ? { ...result, fieldDiffs: writePreview.fieldDiffs }
            : result;
        };
        if (options?.request) {
          return await checkpointConversationTool(
            options.request,
            {
              toolName: "interview_write",
              toolCallId: exec.toolCallId,
              input: effectiveResolved,
            },
            (tx) => mutate(tx).catch((error) => {
              if (error instanceof CareerRuntimeError) {
                return {
                  status: "failed" as const,
                  action: data.action,
                  saved: false as const,
                  code: error.code,
                  message: error.message,
                };
              }
              throw error;
            }),
          );
        }
        return await db.$transaction((tx) =>
          mutate(tx).catch((error) => {
            if (error instanceof CareerRuntimeError) {
              return {
                status: "failed" as const,
                action: data.action,
                saved: false as const,
                code: error.code,
                message: error.message,
              };
            }
            throw error;
          }),
        );
      } catch (error) {
        if (error instanceof ConversationRequestError) throw error;
        log.error("[agent-chat] interview_write failed", {
          error: String(error),
        });
        return {
          status: "failed",
          action: data.action,
          saved: false,
          message:
            "Saving the interview record failed. Try again, or edit it from the job page.",
        };
      }
    },
  });
}
