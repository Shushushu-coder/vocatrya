import "server-only";

import type { CareerDialogueRouteDecision, CareerDialogueRouteMessage } from "./careerDialogueRoute";
import type { UIMessageChunk, UIMessageStreamWriter } from "ai";
import type { NativeAgentTurnInput, NativeAgentTurnResult } from "./managedTurnTypes";
import { runNativeStreamingTurn } from "./nativeStreamingTurn";
import {
  AGENT_ERROR_CATEGORY,
  agentTurnCorrelationFields,
  classifyAgentError,
  turnKeyForConversationRequest,
} from "./errors";
import { log } from "@/lib/telemetry";

const FIRST_PACKET_RETRY_DELAY_MS = 300;

function isVisibleOrToolChunk(chunk: UIMessageChunk): boolean {
  return (
    chunk.type.startsWith("text-") ||
    chunk.type.startsWith("reasoning-") ||
    chunk.type.startsWith("tool-") ||
    chunk.type.startsWith("data-") ||
    chunk.type.startsWith("source-") ||
    chunk.type === "file" ||
    chunk.type === "error"
  );
}

/** Buffers protocol-only control chunks until the first visible/tool effect.
 * If a first-packet transient failure occurs before that point, the whole
 * buffered prelude is discarded and the single retry can emit one clean stream. */
function createZeroSideEffectWriter(
  writer: UIMessageStreamWriter,
): {
  writer: UIMessageStreamWriter;
  committed: () => boolean;
  flush: () => void;
} {
  const buffered: UIMessageChunk[] = [];
  let committed = false;
  const flushBuffered = () => {
    if (buffered.length > 0) {
      for (const pending of buffered.splice(0)) writer.write(pending);
    }
  };
  const tapped = {
    write: (chunk: UIMessageChunk) => {
      if (committed) {
        writer.write(chunk);
        return;
      }
      if (!isVisibleOrToolChunk(chunk)) {
        buffered.push(chunk);
        return;
      }
      committed = true;
      flushBuffered();
      writer.write(chunk);
    },
    merge: (stream: ReadableStream<UIMessageChunk>) => {
      committed = true;
      flushBuffered();
      return writer.merge(stream);
    },
  } as UIMessageStreamWriter;
  return {
    writer: tapped,
    committed: () => committed,
    flush: () => {
      if (!committed) {
        committed = true;
        flushBuffered();
      }
    },
  };
}

function waitForRetryDelay(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, FIRST_PACKET_RETRY_DELAY_MS);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error("Execution aborted"), { name: "AbortError" }));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function runNativeStreamingTurnWithFirstPacketRetry(
  input: NativeAgentTurnInput,
  runImpl: typeof runNativeStreamingTurn = runNativeStreamingTurn,
): Promise<NativeAgentTurnResult> {
  const correlation = {
    conversationId: input.conversationId,
    requestId: input.request?.requestId,
    turnKey: input.request ? turnKeyForConversationRequest(input.request) : undefined,
    executionPath: input.executionPlan?.executionPath ?? "APP_ORCHESTRATED",
  };

  const attempt = async () => {
    const tapped = createZeroSideEffectWriter(input.writer);
    try {
      const result = await runImpl({ ...input, writer: tapped.writer });
      tapped.flush();
      return result;
    } catch (error) {
      return { error, committed: tapped.committed() };
    }
  };

  const first = await attempt();
  if (!("error" in first)) return first;
  if (
    first.committed ||
    classifyAgentError(first.error) !== AGENT_ERROR_CATEGORY.TRANSIENT_UPSTREAM ||
    input.signal.aborted
  ) {
    throw first.error;
  }

  log.info("[agent-chat] first_packet_transient_retry", {
    ...agentTurnCorrelationFields({ ...correlation, error: first.error }),
    retryAttempt: "1",
  });
  await waitForRetryDelay(input.signal);

  const second = await attempt();
  if (!("error" in second)) return second;
  throw second.error;
}

export type { CareerDialogueRouteDecision };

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

/**
 * MHNL-S1 (§3.4 / D2): Removes the FAST_CHAT / AGENT heuristic split and
 * legacy JSON structured-output probe on the API path. Every turn enters the
 * single native streaming tool loop directly.
 */
export async function prepareCareerDialogueTurn(_input: {
  messages: CareerDialogueRouteMessage[];
  pageContext?: unknown;
  connection: { backendKind: string; provider: string };
  managed?: unknown;
}): Promise<CareerDialoguePreparation> {
  return {
    ok: true,
    decision: { route: "AGENT", reason: "NATIVE_STREAM" },
    routerDurationMs: 0,
  };
}

export async function runCareerDialogueTurn(
  input: NativeAgentTurnInput & {
    decision?: CareerDialogueRouteDecision;
    routerDurationMs?: number;
  },
): Promise<
  NativeAgentTurnResult & {
    decision: CareerDialogueRouteDecision;
    routerDurationMs: number;
  }
> {
  const decision: CareerDialogueRouteDecision = input.decision ?? {
    route: "AGENT",
    reason: "NATIVE_STREAM",
  };
  const routerDurationMs = input.routerDurationMs ?? 0;
  const result = await runNativeStreamingTurnWithFirstPacketRetry(input);
  return {
    ...result,
    decision,
    routerDurationMs,
  };
}
