"use server";

import prisma from "@/lib/db";
import { AIBusinessError } from "@/lib/ai/connections";
import { CareerRuntimeError } from "@/lib/career/errors";
import { assertResumeV1Writable } from "@/lib/career/capabilities";
import {
  generateResumeExpressionPolish,
  RESUME_POLISH_INSTRUCTIONS,
  type ResumePolishInstruction,
} from "@/lib/career/resumeExpressionPolish";
import { handleError } from "@/lib/utils";
import type { ActionResult } from "@/models/action.model";
import { requireUser } from "./shared";

const POLISH_ERROR_MESSAGES: Record<string, string> = {
  AI_NOT_CONFIGURED: "AI is not configured.",
  AI_BUSINESS_NOT_CONFIGURED: "AI is not configured for resumes.",
  AI_INVALID_CREDENTIALS: "AI credentials are invalid.",
  AI_RATE_LIMITED: "AI rate limit reached. Please try again later.",
  AI_TIMEOUT: "AI timed out. Please try again.",
  AI_NETWORK_ERROR: "AI network error. Please try again.",
  AI_OVERLOADED: "AI is temporarily overloaded. Please try again later.",
  AI_EXECUTION_FAILED: "AI polish failed. Please try again.",
  VERSION_IMMUTABLE: "Only the active working draft can be polished.",
};

/** Generate review-only candidates. Nothing is written to the resume here. */
export async function polishResumeExpression(input: {
  expressionId: string;
  instruction: ResumePolishInstruction;
}): Promise<ActionResult> {
  try {
    const user = await requireUser();
    await assertResumeV1Writable(prisma as never);
    const expressionId = typeof input?.expressionId === "string" ? input.expressionId.trim() : "";
    if (!expressionId) throw new CareerRuntimeError("EXPRESSION_NOT_FOUND", "Resume expression not found");
    if (!RESUME_POLISH_INSTRUCTIONS.includes(input?.instruction)) {
      throw new CareerRuntimeError("POLISH_INSTRUCTION_INVALID", "Unknown polish instruction");
    }
    const outcome = await generateResumeExpressionPolish({
      userId: user.id,
      expressionId,
      instruction: input.instruction,
    });
    if (outcome.status === "INVALID_ASSIGNMENT") {
      return {
        success: false,
        message: POLISH_ERROR_MESSAGES[outcome.code] ?? "AI assignment is invalid.",
        code: outcome.code,
      };
    }
    return { success: true, data: outcome };
  } catch (error) {
    if (error instanceof AIBusinessError) {
      return {
        success: false,
        message: POLISH_ERROR_MESSAGES[error.code] ?? error.message,
        code: error.code,
      };
    }
    return handleError(error, "Failed to polish resume expression.");
  }
}
