import type { Prisma, PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import { canonicalizeEntityValue } from "@/lib/jobs/canonicalize";
import { getDescriptionExcerpt, hasDescription } from "@/lib/tasks/description";
import type {
  AgentListQuestionsResult,
  AgentQuestionSummary,
} from "@/models/agent.model";

export const AGENT_QUESTION_LIST_CAP = 40;
export const AGENT_QUESTION_LIST_DEFAULT = 20;

type EntityClient = PrismaClient | Prisma.TransactionClient;

export type AgentListQuestionsOptions = {
  query?: string;
  tag?: string;
  limit?: number;
  offset?: number;
};

type QuestionRow = {
  id: string;
  question: string;
  answer: string | null;
  category: string | null;
  createdAt: Date;
  tags: { id: string; label: string }[];
};

function summaryOf(row: QuestionRow): AgentQuestionSummary {
  const answered = hasDescription(row.answer);
  return {
    id: row.id,
    question: row.question,
    hasAnswer: answered,
    answerPreview: answered ? getDescriptionExcerpt(row.answer) : null,
    tags: [...row.tags]
      .sort((a, b) => a.label.localeCompare(b.label))
      .map((tag) => ({ id: tag.id, label: tag.label })),
    category: row.category,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Ownership-scoped question-bank read for the agent. Soft-deleted and inactive
 * rows are excluded at the database boundary, never merely hidden afterwards.
 */
export async function listQuestionsForAgent(
  userId: string,
  options?: AgentListQuestionsOptions,
  db: EntityClient = prisma,
): Promise<AgentListQuestionsResult> {
  const limit =
    typeof options?.limit === "number" && Number.isFinite(options.limit)
      ? Math.min(AGENT_QUESTION_LIST_CAP, Math.max(1, Math.trunc(options.limit)))
      : AGENT_QUESTION_LIST_DEFAULT;
  const offset =
    typeof options?.offset === "number" && Number.isFinite(options.offset)
      ? Math.max(0, Math.trunc(options.offset))
      : 0;
  const query = options?.query?.trim().slice(0, 200) || undefined;
  const tagLabel = options?.tag?.trim().slice(0, 60) || undefined;

  const where: Prisma.QuestionWhereInput = {
    createdBy: userId,
    deletedAt: null,
    isActive: true,
  };
  if (query) {
    where.OR = [
      { question: { contains: query } },
      { answer: { contains: query } },
    ];
  }

  if (tagLabel) {
    const value = canonicalizeEntityValue(tagLabel);
    const tag = value
      ? await db.tag.findUnique({
          where: { value_createdBy: { value, createdBy: userId } },
          select: { id: true },
        })
      : null;
    if (!tag) {
      const available = await db.tag.findMany({
        where: { createdBy: userId },
        orderBy: { label: "asc" },
        select: { label: true },
      });
      return {
        status: "tag_not_found",
        tag: tagLabel,
        availableTags: available.map((row) => row.label),
      };
    }
    where.tags = { some: { id: tag.id } };
  }

  const [rows, total] = await Promise.all([
    db.question.findMany({
      where,
      select: {
        id: true,
        question: true,
        answer: true,
        category: true,
        createdAt: true,
        tags: { select: { id: true, label: true } },
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: offset,
      take: limit,
    }),
    db.question.count({ where }),
  ]);

  const hasMore = offset + rows.length < total;
  return {
    status: "ok",
    questions: rows.map(summaryOf),
    total,
    truncated: hasMore,
    offset,
    hasMore,
  };
}
