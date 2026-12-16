import type { Prisma } from "@prisma/client";
import { tool } from "ai";
import {
  checkpointConversationTool,
  ConversationRequestError,
  type ConversationRequest,
} from "../conversationRequest";
import { AGENT_TOOL_DESCRIPTIONS } from "@/lib/agent/prompt";
import {
  AgentUpdateJobParseSchema,
  AgentUpdateJobSchema,
} from "@/models/agent.schema";
import type { AgentUpdateJobResult } from "@/models/agent.model";
import {
  updateAgentOpportunity,
  updateAgentOpportunityInTransaction,
} from "@/lib/career/updateAgentOpportunity";
import { updateAgentJob } from "@/lib/jobs/updateAgentJob";
import { JobResolutionError } from "@/lib/jobs/resolve";
import { CareerRuntimeError } from "@/lib/career/errors";
import { log } from "@/lib/telemetry";
import {
  consumeWriteDiffPreview,
  previewUpdateJobWrite,
  rememberWriteDiffPreview,
} from "../writeDiffPreview.server";
import { stripFieldEvidence, writeCasConflictPayload } from "../beforeWriteVerify";
import {
  resolveObservedEntityState,
  type ObservedEntityStateSource,
} from "../conversationContext";

const SAVE_FAILED = "Updating the job failed. Try again, or edit it from the Jobs page.";
const NO_JOB = "No job was specified, and no job is open on the current page. Call list_jobs and pass the id of the job the user means.";
const NOT_FOUND = "That job is not available to this assistant. It may not exist, may belong to another user, or may no longer be visible in My Jobs.";
const ARCHIVED = "That job is archived. Archived jobs cannot be updated, and this tool never restores them implicitly.";

function failed(validationError: string, extra?: Partial<AgentUpdateJobResult>): AgentUpdateJobResult {
  return { updated: false, validationError, ...extra };
}

function outcomeError(kind: string, id: string): AgentUpdateJobResult {
  if (kind === "archived") return failed(ARCHIVED, { jobId: id, archived: true });
  return failed(NOT_FOUND, { jobId: id });
}

/**
 * update_job writes posting facts only. Application progress deliberately
 * lives in update_application_status. userId/pageJobId are server bindings;
 * any userId in model input is ignored by the schema boundary.
 */
export function buildUpdateJobTool(
  userId: string,
  pageJobId?: string,
  options?: { canonical?: boolean; request?: ConversationRequest; observedEntityState?: ObservedEntityStateSource },
) {
  const canonical = options?.canonical === true;
  return tool({
    description: canonical
      ? AGENT_TOOL_DESCRIPTIONS.update_job_canonical
      : AGENT_TOOL_DESCRIPTIONS.update_job,
    inputSchema: canonical
      ? AgentUpdateJobSchema
      : AgentUpdateJobSchema.omit({ deadlineOn: true }),
    needsApproval: async (raw, approval) => {
      const preview = await previewUpdateJobWrite({
        userId,
        pageJobId,
        rawInput: (raw ?? {}) as Record<string, unknown>,
        canonicalJobs: canonical,
        observedEntityState: resolveObservedEntityState(options?.observedEntityState),
      });
      rememberWriteDiffPreview(approval.toolCallId, raw ?? {}, preview);
      return !preview.noChanges && !preview.casConflict;
    },
    execute: async (raw, exec): Promise<AgentUpdateJobResult> => {
      if (!canonical && raw && typeof raw === "object" && "deadlineOn" in raw) {
        return failed(
          "deadlineOn is not supported in this mode. Pass dueDate only when the user gave an exact instant; never invent midnight for a calendar-day deadline.",
        );
      }
      const cachedPreview = consumeWriteDiffPreview(exec.toolCallId, raw ?? {});
      const writePreview = cachedPreview ?? await previewUpdateJobWrite({
        userId,
        pageJobId,
        rawInput: (raw ?? {}) as Record<string, unknown>,
        canonicalJobs: canonical,
        observedEntityState: resolveObservedEntityState(options?.observedEntityState),
      });
      const previewJobId =
        typeof (raw as { jobId?: unknown } | undefined)?.jobId === "string" &&
          ((raw as { jobId: string }).jobId.trim())
          ? (raw as { jobId: string }).jobId.trim()
          : pageJobId;
      if (writePreview.casConflict) {
        return writeCasConflictPayload("update_job", raw ?? {}, writePreview.casConflict) as AgentUpdateJobResult;
      }
      if (writePreview.noChanges) {
        return {
          updated: true,
          ...(previewJobId ? { jobId: previewJobId, ...(canonical ? { jobOpportunityId: previewJobId } : {}) } : {}),
          changedFields: [],
          noChanges: true,
          fieldDiffs: [],
        };
      }
      const effectiveRaw = stripFieldEvidence(writePreview.input) as typeof raw;
      const parsed = AgentUpdateJobParseSchema.safeParse(effectiveRaw ?? {});
      if (!parsed.success) {
        return failed(
          parsed.error.issues
            .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
            .join("; "),
        );
      }
      const input = stripFieldEvidence(parsed.data);
      const jobId = input.jobId?.trim() || pageJobId;
      if (!jobId) return failed(NO_JOB);
      const started = Date.now();
      try {
        const mutate = async (tx?: Prisma.TransactionClient): Promise<AgentUpdateJobResult> => {
          if (canonical) {
            const outcome = tx
              ? await updateAgentOpportunityInTransaction(tx, jobId, input, userId)
              : await updateAgentOpportunity(jobId, input, userId);
            if (outcome.kind === "not_found" || outcome.kind === "archived") {
              return outcomeError(outcome.kind, outcome.jobOpportunityId);
            }
            return {
              updated: true,
              jobId: outcome.jobOpportunityId,
              jobOpportunityId: outcome.jobOpportunityId,
              company: outcome.company,
              title: outcome.title,
              changedFields: outcome.kind === "updated" ? outcome.changedFields : [],
              noChanges: outcome.kind === "unchanged",
              fieldDiffs: writePreview.fieldDiffs,
              resolutions: outcome.kind === "updated" ? outcome.resolutions : [],
            };
          }

          const outcome = await updateAgentJob(jobId, input, userId, tx);
          if (outcome.kind === "not_found" || outcome.kind === "archived") {
            return outcomeError(outcome.kind, outcome.jobId);
          }
          return {
            updated: true,
            jobId: outcome.jobId,
            changedFields: outcome.kind === "updated" ? outcome.changedFields : [],
            noChanges: outcome.kind === "unchanged",
            fieldDiffs: writePreview.fieldDiffs,
            resolutions: outcome.kind === "updated" ? outcome.resolutions : [],
          };
        };
        if (options?.request) {
          return await checkpointConversationTool(
            options.request,
            { toolName: "update_job", toolCallId: exec.toolCallId, input: effectiveRaw },
            (tx) => mutate(tx),
          );
        }
        return await mutate();
      } catch (error) {
        if (error instanceof ConversationRequestError) throw error;
        log.error("[agent-chat] update_job failed", {
          tool: "update_job",
          elapsedMs: Date.now() - started,
          error:
            error instanceof JobResolutionError || error instanceof CareerRuntimeError
              ? error.message
              : error instanceof Error
                ? error.name
                : "error",
        });
        if (error instanceof JobResolutionError) return failed(error.message);
        if (error instanceof CareerRuntimeError && error.code === "OPPORTUNITY_ARCHIVED") {
          return failed(ARCHIVED, { jobId, archived: true });
        }
        return failed(SAVE_FAILED);
      }
    },
  });
}
