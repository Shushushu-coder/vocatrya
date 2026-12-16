import type { Prisma, PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import { APP_CONSTANTS } from "@/lib/constants";
import { createQuestionFromNames } from "@/lib/questions/createQuestionFromNames";
import { resolveTags } from "@/lib/jobs/resolve";
import {
  diffQuestionUpdateInput,
  normalizeQuestionKey,
  questionAnswerRendersEmpty,
  questionWriteConflictingFields,
  QUESTION_ANSWER_EMPTY_RENDER_ERROR,
  QUESTION_WRITE_TARGET_UNAVAILABLE_ERROR,
  type QuestionWriteOriginalVersions,
} from "@/lib/questions/questionWriteSemantics";
import { AgentQuestionsWriteSchema, type AgentQuestionsWriteInput } from "@/models/agent.schema";
import type {
  AgentQuestionsWriteItemResult,
  AgentQuestionsWriteResult,
} from "@/models/agent.model";
import { log } from "@/lib/telemetry";

type EntityClient = PrismaClient | Prisma.TransactionClient;

/**
 * Runs the verify+write sequence atomically. The in-app streaming path passes
 * the checkpoint transaction so receipt and write commit together; the native
 * harness passes a root client, which must open its own transaction — a
 * Prisma transaction client has no runtime `$transaction`, so the detection
 * is exact rather than a cast.
 */
async function inWriteTransaction<T>(
  db: EntityClient,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  if (typeof (db as PrismaClient).$transaction === "function") {
    return (db as PrismaClient).$transaction((tx) => fn(tx));
  }
  return fn(db as Prisma.TransactionClient);
}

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

function uniquePush(target: string[], values: string[]) {
  for (const value of values) {
    if (!target.includes(value)) target.push(value);
  }
}

const SNAPSHOT_CLIP = 1000;

function clipSnapshotValue(value: unknown): unknown {
  if (typeof value === "string" && value.length > SNAPSHOT_CLIP) {
    return `${value.slice(0, SNAPSHOT_CLIP - 3)}...`;
  }
  return value;
}

/** Current stored truth for conflicted fields — compact enough for the model
 * to realign; full values are one list_questions call away. */
function questionConflictSnapshot(
  row: { question: string; answer: string | null; tags: { label: string }[] },
  fields: readonly string[],
): Record<string, { value: unknown }> {
  const snapshot: Record<string, { value: unknown }> = {};
  for (const field of fields) {
    if (field === "question") snapshot.question = { value: clipSnapshotValue(row.question) };
    else if (field === "answer") snapshot.answer = { value: clipSnapshotValue(row.answer) };
    else if (field === "tags") {
      snapshot.tags = { value: row.tags.map((tag) => tag.label).sort((a, b) => a.localeCompare(b)) };
    }
  }
  return snapshot;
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
  /**
   * AWR-S1: proposal-frozen original-value versions. When present, any field
   * whose stored value drifted since the freeze refuses the write as a
   * conflict instead of silently overwriting the waiting-period edit.
   */
  expectedOriginals?: Partial<QuestionWriteOriginalVersions> | null;
}): Promise<AgentQuestionsWriteResult> {
  const db = input.db ?? prisma;
  const validated = validateQuestionsWriteInput(input.rawInput);
  if (!validated.ok) return validationFailure(input.rawInput, validated.error);
  const data = validated.data;

  if (data.action === "update") {
    // A non-empty answer that renders to empty visible content must abort
    // before anything else: persisting it would silently clear the answer.
    if (typeof data.answer === "string" && questionAnswerRendersEmpty(data.answer)) {
      return {
        action: "update",
        status: "failed",
        saved: false,
        questionId: data.questionId,
        validationError: QUESTION_ANSWER_EMPTY_RENDER_ERROR,
      };
    }
    try {
      return await inWriteTransaction(db, async (tx) => {
        const row = await tx.question.findFirst({
          where: { id: data.questionId!, createdBy: input.userId, deletedAt: null, isActive: true },
          select: {
            id: true,
            question: true,
            answer: true,
            updatedAt: true,
            tags: { select: { id: true, value: true, label: true } },
          },
        });
        if (!row) {
          return {
            action: "update" as const,
            status: "failed" as const,
            saved: false,
            questionId: data.questionId,
            detail: QUESTION_WRITE_TARGET_UNAVAILABLE_ERROR,
          };
        }

        // Re-diff against the current stored row by storage semantics. The
        // frozen approval diff is display evidence; the write itself is always
        // driven by what actually differs at execution time.
        const semantic = diffQuestionUpdateInput(row, {
          ...(data.question !== undefined ? { question: data.question } : {}),
          ...(data.answer !== undefined ? { answer: data.answer } : {}),
          ...(data.tags !== undefined ? { tags: data.tags } : {}),
        });

        if (semantic.noChanges) {
          return {
            action: "update" as const,
            status: "ok" as const,
            saved: true,
            questionId: row.id,
            question: row.question,
            noChanges: true,
            changedFields: [],
            fieldDiffs: [],
          };
        }

        // Waiting-period overwrite protection: any field whose stored value
        // drifted from the proposal-frozen original refuses the whole write.
        // Production callers pass null when no frozen basis exists; missing
        // per-field evidence is likewise untrusted and must fail closed rather
        // than silently overwrite. `undefined` remains the low-level direct
        // execution escape used by storage-semantics unit tests.
        const missingEvidenceFields = input.expectedOriginals === undefined
          ? []
          : semantic.changedFields.filter(
              (field) => !input.expectedOriginals || !(field in input.expectedOriginals),
            );
        const driftConflictFields = questionWriteConflictingFields({
          row,
          changedFields: semantic.changedFields,
          expectedOriginals: input.expectedOriginals ?? null,
        });
        const conflictFields = [...new Set([...missingEvidenceFields, ...driftConflictFields])];
        if (conflictFields.length > 0) {
          return {
            action: "update" as const,
            status: "failed" as const,
            saved: false,
            questionId: row.id,
            question: row.question,
            conflictFields,
            ...(missingEvidenceFields.length > 0 ? { evidenceMissingFields: [...missingEvidenceFields] } : {}),
            latestSnapshot: questionConflictSnapshot(row, conflictFields),
            validationError:
              missingEvidenceFields.length > 0
                ? `The original-value evidence for ${missingEvidenceFields.join(", ")} is missing, so nothing was written. ` +
                  "Call list_questions to read the current values, then propose again with fresh evidence."
                : `The ${conflictFields.join(", ")} of this question changed after the proposal was made, so nothing was written. ` +
                  "Call list_questions to read the current values, then propose again against them.",
          };
        }

        // Conditional write: scalar fields carry their just-read values and
        // every update carries the row's updatedAt version in the where clause,
        // so even a tag-only edit cannot win the residual inside-transaction
        // race and overwrite silently. Tag resolution only happens now —
        // never during preview or verification.
        const scalarData: Prisma.QuestionUpdateManyMutationInput = {};
        const scalarConditions: Prisma.QuestionWhereInput = {};
        if (semantic.changedInput.question !== undefined) {
          scalarData.question = semantic.changedInput.question;
          scalarConditions.question = row.question;
        }
        if (semantic.changedInput.answer !== undefined) {
          scalarData.answer = semantic.renderedAnswer ?? null;
          scalarConditions.answer = row.answer;
        }
        // Never rely on vendor-specific @updatedAt handling in updateMany:
        // every real write explicitly advances the same version column the CAS
        // predicate checked. For a tag-only write this first statement is also
        // the row-version write that the subsequent relation set completes in
        // the same transaction.
        scalarData.updatedAt = new Date();
        const written = await tx.question.updateMany({
          where: {
            id: row.id,
            createdBy: input.userId,
            deletedAt: null,
            isActive: true,
            updatedAt: row.updatedAt,
            ...scalarConditions,
          },
          data: scalarData,
        });
        if (written.count === 0) {
          const fresh = await tx.question.findFirst({
            where: { id: row.id, createdBy: input.userId, deletedAt: null, isActive: true },
            select: {
              id: true,
              question: true,
              answer: true,
              updatedAt: true,
              tags: { select: { id: true, value: true, label: true } },
            },
          });
          if (!fresh) {
            return {
              action: "update" as const,
              status: "failed" as const,
              saved: false,
              questionId: row.id,
              detail: QUESTION_WRITE_TARGET_UNAVAILABLE_ERROR,
            };
          }
          const raced = diffQuestionUpdateInput(fresh, {
            ...(data.question !== undefined ? { question: data.question } : {}),
            ...(data.answer !== undefined ? { answer: data.answer } : {}),
            ...(data.tags !== undefined ? { tags: data.tags } : {}),
          });
          if (raced.noChanges) {
            return {
              action: "update" as const,
              status: "ok" as const,
              saved: true,
              questionId: row.id,
              question: fresh.question,
              noChanges: true,
              changedFields: [],
              fieldDiffs: [],
              newTags: [],
            };
          }
          return {
            action: "update" as const,
            status: "failed" as const,
            saved: false,
            questionId: row.id,
            question: fresh.question,
            conflictFields: raced.changedFields,
            latestSnapshot: questionConflictSnapshot(fresh, raced.changedFields),
            validationError:
              "The question changed while the write was being applied, so nothing was written. " +
              "Call list_questions to read the current values, then propose again against them.",
          };
        }

        let newTags: string[] = [];
        if (semantic.changedInput.tags !== undefined) {
          const resolved = await resolveTags(
            semantic.changedInput.tags,
            input.userId,
            APP_CONSTANTS.MAX_JOB_TAGS,
            tx,
          );
          await tx.question.update({
            where: { id: row.id },
            data: { tags: { set: resolved.resolved.map((tag) => ({ id: tag.id })) } },
          });
          newTags = resolved.resolved.filter((r) => r.created).map((r) => r.label);
        }

        return {
          action: "update" as const,
          status: "ok" as const,
          saved: true,
          questionId: row.id,
          question: semantic.changedInput.question ?? row.question,
          noChanges: false,
          changedFields: [...semantic.changedFields],
          fieldDiffs: semantic.diffs.map((row) => ({
            field: row.field,
            before: row.before,
            after: row.after,
            ...(row.cleared ? { cleared: true } : {}),
          })),
          ...(newTags.length > 0 ? { newTags } : {}),
        };
      });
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
        // Same empty-render abort as update: a non-empty answer that renders
        // to no visible text must not silently persist as a NULL answer.
        if (item.answer !== undefined && questionAnswerRendersEmpty(item.answer)) {
          failedCount += 1;
          results.push({
            index: item.index,
            question: item.question,
            status: "failed",
            detail: "The answer renders to empty visible content; revise it or omit the answer.",
          });
          continue;
        }
        const created = await inWriteTransaction(db, (tx) =>
          createQuestionFromNames(
            {
              question: item.question,
              ...(item.answer !== undefined ? { answer: item.answer } : {}),
              ...(item.tags !== undefined ? { tags: item.tags } : {}),
              createdVia: APP_CONSTANTS.AGENT_CHAT_CREATED_VIA,
            },
            input.userId,
            tx,
          ),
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
