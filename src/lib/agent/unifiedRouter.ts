import { getToolName, isToolUIPart, type UIMessage } from "ai";
import type { AgentRole } from "./agentRoles";
import {
  roleAttributionTag,
  type StepHandoffPayload,
} from "./unifiedChatTypes";

/**
 * Deterministic Step 1 -> Step 2 handoff payload builder (D03 §2.5.2: 0 extra LLM calls).
 * Extracts ONLY verified entity IDs and committed outcomes from Step 1's actual tool parts.
 */
export function buildStepHandoffPayload(input: {
  step1Role: AgentRole;
  step1Objective: string;
  step2Objective: string;
  step1Message: UIMessage | undefined;
}): StepHandoffPayload {
  const jobIds = new Set<string>();
  const matchAnalysisIds = new Set<string>();
  const resumeVersionIds = new Set<string>();
  const outcomes: Array<{ tool: string; status: string }> = [];

  for (const part of input.step1Message?.parts ?? []) {
    if (!isToolUIPart(part)) continue;
    const tool = getToolName(part);
    if (part.state !== "output-available") {
      outcomes.push({ tool, status: part.state });
      continue;
    }
    const out = part.output as Record<string, unknown> | undefined;
    const status =
      typeof out?.status === "string"
        ? out.status
        : out?.created === true
          ? "created"
          : out?.saved === true
            ? "saved"
            : "completed";
    outcomes.push({ tool, status });
    if (out && typeof out === "object") {
      for (const key of ["jobId", "jobOpportunityId"] as const) {
        if (typeof out[key] === "string" && out[key]) jobIds.add(out[key] as string);
      }
      if (typeof out.matchAnalysisId === "string" && out.matchAnalysisId) {
        matchAnalysisIds.add(out.matchAnalysisId);
      }
      if (typeof out.resumeVersionId === "string" && out.resumeVersionId) {
        resumeVersionIds.add(out.resumeVersionId);
      }
      if (typeof out.id === "string" && out.id) {
        if (tool === "add_job" && out.created === true) jobIds.add(out.id);
        if (tool === "match_job" && status === "completed") matchAnalysisIds.add(out.id);
      }
    }
  }

  return {
    step1Role: input.step1Role,
    step1Objective: input.step1Objective,
    step2Objective: input.step2Objective,
    verifiedEntities: {
      jobIds: [...jobIds],
      matchAnalysisIds: [...matchAnalysisIds],
      resumeVersionIds: [...resumeVersionIds],
      outcomes,
    },
  };
}

export function formatStepHandoffInstruction(payload: StepHandoffPayload): string {
  const entityBits: string[] = [];
  if (payload.verifiedEntities.jobIds.length) {
    entityBits.push(`Verified Job IDs: ${payload.verifiedEntities.jobIds.join(", ")}`);
  }
  if (payload.verifiedEntities.matchAnalysisIds.length) {
    entityBits.push(`Verified MatchAnalysis IDs: ${payload.verifiedEntities.matchAnalysisIds.join(", ")}`);
  }
  if (payload.verifiedEntities.resumeVersionIds.length) {
    entityBits.push(`Verified ResumeVersion IDs: ${payload.verifiedEntities.resumeVersionIds.join(", ")}`);
  }
  if (payload.verifiedEntities.outcomes.length) {
    entityBits.push(
      `Step 1 tool outcomes: ${payload.verifiedEntities.outcomes.map((o) => `${o.tool}=${o.status}`).join("; ")}`,
    );
  }
  return [
    "\n[COMPOUND TURN STEP 2 HANDOFF]",
    `Step 1 (${roleAttributionTag(payload.step1Role)}) completed objective: ${payload.step1Objective}`,
    `Your Step 2 objective: ${payload.step2Objective}`,
    ...(entityBits.length ? entityBits : ["No business write entity IDs were produced in Step 1."]),
    "CRITICAL (D06): If creating to-do items derived from Step 1's analysis/debrief, you MUST call today_plan with action=\"suggest\" so the user reviews and adopts the draft card — never use action=\"add\". Never claim unexecuted or failed actions succeeded.",
  ].join("\n");
}
