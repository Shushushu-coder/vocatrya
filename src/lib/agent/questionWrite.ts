import type { Prisma, PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import { APP_CONSTANTS } from "@/lib/constants";
import { createQuestionFromNames } from "@/lib/questions/createQuestionFromNames";
import { updateQuestionFromNames } from "@/lib/questions/updateQuestionFromNames";
import { AgentQuestionsWriteSchema, type AgentQuestionsWriteInput } from "@/models/agent.schema";
import type {
  AgentQuestionsWriteItemResult,
  AgentQuestionsWriteResult,
} from "@/models/agent.model";
import { log } from "@/lib/telemetry";

type EntityClient = PrismaClient | Prisma.TransactionClient;

export type QuestionsWriteValidation =
  | { ok: true; data: AgentQuestionsWriteInput }
  | { ok: false; error: string };

function zodError(error: {
  issues: { path: PropertyKey[]; message: string }[];
}): string {
  return error.issues
    .map((issue) => `${issue.path.map(String).join(".") || "input"}: ${issue.message}`)
    .join("; ");
}

/**
 * Schema + action-shape validation shared by the in-app tool, the native MCP
 * proposal freeze, and the harness re-validation after approval.
 */
export function validateQuestionsWriteInput(raw: unknown): QuestionsWriteValidation {
  const parsed = AgentQuestionsWriteSchema.safeParse(raw ?? {});
  if (!parsed.success) return { ok: false, error: zodError(parsed.error) };
  const input = parsed.data;

  if (input.action === "create") {
    if (!input.items || input.items.length === 0) {
      return {
        ok: false,
        error: "items is required for action='create'. Pass the whole batch in one array.",
      };
    }
    if (
      input.questionId !== undefined ||
      input.question !== undefined ||
      input.answer !== undefined ||
      input.tags !== undefined
    ) {
      return {
        ok: false,
        error:
          "questionId, question, answer, and tags are update fields. For action='create', pass only items.",
      };
    }
    const blankIndex = input.items.findIndex(
      (item) => item.question.trim().length < APP_CONSTANTS.MIN_QUESTION_LENGTH,
    );
    if (blankIndex >= 0) {
      return {
        ok: false,
        error: `items.${blankIndex}.question must contain at least ${APP_CONSTANTS.MIN_QUESTION_LENGTH} non-whitespace characters.`,
      };
    }
    return { ok: true, data: input };
  }

  if (!input.questionId) {
    return {
      ok: false,
      error: "questionId is required for action='update'. Use an id returned by list_questions.",
    };
  }
  if (input.items !== undefined) {
    return {
      ok: false,
      error: "items is only valid for action='create'. For action='update', pass questionId and the fields to replace.",
    };
  }
  if (
    input.question === undefined &&
    input.answer === undefined &&
    input.tags === undefined
  ) {
    return {
      ok: false,
      error: "Pass at least one of question, answer, or tags for action='update'; omitted fields keep their current values.",
    };
  }
  if (
    input.question !== undefined &&
    input.question.trim().length < APP_CONSTANTS.MIN_QUESTION_LENGTH
  ) {
    return {
      ok: false,
      error: `question must contain at least ${APP_CONSTANTS.MIN_QUESTION_LENGTH} non-whitespace characters.`,
    };
  }
  return { ok: true, data: input };
}

function validationFailure(
  raw: unknown,
  validationError: string,
): AgentQuestionsWriteResult {
  const action =
    raw && typeof raw === "object" && (raw as { action?: unknown }).action === "update"
      ? "update"
      : "create";
  return action === "update"
    ? {
        action,
        status: "failed",
        saved: false,
        validationError,
      }
    : {
        action,
        status: "failed",
        saved: false,
        createdCount: 0,
        duplicateCount: 0,
        failedCount: 0,
        items: [],
        newTags: [],
        validationError,
      };
}

function normalizeQuestionKey(question: string): string {
  return question.trim().replace(/\s+/g, " ").toLocaleLowerCase();
}

function uniquePush(target: string[], values: string[]) {
  for (const value of values) {
    if (!target.includes(value)) target.push(value);
  }
}

/**
 * Ownership-scoped aggregated write. The caller chooses the transaction
 * boundary: the in-app path passes the checkpoint transaction so receipt and
 * write commit atomically; the native harness passes its Prisma client after
 * the durable approval has already been settled.
 */
export async function executeQuestionsWrite(input: {
  userId: string;
  rawInput: unknown;
  db?: EntityClient;
}): Promise<AgentQuestionsWriteResult> {
  const db = input.db ?? prisma;
  const validated = validateQuestionsWriteInput(input.rawInput);
  if (!validated.ok) return validationFailure(input.rawInput, validated.error);
  const data = validated.data;

  if (data.action === "update") {
    try {
      const updated = await updateQuestionFromNames(
        {
          questionId: data.questionId!,
          ...(data.question !== undefined ? { question: data.question.trim() } : {}),
          ...(data.answer !== undefined ? { answer: data.answer } : {}),
          ...(data.tags !== undefined ? { tags: data.tags } : {}),
        },
        input.userId,
        db,
      );
      if (updated.status === "not_found") {
        return {
          action: "update",
          status: "failed",
          saved: false,
          questionId: data.questionId,
          detail:
            "Question not found or no longer active. Call list_questions again and use an id from its current results.",
        };
      }
      const newTags = updated.resolutions.filter((r) => r.created).map((r) => r.label);
      return {
        action: "update",
        status: "ok",
        saved: true,
        questionId: updated.questionId,
        ...(newTags.length > 0 ? { newTags } : {}),
      };
    } catch (error) {
      log.error("[agent-chat] questions_write update failed", {
        tool: "questions_write",
        action: "update",
        error: error instanceof Error ? error.name : "error",
      });
      return {
        action: "update",
        status: "failed",
        saved: false,
        questionId: data.questionId,
        detail: "Saving the question failed. Try again, or edit it from the Questions page.",
      };
    }
  }

  const items = data.items ?? [];
  const prepared = items.map((item, index) => ({
    index,
    question: item.question.trim(),
    answer: item.answer,
    tags: item.tags,
    key: normalizeQuestionKey(item.question),
  }));

  try {
    // Question banks are user-local and small enough that an id+text scan is
    // the correctness-preserving duplicate boundary: it catches case and
    // whitespace variants without relying on SQLite collation quirks.
    const existingRows = await db.question.findMany({
      where: { createdBy: input.userId, deletedAt: null, isActive: true },
      select: { id: true, question: true },
    });
    const byKey = new Map<string, string>();
    for (const row of existingRows) {
      const key = normalizeQuestionKey(row.question);
      if (!byKey.has(key)) byKey.set(key, row.id);
    }

    const results: AgentQuestionsWriteItemResult[] = [];
    const newTags: string[] = [];
    let createdCount = 0;
    let duplicateCount = 0;
    let failedCount = 0;

    for (const item of prepared) {
      const existingQuestionId = byKey.get(item.key);
      if (existingQuestionId) {
        duplicateCount += 1;
        results.push({
          index: item.index,
          question: item.question,
          status: "duplicate",
          existingQuestionId,
        });
        continue;
      }

      try {
        const created = await createQuestionFromNames(
          {
            question: item.question,
            ...(item.answer !== undefined ? { answer: item.answer } : {}),
            ...(item.tags !== undefined ? { tags: item.tags } : {}),
            createdVia: APP_CONSTANTS.AGENT_CHAT_CREATED_VIA,
          },
          input.userId,
          db,
        );
        byKey.set(item.key, created.questionId);
        createdCount += 1;
        uniquePush(
          newTags,
          created.resolutions.filter((r) => r.created).map((r) => r.label),
        );
        results.push({
          index: item.index,
          question: item.question,
          status: "created",
          questionId: created.questionId,
        });
      } catch (error) {
        failedCount += 1;
        log.error("[agent-chat] questions_write item failed", {
          tool: "questions_write",
          action: "create",
          itemIndex: item.index,
          error: error instanceof Error ? error.name : "error",
        });
        results.push({
          index: item.index,
          question: item.question,
          status: "failed",
          detail: "This item could not be saved.",
        });
      }
    }

    const status =
      failedCount === 0
        ? "ok"
        : createdCount + duplicateCount > 0
          ? "partial"
          : "failed";
    return {
      action: "create",
      status,
      saved: createdCount > 0,
      createdCount,
      duplicateCount,
      failedCount,
      items: results,
      newTags,
    };
  } catch (error) {
    log.error("[agent-chat] questions_write create failed", {
      tool: "questions_write",
      action: "create",
      error: error instanceof Error ? error.name : "error",
    });
    return {
      action: "create",
      status: "failed",
      saved: false,
      createdCount: 0,
      duplicateCount: 0,
      failedCount: items.length,
      items: items.map((item, index) => ({
        index,
        question: item.question,
        status: "failed" as const,
        detail: "This item could not be saved.",
      })),
      newTags: [],
      validationError: "Saving the questions failed. Try again, or add them from the Questions page.",
    };
  }
}
