import type { Prisma, PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import { canonicalizeEntityValue } from "@/lib/jobs/canonicalize";
import { hasQuestionAnswer } from "@/lib/questions/questionAnswer";
import { normalizeQuestionFolderName } from "@/lib/questions/questionFolderName";
import { getDescriptionExcerpt } from "@/lib/tasks/description";
import type {
  AgentListQuestionsResult,
  AgentQuestionSummary,
} from "@/models/agent.model";

export const AGENT_QUESTION_LIST_CAP = 40;
export const AGENT_QUESTION_LIST_DEFAULT = 20;
const AGENT_QUESTION_IDS_CAP = 10;
const AGENT_QUESTION_FOLDER_LIST_CAP = 50;
const SINGLE_ANSWER_MAX_CHARS = 12_000;
const MULTI_ANSWER_MAX_CHARS = 6_000;
const BATCH_ANSWER_TOTAL_BUDGET = 24_000;

type EntityClient = PrismaClient | Prisma.TransactionClient;

export type AgentListQuestionsOptions = {
  query?: string;
  tag?: string;
  folder?: string;
  questionIds?: string[];
  includeAnswers?: boolean;
  limit?: number;
  offset?: number;
};

type QuestionRow = {
  id: string;
  question: string;
  answer: string | null;
  category: string | null;
  createdAt: Date;
  folder: { id: string; name: string } | null;
  tags: { id: string; label: string }[];
};

function toFullAnswerText(html?: string | null): string {
  if (!html) return "";
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|blockquote|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function summaryOf(
  row: QuestionRow,
  answerBudget?: { perItemMax: number; remaining: number },
): AgentQuestionSummary {
  const answered = hasQuestionAnswer(row.answer);
  const base: AgentQuestionSummary = {
    id: row.id,
    question: row.question,
    hasAnswer: answered,
    answerPreview: answered ? getDescriptionExcerpt(row.answer) : null,
    folder: row.folder ? { id: row.folder.id, name: row.folder.name } : null,
    tags: [...row.tags]
      .sort((a, b) => a.label.localeCompare(b.label))
      .map((tag) => ({ id: tag.id, label: tag.label })),
    category: row.category,
    createdAt: row.createdAt.toISOString(),
  };

  if (answerBudget) {
    if (!answered) {
      base.answer = null;
      base.answerTruncated = false;
    } else {
      const full = toFullAnswerText(row.answer);
      const allowed = Math.min(answerBudget.perItemMax, Math.max(0, answerBudget.remaining));
      if (full.length <= allowed) {
        base.answer = full;
        base.answerTruncated = false;
        answerBudget.remaining -= full.length;
      } else {
        base.answer = allowed > 0 ? `${full.slice(0, allowed).trimEnd()}…` : "";
        base.answerTruncated = true;
        answerBudget.remaining = Math.max(0, answerBudget.remaining - allowed);
      }
    }
  }

  return base;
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
  const folderName = options?.folder?.trim().slice(0, 80) || undefined;
  const questionIds = Array.isArray(options?.questionIds)
    ? [...new Set(options.questionIds.map((id) => id.trim()).filter(Boolean))].slice(
        0,
        AGENT_QUESTION_IDS_CAP,
      )
    : undefined;
  const includeAnswers =
    typeof options?.includeAnswers === "boolean"
      ? options.includeAnswers
      : Boolean(questionIds && questionIds.length > 0);

  const where: Prisma.QuestionWhereInput = {
    createdBy: userId,
    deletedAt: null,
    isActive: true,
  };
  if (query) {
    where.OR = [
      { question: { contains: query } },
      { answer: { contains: query } },
      { folder: { is: { name: { contains: query } } } },
    ];
  }
  if (questionIds && questionIds.length > 0) {
    where.id = { in: questionIds };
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

  if (folderName) {
    const nameKey = normalizeQuestionFolderName(folderName);
    const folder = nameKey
      ? await db.questionFolder.findUnique({
          where: { userId_nameKey: { userId, nameKey } },
          select: { id: true },
        })
      : null;
    if (folder) {
      where.folderId = folder.id;
    } else if (nameKey === "未归类" || nameKey === "uncategorized") {
      where.folderId = null;
    } else {
      const available = await db.questionFolder.findMany({
        where: { userId },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: AGENT_QUESTION_FOLDER_LIST_CAP,
        select: { name: true },
      });
      return {
        status: "folder_not_found",
        folder: folderName,
        availableFolders: available.map((row) => row.name),
      };
    }
  }

  const [rows, total, folderRows] = await Promise.all([
    db.question.findMany({
      where,
      select: {
        id: true,
        question: true,
        answer: true,
        category: true,
        createdAt: true,
        folder: { select: { id: true, name: true } },
        tags: { select: { id: true, label: true } },
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: offset,
      take: limit,
    }),
    db.question.count({ where }),
    db.questionFolder.findMany({
      where: { userId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: AGENT_QUESTION_FOLDER_LIST_CAP,
      select: {
        id: true,
        name: true,
        _count: {
          select: {
            questions: {
              where: { createdBy: userId, deletedAt: null, isActive: true },
            },
          },
        },
      },
    }),
  ]);

  const answerBudget = includeAnswers
    ? {
        perItemMax: rows.length === 1 ? SINGLE_ANSWER_MAX_CHARS : MULTI_ANSWER_MAX_CHARS,
        remaining: BATCH_ANSWER_TOTAL_BUDGET,
      }
    : undefined;

  const hasMore = offset + rows.length < total;
  return {
    status: "ok",
    questions: rows.map((row) => summaryOf(row, answerBudget)),
    folders: folderRows.map((folder) => ({
      id: folder.id,
      name: folder.name,
      questionCount: folder._count.questions,
    })),
    total,
    truncated: hasMore,
    offset,
    hasMore,
  };
}
