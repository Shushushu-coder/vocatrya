import type { Prisma, PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import { APP_CONSTANTS } from "@/lib/constants";
import { resolveTags, type ResolvedEntity } from "@/lib/jobs/resolve";
import { renderQuestionAnswerMarkdown } from "./createQuestionFromNames";

type EntityClient = PrismaClient | Prisma.TransactionClient;

/**
 * Ownership-scoped question update driven by the agent write tool. Mirrors
 * updateQuestion in question.actions.ts field-for-field, but takes userId
 * directly (no NextAuth session) and resolves tag labels instead of tag ids —
 * only fields the caller passes change.
 *
 * Soft-deleted or inactive rows are never updated: the same archived/inactive
 * exclusion the read tool applies is also the write boundary.
 */
export interface UpdateQuestionFromNamesInput {
  questionId: string;
  /** Replacement question text. Omit to keep the current text. */
  question?: string;
  /** Replacement answer in markdown. Omit to keep; empty string clears it. */
  answer?: string;
  /** Complete replacement tag label list. Omit to keep; [] clears all tags. */
  tags?: string[];
}

export type UpdateQuestionFromNamesResult =
  | {
      status: "updated";
      questionId: string;
      resolutions: ResolvedEntity[];
      dropped: string[];
    }
  | { status: "not_found" };

export async function updateQuestionFromNames(
  input: UpdateQuestionFromNamesInput,
  userId: string,
  db: EntityClient = prisma,
): Promise<UpdateQuestionFromNamesResult> {
  const existing = await db.question.findFirst({
    where: {
      id: input.questionId,
      createdBy: userId,
      deletedAt: null,
      isActive: true,
    },
    select: { id: true },
  });
  if (!existing) return { status: "not_found" };

  const resolved =
    input.tags === undefined
      ? null
      : await resolveTags(input.tags, userId, APP_CONSTANTS.MAX_JOB_TAGS, db);

  const data: Prisma.QuestionUncheckedUpdateInput = {};
  if (input.question !== undefined) data.question = input.question;
  if (input.answer !== undefined) {
    data.answer = renderQuestionAnswerMarkdown(input.answer);
  }
  if (resolved) {
    data.tags = { set: resolved.resolved.map((t) => ({ id: t.id })) };
  }

  await db.question.update({ where: { id: existing.id }, data });

  return {
    status: "updated",
    questionId: existing.id,
    resolutions: resolved?.resolved ?? [],
    dropped: resolved?.dropped ?? [],
  };
}
