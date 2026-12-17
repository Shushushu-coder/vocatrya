import { UNTAGGED_QUESTIONS } from "@/models/question.model";
import prisma from "@/lib/db";
import type { Prisma } from "@prisma/client";
import { orderQuestionRowsForDisplay } from "./questionOrder";
import { activeQuestionWhere } from "./questionVisibility";

export const questionInclude = {
  tags: true,
  folder: { select: { id: true, name: true } },
} as const;

function applyQuestionFilters(
  whereClause: Prisma.QuestionWhereInput,
  filter?: string,
  search?: string,
) {
  if (filter) {
    whereClause.tags = filter === UNTAGGED_QUESTIONS ? { none: {} } : { some: { id: filter } };
  }
  if (search) {
    whereClause.OR = [
      { question: { contains: search } },
      { answer: { contains: search } },
    ];
  }
}

// scopeFolderId is tri-state: undefined = all questions, null = unfiled,
// otherwise one real folder. Every single-scope list — filtered or not — is a
// subsequence of that scope's sparse/manual display order. Only the aggregate
// all-questions view stays flat createdAt desc.
export async function listQuestionsForUser(params: {
  userId: string;
  page: number;
  limit: number;
  filter?: string;
  search?: string;
  scopeFolderId?: string | null;
}) {
  const { userId, page, limit, filter, search, scopeFolderId } = params;
  const whereClause: Prisma.QuestionWhereInput = activeQuestionWhere(userId);
  if (scopeFolderId !== undefined) whereClause.folderId = scopeFolderId;
  applyQuestionFilters(whereClause, filter, search);

  if (scopeFolderId !== undefined) {
    const offset = (page - 1) * limit;
    const meta = await prisma.question.findMany({
      where: whereClause,
      select: { id: true, createdAt: true, folderId: true, folderSortOrder: true },
    });
    const orderedIds = orderQuestionRowsForDisplay(meta).map((row) => row.id);
    const pageIds = orderedIds.slice(offset, offset + limit);
    const rows = pageIds.length
      ? await prisma.question.findMany({
          where: { id: { in: pageIds } },
          include: questionInclude,
        })
      : [];
    const byId = new Map(rows.map((row) => [row.id, row]));
    return {
      data: pageIds.flatMap((id) => {
        const row = byId.get(id);
        return row ? [row] : [];
      }),
      total: orderedIds.length,
    };
  }

  const offset = (page - 1) * limit;
  const [data, total] = await Promise.all([
    prisma.question.findMany({
      where: whereClause,
      include: questionInclude,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: offset,
      take: limit,
    }),
    prisma.question.count({ where: whereClause }),
  ]);

  return { data, total };
}

// `search` mirrors listQuestionsForUser so each tag count is "questions that
// would match if this tag were selected": every other filter applies, the tag
// restriction itself does not. Multi-tag questions therefore contribute to
// each of their tags, while totalQuestions stays a distinct-row count.
export async function listTagsWithQuestionCountsForUser(
  userId: string,
  options?: {
    search?: string;
    folderId?: string | null;
  },
) {
  const questionFilter: Prisma.QuestionWhereInput = activeQuestionWhere(userId);
  if (options?.folderId !== undefined) questionFilter.folderId = options.folderId;
  if (options?.search) {
    questionFilter.OR = [
      { question: { contains: options.search } },
      { answer: { contains: options.search } },
    ];
  }

  const tags = await prisma.tag.findMany({
    where: { createdBy: userId },
    include: {
      _count: {
        select: { questions: { where: questionFilter } },
      },
    },
    orderBy: { label: "asc" },
  });

  const data = tags.map((tag) => ({
    id: tag.id,
    label: tag.label,
    value: tag.value,
    questionCount: tag._count.questions,
  }));

  const totalQuestions = await prisma.question.count({
    where: questionFilter,
  });

  const untaggedCount = await prisma.question.count({
    where: { ...questionFilter, tags: { none: {} } },
  });
  return { data, totalQuestions, untaggedCount };
}
