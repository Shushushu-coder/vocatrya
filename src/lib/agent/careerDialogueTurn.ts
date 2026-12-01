import "server-only";

import { generateId } from "ai";
import { AI_BUSINESS_ERROR_CODES, AIBusinessError, BYOK_BACKEND_KIND } from "@/lib/ai/connections";
import { fetchAccountRuntimeState } from "@/lib/ai/streaming-execution";
import {
  checkStructuredOutputReadiness,
  type AccountRuntimeCapabilities,
} from "@/lib/ai/runtime/capabilities";
import {
  renderCareerDialoguePrompt,
  runAccountAgentTurn,
  streamFinalAnswer,
  type AccountAgentTurnInput,
  type AccountAgentTurnResult,
} from "./accountTurn";
import type { CareerDialogueContextSize } from "./contextBudget";
import {
  routeCareerDialogueTurn,
  type CareerDialogueRouteDecision,
  type CareerDialogueRouteMessage,
} from "./careerDialogueRoute";
import { HostedManagedClient } from "@/lib/ai/managed-client";
import { managedBusinessError } from "@/lib/ai/managed-dispatch";

export type { CareerDialogueRouteDecision };

/**
 * Per-turn capability split:
 *
 * - FAST_CHAT requires the streaming gate the route already applied.
 *   Structured-output readiness is not required, and a failure here must
 *   not start a structured decision.
 * - AGENT requires streaming and verified structured output. A structured
 *   miss rejects the turn. It is never rewritten as FAST_CHAT.
 *
 * Opening a conversation (getAgentChatPreflight) stays streaming-only so a
 * direct chat can run when structured output is unverified. Assignment
 * selection is unchanged.
 */
export async function assertAgentStructuredReadiness(connection: {
  backendKind: string;
  provider: string;
}): Promise<void> {
  const state = await fetchAccountRuntimeState({
    backendKind: connection.backendKind,
    accountProvider: connection.provider,
  });
  const capabilities = state.capabilities as AccountRuntimeCapabilities | null;
  const eligibility = checkStructuredOutputReadiness({ capabilities });
  const structured = capabilities?.structuredOutput;
  const versionOk =
    Boolean(structured?.verifiedRuntimeVersion) &&
    state.runtimeVersion === structured?.verifiedRuntimeVersion;
  if (
    (eligibility !== "ELIGIBLE_NATIVE" &&
      eligibility !== "ELIGIBLE_PROMPT_RETRY") ||
    !versionOk
  ) {
    throw new AIBusinessError(
      AI_BUSINESS_ERROR_CODES.STRUCTURED_OUTPUT_NOT_VERIFIED,
      "Career Dialogue agent path requires verified structured output",
    );
  }
}

/**
 * Managed-agent gate parity: the AGENT path runs a structured decision
 * one-shot, so the locked catalog model must still be enabled for
 * structured output. Catalog/auth failures fail closed like the desktop
 * probe does for account runtimes.
 */
async function assertManagedAgentStructuredReadiness(input: {
  userId: string;
  model: string;
  managedClient?: HostedManagedClient;
}): Promise<void> {
  const client = input.managedClient ?? new HostedManagedClient();
  let catalog;
  try {
    catalog = await client.catalog(input.userId);
  } catch (error) {
    throw managedBusinessError(error);
  }
  const entry = catalog.models.find((model) => model.modelKey === input.model);
  if (!entry?.available) {
    throw new AIBusinessError(
      AI_BUSINESS_ERROR_CODES.MODEL_DISABLED,
      "The Managed model this conversation uses is no longer available",
    );
  }
  if (!entry.capabilities.structuredOutput) {
    throw new AIBusinessError(
      AI_BUSINESS_ERROR_CODES.CAPABILITY_UNSUPPORTED,
      "The Managed model cannot emit the structured decisions Career Dialogue needs",
    );
  }
}

export type CareerDialoguePreparation =
  | {
      ok: true;
      decision: CareerDialogueRouteDecision;
      routerDurationMs: number;
    }
  | {
      ok: false;
      decision: CareerDialogueRouteDecision;
      routerDurationMs: number;
      error: unknown;
    };

export async function prepareCareerDialogueTurn(input: {
  messages: CareerDialogueRouteMessage[];
  pageContext?: unknown;
  connection: { backendKind: string; provider: string };
  /** Managed conversation: the catalog check replaces the desktop probe. */
  managed?: {
    userId: string;
    model: string;
    managedClient?: HostedManagedClient;
    /**
     * Set when this turn already ran `checkStreamingTurnReadiness` for the
     * same Managed model (which verifies `available`, `streaming`, and
     * `structuredOutput`), avoiding a duplicate `/v1/catalog` network hop.
     */
    structuredVerified?: boolean;
  };
}): Promise<CareerDialoguePreparation> {
  const started = performance.now();
  const decision = routeCareerDialogueTurn({
    messages: input.messages,
    pageContext: input.pageContext,
  });
  const routerDurationMs = performance.now() - started;
  if (decision.route === "AGENT") {
    try {
      if (input.managed) {
        if (!input.managed.structuredVerified) {
          await assertManagedAgentStructuredReadiness(input.managed);
        }
      } else if (input.connection.backendKind === BYOK_BACKEND_KIND) {
        // BYOK structured decisions run PROMPT_AND_VALIDATE through the
        // AI SDK — there is no desktop runtime descriptor to probe.
      } else {
        await assertAgentStructuredReadiness(input.connection);
      }
    } catch (error) {
      return { ok: false, decision, routerDurationMs, error };
    }
  }
  return { ok: true, decision, routerDurationMs };
}

export async function runCareerDialogueTurn(
  input: AccountAgentTurnInput & {
    decision: CareerDialogueRouteDecision;
    routerDurationMs?: number;
  },
): Promise<
  AccountAgentTurnResult & {
    decision: CareerDialogueRouteDecision;
    routerDurationMs: number;
    contextSize?: CareerDialogueContextSize;
  }
> {
  const decision = input.decision;
  const routerDurationMs = input.routerDurationMs ?? 0;
  if (decision.route === "AGENT") {
    const result = await runAccountAgentTurn(input);
    return { ...result, decision, routerDurationMs };
  }

  const { messages, systemPrompt, writer, signal } = input;
  if (signal.aborted) {
    throw Object.assign(new Error("Execution aborted"), { name: "AbortError" });
  }

  const lastMessage = messages[messages.length - 1];
  const messageId =
    input.request?.responseMessageId ?? (lastMessage?.role === "assistant" ? lastMessage.id : generateId());
  writer.write({
    type: "start",
    messageId,
    ...(input.messageMetadata ? { messageMetadata: input.messageMetadata } : {}),
  });

  const rendered = renderCareerDialoguePrompt({
    profile: "FAST_CHAT",
    systemPrompt,
    messages,
    pageContext: input.pageContext,
    pastedText: input.pastedText,
    fileTexts: input.fileTexts,
    summary: input.summary,
    directChat: true,
    freshNativeFull: input.freshNativeFull,
    agentRole: input.agentRole,
    agentTaskId: input.agentTaskId,
    handoffLine: input.handoffLine,
    businessAnchorLine: input.businessAnchorLine,
    longTermMemoryLine: input.longTermMemoryLine,
    budgets: input.budgets,
    autoCompactTriggerTokens: input.autoCompactTriggerTokens,
  });
  const answerChars = await streamFinalAnswer({
    userId: input.userId,
    connectionId: input.connectionId,
    modelName: input.modelName,
    prompt: rendered.prompt,
    ...(input.mediaAttachments?.length
      ? { attachments: input.mediaAttachments }
      : {}),
    writer,
    signal,
    managed: input.managed,
    deps: input.deps,
  });
  writer.write({ type: "finish" });
  return {
    paused: false,
    answerChars,
    steps: 0,
    decision,
    routerDurationMs,
    contextSize: rendered.size,
  };
}
