import "server-only";

import type { CareerDialogueRouteDecision, CareerDialogueRouteMessage } from "./careerDialogueRoute";
import type { NativeAgentTurnInput, NativeAgentTurnResult } from "./managedTurnTypes";
import { runNativeStreamingTurn } from "./nativeStreamingTurn";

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
  const result = await runNativeStreamingTurn(input);
  return {
    ...result,
    decision,
    routerDurationMs,
  };
}
