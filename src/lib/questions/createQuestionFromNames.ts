import MarkdownIt from "markdown-it";
import type { Prisma, PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import { APP_CONSTANTS } from "@/lib/constants";
import { hasDescription } from "@/lib/tasks/description";
import { resolveTags, type ResolvedEntity } from "@/lib/jobs/resolve";

type EntityClient = PrismaClient | Prisma.TransactionClient;

// html:false escapes any raw HTML in the input; TipTapContentViewer further
// strips unrecognized tags, so the stored/rendered answer is safe.
const md = new MarkdownIt({ html: false, linkify: false, breaks: true });

// TipTap's "empty" is still markup; anything without real text persists as
// NULL rather than placeholder HTML (same rule question.actions.ts applies).
export function renderQuestionAnswerMarkdown(answer: string): string | null {
  const trimmed = answer.trim();
  if (!trimmed) return null;
  const html = md.render(trimmed);
  return hasDescription(html) ? html : null;
}

export interface CreateQuestionFromNamesInput {
  question: string;
  /** Optional reference answer in markdown — absent or blank stores NULL. */
  answer?: string;
  tags?: string[];
  createdVia?: string;
}

export interface CreateQuestionFromNamesResult {
  questionId: string;
  resolutions: ResolvedEntity[];
  message: string;
}

export async function createQuestionFromNames(
  input: CreateQuestionFromNamesInput,
  userId: string,
  db: EntityClient = prisma,
): Promise<CreateQuestionFromNamesResult> {
  const { question, answer, tags = [], createdVia } = input;

  const resolvedTagsResult = await resolveTags(tags, userId, APP_CONSTANTS.MAX_JOB_TAGS, db);
  const resolutions: ResolvedEntity[] = resolvedTagsResult.resolved;

  const created = await db.question.create({
    data: {
      question,
      answer: answer === undefined ? null : renderQuestionAnswerMarkdown(answer),
      createdBy: userId,
      createdVia: createdVia ?? null,
      tags: { connect: resolvedTagsResult.resolved.map((t) => ({ id: t.id })) },
    },
  });

  const message = buildSuccessMessage(resolutions, resolvedTagsResult.dropped, created.id);

  return {
    questionId: created.id,
    resolutions,
    message,
  };
}

function buildSuccessMessage(
  resolutions: ResolvedEntity[],
  droppedTags: string[],
  questionId: string,
): string {
  const parts = resolutions.map((r) => {
    const action = r.created ? "Created" : "Matched";
    return `${action} ${r.label}`;
  });
  let msg = parts.length > 0 ? parts.join("; ") + ". " : "";
  msg += `Question created (id: ${questionId}).`;
  if (droppedTags.length > 0) {
    msg += ` Dropped tags exceeding limit: ${droppedTags.join(", ")}.`;
  }
  return msg;
}
