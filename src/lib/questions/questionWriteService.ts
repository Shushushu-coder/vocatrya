import type { Prisma, PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import {
  moveQuestionsToFolderInTransaction,
  requireOwnedFolder,
} from "./questionFolderService";
import { questionInclude } from "./questionListService";
import { activeQuestionWhere } from "./questionVisibility";

type EntityClient = PrismaClient | Prisma.TransactionClient;

type UpdateQuestionInput = {
  userId: string;
  id: string;
  question: string;
  answer: string | null;
  tagIds?: string[];
  folderId?: string | null;
};

async function updateQuestionRow(db: EntityClient, params: UpdateQuestionInput) {
  return db.question.update({
    where: { ...activeQuestionWhere(params.userId), id: params.id },
    data: {
      question: params.question,
      answer: params.answer,
      tags: {
        set: params.tagIds?.map((id) => ({ id })) || [],
      },
    },
    include: questionInclude,
  });
}

export async function updateQuestionForUser(
  params: UpdateQuestionInput,
  db: PrismaClient = prisma,
) {
  if (params.folderId === undefined) {
    return updateQuestionRow(db, params);
  }

  return db.$transaction(async (tx) => {
    if (params.folderId) {
      await requireOwnedFolder(tx, params.userId, params.folderId);
    }
    const question = await updateQuestionRow(tx, params);
    // Folder changes are moves, not in-place edits: the service appends the
    // question at the target scope end and materializes the affected ordering.
    const targetFolderId = params.folderId ?? null;
    const folderChanged = (question.folderId ?? null) !== targetFolderId;
    if (!folderChanged) return question;

    await moveQuestionsToFolderInTransaction(tx, params.userId, [params.id], targetFolderId);
    const movedQuestion = await tx.question.findFirst({
      where: { ...activeQuestionWhere(params.userId), id: params.id },
      include: questionInclude,
    });
    if (!movedQuestion) throw new Error("Question not found after folder move");
    return movedQuestion;
  });
}
