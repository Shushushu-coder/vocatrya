import type { Prisma, PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import {
  applyQuestionReorder,
  orderQuestionRowsForDisplay,
  QuestionOrderError,
  type QuestionOrderRow,
} from "./questionOrder";
import {
  isValidQuestionFolderDisplayName,
  normalizeQuestionFolderDisplayName,
  normalizeQuestionFolderName,
  QUESTION_FOLDER_NAME_MAX_LENGTH,
} from "./questionFolderName";
import { activeQuestionWhere } from "./questionVisibility";

export { normalizeQuestionFolderName, QUESTION_FOLDER_NAME_MAX_LENGTH } from "./questionFolderName";

type EntityClient = PrismaClient | Prisma.TransactionClient;

export class QuestionFolderError extends Error {
  constructor(
    public code:
      | "INVALID_NAME"
      | "DUPLICATE_NAME"
      | "FOLDER_NOT_FOUND"
      | "QUESTION_NOT_FOUND"
      | "CROSS_SCOPE_REORDER",
    message: string,
  ) {
    super(message);
    this.name = "QuestionFolderError";
  }
}

function validateFolderName(name: string): { name: string; nameKey: string } {
  const displayName = normalizeQuestionFolderDisplayName(name);
  if (!isValidQuestionFolderDisplayName(displayName)) {
    throw new QuestionFolderError(
      "INVALID_NAME",
      `Folder name must be 1-${QUESTION_FOLDER_NAME_MAX_LENGTH} characters and cannot contain control characters.`,
    );
  }
  return { name: displayName, nameKey: normalizeQuestionFolderName(displayName) };
}

export async function requireOwnedFolder(
  db: EntityClient,
  userId: string,
  folderId: string,
) {
  const folder = await db.questionFolder.findFirst({
    where: { id: folderId, userId },
    select: { id: true, name: true, nameKey: true },
  });
  if (!folder) throw new QuestionFolderError("FOLDER_NOT_FOUND", "Question folder not found");
  return folder;
}

function isUniqueConstraintError(error: unknown): boolean {
  return Boolean(
    error && typeof error === "object" && "code" in error
      && (error as { code?: unknown }).code === "P2002",
  );
}

function duplicateFolderNameError(): QuestionFolderError {
  return new QuestionFolderError("DUPLICATE_NAME", "A folder with this name already exists");
}

async function assertFolderNameAvailable(
  db: EntityClient,
  userId: string,
  nameKey: string,
  excludeFolderId?: string,
) {
  const existing = await db.questionFolder.findFirst({
    where: {
      userId,
      nameKey,
      ...(excludeFolderId ? { id: { not: excludeFolderId } } : {}),
    },
    select: { id: true },
  });
  if (existing) throw duplicateFolderNameError();
}

export async function listQuestionFolders(userId: string, db: EntityClient = prisma) {
  return db.questionFolder.findMany({
    where: { userId },
    include: {
      _count: {
        select: {
          questions: { where: { deletedAt: null, isActive: true } },
        },
      },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
}

export async function getQuestionFolderOverview(userId: string, db: PrismaClient = prisma) {
  const activeWhere = activeQuestionWhere(userId);
  const [folders, totalQuestions, unfiledCount, totalCounts] = await Promise.all([
    listQuestionFolders(userId, db),
    db.question.count({ where: activeWhere }),
    db.question.count({ where: { ...activeWhere, folderId: null } }),
    db.question.groupBy({
      by: ["folderId"],
      where: { createdBy: userId, folderId: { not: null } },
      _count: { _all: true },
    }),
  ]);
  const totalCountByFolder = new Map(
    totalCounts.map((row) => [row.folderId, row._count._all]),
  );

  return {
    folders: folders.map((folder) => ({
      id: folder.id,
      name: folder.name,
      createdAt: folder.createdAt,
      updatedAt: folder.updatedAt,
      questionCount: folder._count.questions,
      totalQuestionCount: totalCountByFolder.get(folder.id) ?? 0,
    })),
    totalQuestions,
    unfiledCount,
  };
}

export async function createQuestionFolder(
  userId: string,
  inputName: string,
  db: EntityClient = prisma,
) {
  const { name, nameKey } = validateFolderName(inputName);
  await assertFolderNameAvailable(db, userId, nameKey);
  try {
    return await db.questionFolder.create({
      data: { userId, name, nameKey },
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) throw duplicateFolderNameError();
    throw error;
  }
}

export async function renameQuestionFolder(
  userId: string,
  folderId: string,
  inputName: string,
  db: EntityClient = prisma,
) {
  await requireOwnedFolder(db, userId, folderId);
  const { name, nameKey } = validateFolderName(inputName);
  await assertFolderNameAvailable(db, userId, nameKey, folderId);
  try {
    return await db.questionFolder.update({
      where: { id: folderId },
      data: { name, nameKey },
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) throw duplicateFolderNameError();
    throw error;
  }
}

const orderScopeSelect = {
  id: true,
  createdAt: true,
  folderId: true,
  folderSortOrder: true,
} as const;

type ScopeRow = QuestionOrderRow;

function dedupeIds(ids: readonly string[]): string[] {
  return [...new Set(ids.filter((id) => typeof id === "string" && id.trim().length > 0))];
}

async function loadOrderingUniverse(db: EntityClient, userId: string): Promise<ScopeRow[]> {
  return db.question.findMany({
    where: { createdBy: userId },
    select: orderScopeSelect,
  });
}

async function persistScopeOrder(
  db: EntityClient,
  originalRows: readonly ScopeRow[],
  orderedIds: readonly string[],
  assignments: ReadonlyMap<string, string | null>,
): Promise<number> {
  const originalById = new Map(originalRows.map((row) => [row.id, row]));
  let changed = 0;
  for (const [index, id] of orderedIds.entries()) {
    const original = originalById.get(id);
    if (!original) continue;
    const nextFolderId = assignments.has(id)
      ? (assignments.get(id) as string | null)
      : original.folderId;
    if (original.folderId !== nextFolderId || original.folderSortOrder !== index) {
      await db.question.update({
        where: { id },
        data: { folderId: nextFolderId, folderSortOrder: index },
      });
      changed += 1;
    }
  }
  return changed;
}

function orderedIdsForScope(rows: readonly ScopeRow[], scopeFolderId: string | null): string[] {
  return orderQuestionRowsForDisplay(rows.filter((row) => row.folderId === scopeFolderId)).map((row) => row.id);
}

// Moves are explicit user operations, so moved questions are materialized at
// the target end. Rows already in the target are no-ops rather than being
// re-appended; duplicate ids are ignored after the first occurrence.
export async function moveQuestionsToFolderInTransaction(
  tx: Prisma.TransactionClient,
  userId: string,
  questionIds: readonly string[],
  targetFolderId: string | null,
): Promise<{ changed: number; movedIds: string[]; targetFolderId: string | null }> {
  const ids = dedupeIds(questionIds);
  if (ids.length === 0) return { changed: 0, movedIds: [], targetFolderId };

  if (targetFolderId != null) await requireOwnedFolder(tx, userId, targetFolderId);
  const rows = await loadOrderingUniverse(tx, userId);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const missing = ids.filter((id) => !byId.has(id));
  if (missing.length > 0) {
    throw new QuestionFolderError("QUESTION_NOT_FOUND", "One or more questions were not found");
  }

  const movingIds = ids.filter((id) => byId.get(id)!.folderId !== targetFolderId);
  if (movingIds.length === 0) return { changed: 0, movedIds: [], targetFolderId };
  const movingSet = new Set(movingIds);
  const assignments = new Map<string, string | null>(movingIds.map((id) => [id, targetFolderId]));
  const effectiveRows = rows.map((row) => ({
    ...row,
    folderId: assignments.has(row.id)
      ? (assignments.get(row.id) as string | null)
      : row.folderId,
  }));

  const affectedScopes = new Set<string | null>([
    targetFolderId,
    ...movingIds.map((id) => byId.get(id)!.folderId),
  ]);
  let changed = 0;
  for (const scope of affectedScopes) {
    let orderedIds: string[];
    if (scope === targetFolderId) {
      const baseIds = orderedIdsForScope(
        effectiveRows.filter((row) => !movingSet.has(row.id)),
        scope,
      );
      orderedIds = [...baseIds, ...movingIds];
    } else {
      orderedIds = orderedIdsForScope(effectiveRows, scope);
    }
    changed += await persistScopeOrder(tx, rows, orderedIds, assignments);
  }
  return { changed, movedIds: movingIds, targetFolderId };
}

export async function moveQuestionsToFolder(
  userId: string,
  questionIds: readonly string[],
  targetFolderId: string | null,
  db: PrismaClient = prisma,
): Promise<{ changed: number; movedIds: string[]; targetFolderId: string | null }> {
  return db.$transaction((tx) => moveQuestionsToFolderInTransaction(
    tx,
    userId,
    questionIds,
    targetFolderId,
  ));
}

export async function reorderQuestion(
  userId: string,
  scopeFolderId: string | null,
  questionId: string,
  afterQuestionId: string | null,
  db: PrismaClient = prisma,
): Promise<{ changed: number; orderedIds: string[] }> {
  return db.$transaction(async (tx) => {
    if (scopeFolderId != null) await requireOwnedFolder(tx, userId, scopeFolderId);
    const rows = await tx.question.findMany({
      where: { createdBy: userId, folderId: scopeFolderId },
      select: orderScopeSelect,
    });
    try {
      const result = applyQuestionReorder(rows, questionId, afterQuestionId);
      let changed = 0;
      for (const update of result.updates) {
        await tx.question.update({
          where: { id: update.id },
          data: { folderSortOrder: update.folderSortOrder },
        });
        changed += 1;
      }
      return { changed, orderedIds: result.orderedIds };
    } catch (error) {
      if (error instanceof QuestionOrderError && error.code === "QUESTION_NOT_FOUND" && afterQuestionId) {
        const after = await tx.question.findFirst({
          where: { id: afterQuestionId, createdBy: userId },
          select: { folderId: true },
        });
        if (after && after.folderId !== scopeFolderId) {
          throw new QuestionFolderError("CROSS_SCOPE_REORDER", "Cannot reorder across folder scopes");
        }
      }
      if (error instanceof QuestionOrderError) {
        throw new QuestionFolderError(
          error.code === "CROSS_SCOPE_REORDER" ? "CROSS_SCOPE_REORDER" : "QUESTION_NOT_FOUND",
          error.message,
        );
      }
      throw error;
    }
  });
}

// Deleting a folder is non-destructive: every question in it — including rows
// currently hidden by soft-delete/inactive filters — is appended to unfiled in
// the folder's display order before the Restrict-guarded folder row is removed.
export async function deleteQuestionFolder(
  userId: string,
  folderId: string,
  db: PrismaClient = prisma,
): Promise<{ movedCount: number; changed: number }> {
  return db.$transaction(async (tx) => {
    await requireOwnedFolder(tx, userId, folderId);
    const rowsInFolder = await tx.question.findMany({
      where: { createdBy: userId, folderId },
      select: orderScopeSelect,
    });
    const idsInDisplayOrder = orderQuestionRowsForDisplay(rowsInFolder).map((row) => row.id);

    if (idsInDisplayOrder.length === 0) {
      await tx.questionFolder.delete({ where: { id: folderId } });
      return { movedCount: 0, changed: 0 };
    }

    const rows = await loadOrderingUniverse(tx, userId);
    const movingSet = new Set(idsInDisplayOrder);
    const assignments = new Map<string, string | null>(idsInDisplayOrder.map((id) => [id, null]));
    const effectiveRows = rows.map((row) => ({
      ...row,
      folderId: assignments.has(row.id)
        ? (assignments.get(row.id) as string | null)
        : row.folderId,
    }));
    const targetBaseIds = orderedIdsForScope(
      effectiveRows.filter((row) => !movingSet.has(row.id)),
      null,
    );
    const orderedTargetIds = [...targetBaseIds, ...idsInDisplayOrder];
    const changed = await persistScopeOrder(tx, rows, orderedTargetIds, assignments);
    await tx.questionFolder.delete({ where: { id: folderId } });
    return { movedCount: idsInDisplayOrder.length, changed };
  });
}
