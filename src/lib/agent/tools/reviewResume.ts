import "server-only";

import { tool, type LanguageModel, type UIMessageStreamWriter } from "ai";
import prisma from "@/lib/db";
import { hashCanonical } from "@/lib/career/hash";
import type { ManagedTurnContext } from "../managedTurnTypes";
import {
  createAgentAnalysisTask,
  createAgentAnalysisTaskInTx,
  AGENT_ANALYSIS_TASK_INPUT_VERSION,
} from "@/lib/harness/agentAnalysis";
import { kickHarnessRunner } from "@/lib/harness/runner";
import { HARNESS_TASK_KIND } from "@/lib/harness/types";
import {
  checkpointConversationTool,
  type ConversationRequest,
} from "../conversationRequest";
import { TEMPERATURES } from "@/lib/ai/config";
import { APP_CONSTANTS } from "@/lib/constants";
import { AGENT_TOOL_DESCRIPTIONS } from "@/lib/agent/prompt";
import { AgentReviewResumeSchema } from "@/models/agent.schema";
import { resolveCanonicalResumeForAgent } from "@/lib/agent/resumeLookup";
import { preprocessResume, preprocessText } from "@/lib/ai/tools/preprocessing";
import {
  RESUME_REVIEW_SYSTEM_PROMPT,
  buildResumeReviewPrompt,
} from "@/lib/ai/prompts/resume-review";
import { parseResumeReview } from "@/lib/ai/resumeReview/parse";
import { saveResumeReviewResult } from "@/actions/profile.actions";
import {
  runNestedGeneration,
  type NestedGenerationGuard,
} from "@/lib/agent/nestedGeneration";
import type { AgentReviewResumeResult } from "@/models/agent.model";
import type { ResumeReviewData } from "@/models/ai.schemas";

type ReviewResumeContext = {
  userId: string;
  pageResumeId?: string;
  request?: ConversationRequest;
  backgroundTasks?: {
    connectionId: string;
    provider: string;
    modelName: string;
    managed?: ManagedTurnContext;
  };
  model: LanguageModel;
  provider: string;
  modelName: string;
  writer: UIMessageStreamWriter;
  guard: NestedGenerationGuard;
  /** Optional server-side saver (used when no NextAuth cookie exists, e.g. loopback MCP). */
  saveReview?: (
    resumeId: string,
    reviewData: string,
  ) => Promise<{ success?: boolean; message?: string } | undefined>;
};

/**
 * A second generation surface wearing a tool's clothes. execute makes its own
 * streamText call with the dedicated review route's exact inputs, so parity is
 * true by construction rather than by two prompts agreeing. userId and
 * pageResumeId are closure parameters — the same IDOR boundary as the other
 * tools, and it has a dedicated test.
 */
export function buildReviewResumeTool(ctx: ReviewResumeContext) {
  return tool({
    description: AGENT_TOOL_DESCRIPTIONS.review_resume,
    inputSchema: AgentReviewResumeSchema,
    // No needsApproval: this writes only the caller's own reviewData, and
    // they watch the whole thing stream before it lands.
    execute: async (raw, { toolCallId, abortSignal }): Promise<AgentReviewResumeResult> => {
      const lookup = await resolveCanonicalResumeForAgent(ctx.userId, {
        title: raw?.resumeTitle,
        pageResumeId: ctx.pageResumeId,
      });

      if (lookup.status === "unavailable") return lookup;
      if (lookup.status === "no_resumes") return { status: "no_resumes" };
      if (lookup.status === "needs_selection") {
        return { status: "needs_selection", resumes: lookup.resumes };
      }

      const title = lookup.family === "ab" ? lookup.title : lookup.resume.title;
      const resumeId = lookup.family === "ab" ? lookup.id : lookup.resume.id!;
      const pre = lookup.family === "ab"
        ? await preprocessText(lookup.text)
        : await preprocessResume(lookup.resume);
      if (!pre.success) {
        return {
          status: "unreadable",
          title,
          reason: "It may be too short or missing content. Check it in Profile → Resumes.",
        };
      }

      if (ctx.backgroundTasks) {
        const reviewInput = {
          v: AGENT_ANALYSIS_TASK_INPUT_VERSION,
          target:
            lookup.family === "ab"
              ? {
                  family: "ab" as const,
                  variantId: lookup.id,
                  title,
                  versionId: lookup.versionId,
                }
              : {
                  family: "legacy" as const,
                  resumeId,
                  title,
                },
          connection: {
            connectionId: ctx.backgroundTasks.connectionId,
            modelName: ctx.backgroundTasks.modelName,
            provider: ctx.backgroundTasks.provider,
            ...(ctx.backgroundTasks.managed
              ? {
                  managed: {
                    provenance: ctx.backgroundTasks.managed.provenance,
                    resourceKey: ctx.backgroundTasks.managed.resourceKey,
                  },
                }
              : {}),
          },
        };
        const turnKey = ctx.request
          ? ([...ctx.request.messages].reverse().find((message) => message.role === "user")?.id ??
            ctx.request.requestId ??
            "turn")
          : null;
        const requestKey = ctx.request
          ? `review:${hashCanonical({
              conversationId: ctx.request.conversationId,
              turnKey,
              toolCallId,
            }).slice(0, 48)}`
          : `review:${hashCanonical({
              toolCallId,
              target: reviewInput.target,
              connection: reviewInput.connection,
            }).slice(0, 48)}`;
        const createReceipt = async (tx: Parameters<typeof createAgentAnalysisTaskInTx>[0]) => {
          const { task } = await createAgentAnalysisTaskInTx(tx, ctx.userId, {
            kind: HARNESS_TASK_KIND.AGENT_REVIEW_RESUME,
            requestKey,
            review: reviewInput,
          });
          return {
            status: "backgrounded" as const,
            taskId: task.id,
            kind: HARNESS_TASK_KIND.AGENT_REVIEW_RESUME,
            taskStatus: task.status === "RUNNING" ? ("RUNNING" as const) : ("QUEUED" as const),
            resumeId,
            resumeTitle: title,
          };
        };
        const receipt = ctx.request
          ? await checkpointConversationTool(
              ctx.request,
              { toolName: "review_resume", toolCallId, input: raw },
              async (tx) => createReceipt(tx),
              prisma,
            )
          : await (async () => {
              const { task } = await createAgentAnalysisTask(prisma, ctx.userId, {
                kind: HARNESS_TASK_KIND.AGENT_REVIEW_RESUME,
                requestKey,
                review: reviewInput,
              });
              return {
                status: "backgrounded" as const,
                taskId: task.id,
                kind: HARNESS_TASK_KIND.AGENT_REVIEW_RESUME,
                taskStatus: task.status === "RUNNING" ? ("RUNNING" as const) : ("QUEUED" as const),
                resumeId,
                resumeTitle: title,
              };
            })();
        kickHarnessRunner();
        return receipt;
      }

      const generation = await runNestedGeneration({
        model: ctx.model,
        system: RESUME_REVIEW_SYSTEM_PROMPT,
        prompt: buildResumeReviewPrompt(pre.data.normalizedText),
        temperature: TEMPERATURES.FEEDBACK,
        numCtx: APP_CONSTANTS.AI_OLLAMA_NUM_CTX,
        timeoutMs: APP_CONSTANTS.AI_RESUME_REVIEW_TIMEOUT_MS,
        writer: ctx.writer,
        toolCallId,
        abortSignal,
        guard: ctx.guard,
        label: "review_resume",
        provider: ctx.provider,
        modelName: ctx.modelName,
        attrs: {
          "jobsync.input.resume_chars": pre.data.normalizedText.length,
        },
      });
      if (generation.status === "busy") {
        return {
          status: "generation_failed",
          title,
          reason: "Another analysis is already running — ask for this one once it finishes.",
        };
      }
      if (generation.status === "incomplete") {
        return {
          status: "generation_failed",
          title,
          reason: "The review stopped before it finished, so nothing was saved.",
        };
      }
      if (generation.status === "failed") {
        return {
          status: "generation_failed",
          title,
          reason: "The review could not be generated. Try again in a moment.",
        };
      }

      const { scores, body } = parseResumeReview(generation.text);
      // reviewData is overwrite-only with no history, so an unscored or
      // half-finished generation must not be written.
      if (!scores) {
        return {
          status: "generation_failed",
          title,
          reason: "The review came back without a scores line, so nothing was saved.",
        };
      }

      const reviewData: ResumeReviewData = {
        ...scores,
        body,
        reviewedAt: new Date().toISOString(),
        provider: ctx.provider,
        model: ctx.modelName,
        surface: APP_CONSTANTS.AGENT_CHAT_REVIEW_SURFACE,
      };
      // Resume variants have no review column. Do not write a legacy Resume
      // and do not mutate the variant version.
      const saveResult = lookup.family === "ab"
        ? { success: false, message: "Resume variant reviews are not saved in this version." }
        : await (ctx.saveReview ?? saveResumeReviewResult)(resumeId, JSON.stringify(reviewData));
      const saved = saveResult?.success === true;

      return {
        status: "ok",
        resumeId,
        title,
        scores,
        body,
        saved,
        saveError: saved ? undefined : (saveResult?.message ?? "The review could not be saved."),
      };
    },
  });
}
