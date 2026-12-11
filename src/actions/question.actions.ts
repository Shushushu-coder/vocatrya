"use server";
import prisma from "@/lib/db";
import { handleError } from "@/lib/utils";
import { AddQuestionFormSchema } from "@/models/addQuestionForm.schema";
import { requireUser } from "./shared";
import { APP_CONSTANTS } from "@/lib/constants";
import { hasDescription } from "@/lib/tasks/description";
import { z } from "zod";
import {
  createQuestionFolder as createQuestionFolderService,
  deleteQuestionFolder as deleteQuestionFolderService,
  getQuestionFolderOverview as getQuestionFolderOverviewService,
  moveQuestionsToFolder as moveQuestionsToFolderService,
  renameQuestionFolder as renameQuestionFolderService,
  reorderQuestion as reorderQuestionService,
  requireOwnedFolder,
  QuestionFolderError,
} from "@/lib/questions/questionFolderService";
import {
  listQuestionsForUser,
  listTagsWithQuestionCountsForUser,
  questionInclude,
} from "@/lib/questions/questionListService";
import { activeQuestionWhere } from "@/lib/questions/questionVisibility";
import { updateQuestionForUser } from "@/lib/questions/questionWriteService";

// Tiptap's "empty" is still markup ("", "<p></p>", "<p>&nbsp;</p>", ...);
// anything without real text persists as NULL rather than placeholder HTML.
const normalizeQuestionAnswer = (answer: string) =>
  hasDescription(answer) ? answer : null;

const MAX_QUESTIONS_PAGE_SIZE = 100;

function assertOptionalString(value: unknown, fieldName: string) {
  if (value !== undefined && typeof value !== "string") {
    throw new Error(`${fieldName} must be a string`);
  }
}

function assertNullableId(value: unknown, fieldName: string) {
  if (value == null) return;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${fieldName} must be a non-empty string or null`);
  }
}

function assertRequiredId(value: unknown, fieldName: string) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${fieldName} must be a non-empty string`);
  }
}

// scopeFolderId is tri-state: undefined = all questions, null = unfiled,
// otherwise one real folder. Every single-scope list — filtered or not — is a
// subsequence of that scope's sparse/manual display order. Only the aggregate
// all-questions view stays flat createdAt desc.
export const getQuestionsList = async (
  page: number = 1,
  limit: number = APP_CONSTANTS.RECORDS_PER_PAGE,
  filter?: string,
  search?: string,
  scopeFolderId?: string | null,
): Promise<any | undefined> => {
  try {
    const user = await requireUser();
    if (!Number.isInteger(page) || page < 1) throw new Error("page must be a positive integer");
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_QUESTIONS_PAGE_SIZE) {
      throw new Error(`limit must be an integer between 1 and ${MAX_QUESTIONS_PAGE_SIZE}`);
    }
    assertOptionalString(filter, "filter");
    assertOptionalString(search, "search");
    assertNullableId(scopeFolderId, "scopeFolderId");
    if (scopeFolderId != null) await requireOwnedFolder(prisma, user.id, scopeFolderId);
    const result = await listQuestionsForUser({
      userId: user.id,
      page,
      limit,
      filter,
      search,
      scopeFolderId,
    });

    return { success: true, ...result };
  } catch (error) {
    return handleError(error, "Failed to fetch questions list.");
  }
};

export const getQuestionById = async (
  questionId: string
): Promise<any | undefined> => {
  try {
    const user = await requireUser();
    assertRequiredId(questionId, "questionId");

    const question = await prisma.question.findFirst({
      where: { id: questionId, ...activeQuestionWhere(user.id) },
      include: questionInclude,
    });

    if (!question) {
      return { success: false, message: "Question not found" };
    }

    return { success: true, data: question };
  } catch (error) {
    return handleError(error, "Failed to fetch question.");
  }
};

export const createQuestion = async (
  data: z.infer<typeof AddQuestionFormSchema>
): Promise<any | undefined> => {
  try {
    const user = await requireUser();

    // id only exists on the edit path; stripping it keeps the legacy "TBD"
    // allowance unreachable from create.
    const validatedData = AddQuestionFormSchema.parse({ ...data, id: undefined });
    if (validatedData.folderId) {
      await requireOwnedFolder(prisma, user.id, validatedData.folderId);
    }

    const question = await prisma.question.create({
      data: {
        question: validatedData.question,
        answer: normalizeQuestionAnswer(validatedData.answer),
        createdBy: user.id,
        folderId: validatedData.folderId ?? null,
        tags: validatedData.tagIds?.length
          ? { connect: validatedData.tagIds.map((id) => ({ id })) }
          : undefined,
      },
      include: questionInclude,
    });

    return { success: true, data: question };
  } catch (error) {
    return handleError(error, "Failed to create question.");
  }
};

export const updateQuestion = async (
  data: z.infer<typeof AddQuestionFormSchema>
): Promise<any | undefined> => {
  try {
    const user = await requireUser();

    if (!data.id) throw new Error("Question ID is required for update");

    const validatedData = AddQuestionFormSchema.parse(data);
    const question = await updateQuestionForUser({
      userId: user.id,
      id: data.id,
      question: validatedData.question,
      answer: normalizeQuestionAnswer(validatedData.answer),
      tagIds: validatedData.tagIds,
      folderId: validatedData.folderId,
    });

    return { success: true, data: question };
  } catch (error) {
    return handleError(error, "Failed to update question.");
  }
};

export const deleteQuestion = async (
  questionId: string
): Promise<any | undefined> => {
  try {
    const user = await requireUser();
    assertRequiredId(questionId, "questionId");

    const deleted = await prisma.question.updateMany({
      where: { id: questionId, ...activeQuestionWhere(user.id) },
      data: { deletedAt: new Date(), isActive: false },
    });
    if (deleted.count === 0) throw new Error("Question not found or already deleted");

    return { success: true };
  } catch (error) {
    return handleError(error, "Failed to delete question.");
  }
};

export const getTagsWithQuestionCounts = async (options?: {
  search?: string;
  folderId?: string | null;
}): Promise<any | undefined> => {
  try {
    const user = await requireUser();
    assertOptionalString(options?.search, "search");
    assertNullableId(options?.folderId, "folderId");
    if (options?.folderId != null) await requireOwnedFolder(prisma, user.id, options.folderId);

    const result = await listTagsWithQuestionCountsForUser(user.id, options);
    return { success: true, ...result };
  } catch (error) {
    return handleError(error, "Failed to fetch tags with question counts.");
  }
};

function withQuestionFolderErrorCode(error: unknown, fallbackMessage: string) {
  const result = handleError(error, fallbackMessage);
  return error instanceof QuestionFolderError
    ? { ...result, code: error.code }
    : result;
}

export const getQuestionFolders = async (): Promise<any | undefined> => {
  try {
    const user = await requireUser();
    const overview = await getQuestionFolderOverviewService(user.id);
    return { success: true, data: overview };
  } catch (error) {
    return handleError(error, "Failed to fetch question folders.");
  }
};

export const createQuestionFolder = async (name: string): Promise<any | undefined> => {
  try {
    const user = await requireUser();
    if (typeof name !== "string") throw new Error("name must be a string");
    const folder = await createQuestionFolderService(user.id, name);
    return { success: true, data: folder };
  } catch (error) {
    return withQuestionFolderErrorCode(error, "Failed to create question folder.");
  }
};

export const renameQuestionFolder = async (
  folderId: string,
  name: string,
): Promise<any | undefined> => {
  try {
    const user = await requireUser();
    assertRequiredId(folderId, "folderId");
    if (typeof name !== "string") throw new Error("name must be a string");
    const folder = await renameQuestionFolderService(user.id, folderId, name);
    return { success: true, data: folder };
  } catch (error) {
    return withQuestionFolderErrorCode(error, "Failed to rename question folder.");
  }
};

export const deleteQuestionFolder = async (folderId: string): Promise<any | undefined> => {
  try {
    const user = await requireUser();
    assertRequiredId(folderId, "folderId");
    const result = await deleteQuestionFolderService(user.id, folderId);
    return { success: true, data: result };
  } catch (error) {
    return withQuestionFolderErrorCode(error, "Failed to delete question folder.");
  }
};

export const moveQuestionsToFolder = async (
  questionIds: string[],
  targetFolderId: string | null,
): Promise<any | undefined> => {
  try {
    const user = await requireUser();
    if (!Array.isArray(questionIds) || questionIds.some((id) => typeof id !== "string" || id.trim().length === 0)) {
      throw new Error("questionIds must be an array of non-empty strings");
    }
    assertNullableId(targetFolderId, "targetFolderId");
    const result = await moveQuestionsToFolderService(user.id, questionIds, targetFolderId);
    return { success: true, data: result };
  } catch (error) {
    return withQuestionFolderErrorCode(error, "Failed to move questions.");
  }
};

export const reorderQuestion = async (
  scopeFolderId: string | null,
  questionId: string,
  afterQuestionId: string | null,
): Promise<any | undefined> => {
  try {
    const user = await requireUser();
    assertNullableId(scopeFolderId, "scopeFolderId");
    assertRequiredId(questionId, "questionId");
    assertNullableId(afterQuestionId, "afterQuestionId");
    const result = await reorderQuestionService(user.id, scopeFolderId, questionId, afterQuestionId);
    return { success: true, data: result };
  } catch (error) {
    return withQuestionFolderErrorCode(error, "Failed to reorder question.");
  }
};
