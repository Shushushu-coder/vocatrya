import type { Prisma } from "@prisma/client";
import { tool } from "ai";
import {
  checkpointConversationTool,
  ConversationRequestError,
  type ConversationRequest,
} from "../conversationRequest";
import { AGENT_TOOL_DESCRIPTIONS } from "@/lib/agent/prompt";
import {
  AgentUpdateApplicationStatusParseSchema,
  AgentUpdateApplicationStatusSchema,
} from "@/models/agent.schema";
import type { AgentUpdateApplicationStatusResult } from "@/models/agent.model";
import {
  updateAgentApplicationStatus,
  updateAgentApplicationStatusInTransaction,
} from "@/lib/career/updateAgentApplicationStatus";
import { updateAgentLegacyApplicationStatus } from "@/lib/jobs/updateAgentApplicationStatus";
import { CareerRuntimeError } from "@/lib/career/errors";
import { log } from "@/lib/telemetry";
import {
  consumeWriteDiffPreview,
  previewUpdateApplicationStatusWrite,
  rememberWriteDiffPreview,
} from "../writeDiffPreview.server";
import { writeCasConflictPayload } from "../beforeWriteVerify";
import {
  resolveObservedEntityState,
  type ObservedEntityStateSource,
} from "../conversationContext";

const SAVE_FAILED = "Updating the application progress failed. Try again, or edit it from the Jobs page.";
const NO_JOB = "No job was specified, and no job is open on the current page. Call list_jobs and pass the id of the job the user means.";
const NOT_FOUND = "That job is not available to this assistant. It may not exist, may belong to another user, or may no longer be visible in My Jobs.";
const ARCHIVED = "That job is archived. Archived jobs cannot be updated, and this tool never restores them implicitly.";

function failed(
  validationError: string,
  extra?: Partial<AgentUpdateApplicationStatusResult>,
): AgentUpdateApplicationStatusResult {
  return { updated: false, validationError, ...extra };
}

/**
 * Records application progress. Canonical runtimes also persist one process
 * step idempotently; legacy records expose only the overall status, and a
 * step-bearing legacy call is refused before any partial write.
 */
export function buildUpdateApplicationStatusTool(
  userId: string,
  pageJobId?: string,
  options?: { canonical?: boolean; request?: ConversationRequest; observedEntityState?: ObservedEntityStateSource },
) {
  const canonical = options?.canonical === true;
  return tool({
    description: canonical
      ? AGENT_TOOL_DESCRIPTIONS.update_application_status_canonical
      : AGENT_TOOL_DESCRIPTIONS.update_application_status,
    inputSchema: AgentUpdateApplicationStatusSchema,
    needsApproval: async (raw, approval) => {
      const preview = await previewUpdateApplicationStatusWrite({
        userId,
        pageJobId,
        rawInput: (raw ?? {}) as Record<string, unknown>,
        canonicalJobs: canonical,
        observedEntityState: resolveObservedEntityState(options?.observedEntityState),
      });
      rememberWriteDiffPreview(approval.toolCallId, raw ?? {}, preview);
      return !preview.noChanges && !preview.casConflict;
    },
    execute: async (raw, exec): Promise<AgentUpdateApplicationStatusResult> => {
      const cachedPreview = consumeWriteDiffPreview(exec.toolCallId, raw ?? {});
      const writePreview = cachedPreview ?? await previewUpdateApplicationStatusWrite({
        userId,
        pageJobId,
        rawInput: (raw ?? {}) as Record<string, unknown>,
        canonicalJobs: canonical,
        observedEntityState: resolveObservedEntityState(options?.observedEntityState),
      });
      const rawJobId = typeof (raw as { jobId?: unknown } | undefined)?.jobId === "string" ? (raw as { jobId: string }).jobId.trim() : "";
      if (writePreview.casConflict) {
        return writeCasConflictPayload("update_application_status", raw ?? {}, writePreview.casConflict) as AgentUpdateApplicationStatusResult;
      }
      if (writePreview.noChanges) {
        const jobId = rawJobId || pageJobId;
        return {
          updated: true,
          ...(jobId ? { jobId } : {}),
          noChanges: true,
          changedFields: [],
          replayed: true,
          fieldDiffs: [],
        };
      }
      const effectiveRaw = writePreview.input as typeof raw;
      const parsed = AgentUpdateApplicationStatusParseSchema.safeParse(effectiveRaw ?? {});
      if (!parsed.success) {
        return failed(
          parsed.error.issues
            .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
            .join("; "),
        );
      }
      const input = parsed.data;
      const jobId = input.jobId?.trim() || pageJobId;
      if (!jobId) return failed(NO_JOB);
      const started = Date.now();
      try {
        const mutate = async (tx?: Prisma.TransactionClient): Promise<AgentUpdateApplicationStatusResult> => {
          const outcome = canonical
            ? tx
              ? await updateAgentApplicationStatusInTransaction(tx, jobId, input, userId)
              : await updateAgentApplicationStatus(jobId, input, userId)
            : await updateAgentLegacyApplicationStatus(jobId, input, userId, tx);
          const outcomeJobId = "jobOpportunityId" in outcome ? outcome.jobOpportunityId : outcome.jobId;
          if (outcome.kind === "not_found") return failed(NOT_FOUND, { jobId: outcomeJobId });
          if (outcome.kind === "archived") return failed(ARCHIVED, { jobId: outcomeJobId, archived: true });
          if (outcome.kind === "unavailable") {
            return {
              updated: false,
              jobId: outcomeJobId,
              unavailable: outcome.reason,
              validationError: outcome.reason,
            };
          }
          const noChanges = outcome.kind === "unchanged";
          const step = "step" in outcome ? outcome.step : undefined;
          return {
            updated: true,
            jobId: outcomeJobId,
            status: outcome.status,
            appliedDate: outcome.appliedDate ?? undefined,
            stepId: step?.id,
            stepLabel: step?.label,
            stepResult: step?.result ?? null,
            stepCreated: step?.created,
            noChanges,
            replayed: noChanges,
            fieldDiffs: writePreview.fieldDiffs,
          };
        };
        if (options?.request) {
          return await checkpointConversationTool(
            options.request,
            { toolName: "update_application_status", toolCallId: exec.toolCallId, input: effectiveRaw },
            (tx) => mutate(tx),
          );
        }
        return await mutate();
      } catch (error) {
        if (error instanceof ConversationRequestError) throw error;
        log.error("[agent-chat] update_application_status failed", {
          tool: "update_application_status",
          elapsedMs: Date.now() - started,
          error:
            error instanceof CareerRuntimeError
              ? error.message
              : error instanceof Error
                ? error.name
                : "error",
        });
        if (error instanceof CareerRuntimeError && error.code === "OPPORTUNITY_ARCHIVED") {
          return failed(ARCHIVED, { jobId, archived: true });
        }
        return failed(SAVE_FAILED);
      }
    },
  });
}
