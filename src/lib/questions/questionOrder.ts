// IQB-S1 shared question ordering rules. Unlike jobs there are no pinned
// sections: each writable ordering scope is exactly one folderId, with NULL
// representing the virtual unfiled scope.
//
// Display order inside a scope = unpositioned rows (folderSortOrder null)
// first in natural order (createdAt desc, id desc), then positioned rows by
// folderSortOrder asc. New questions stay unpositioned so every creation path
// preserves the pre-feature newest-first behavior without writing ordering
// data; the first explicit ordering/materialization write densifies the scope.

export type QuestionOrderRow = {
  id: string;
  createdAt: Date;
  folderId: string | null;
  folderSortOrder: number | null;
};

export type QuestionOrderUpdate = {
  id: string;
  folderSortOrder: number;
};

export class QuestionOrderError extends Error {
  constructor(
    public code: "QUESTION_NOT_FOUND" | "CROSS_SCOPE_REORDER",
    message: string,
  ) {
    super(message);
    this.name = "QuestionOrderError";
  }
}

export const compareQuestionCreatedDesc = <T extends { id: string; createdAt: Date }>(
  a: T,
  b: T,
): number => {
  const diff = b.createdAt.getTime() - a.createdAt.getTime();
  if (diff !== 0) return diff;
  return a.id < b.id ? 1 : -1;
};

export function orderQuestionRowsForDisplay<T extends QuestionOrderRow>(
  rows: readonly T[],
): T[] {
  const unpositioned = rows
    .filter((row) => row.folderSortOrder == null)
    .sort(compareQuestionCreatedDesc);
  const positioned = rows
    .filter((row) => row.folderSortOrder != null)
    .sort(
      (a, b) =>
        a.folderSortOrder! - b.folderSortOrder! || compareQuestionCreatedDesc(a, b),
    );
  return [...unpositioned, ...positioned];
}

// Applies one same-scope insert-after reorder against the complete ordering
// universe for that scope. afterQuestionId=null means the scope front. Every
// row is materialized densely so later creates are the only NULL-order rows.
export function applyQuestionReorder(
  rows: readonly QuestionOrderRow[],
  questionId: string,
  afterQuestionId: string | null,
): { orderedIds: string[]; updates: QuestionOrderUpdate[] } {
  const scopeRows = orderQuestionRowsForDisplay(rows);
  const byId = new Map(scopeRows.map((row) => [row.id, row]));
  const question = byId.get(questionId);
  if (!question) {
    throw new QuestionOrderError("QUESTION_NOT_FOUND", "Question not found in ordering scope");
  }
  if (afterQuestionId === questionId) {
    return { orderedIds: scopeRows.map((row) => row.id), updates: [] };
  }
  if (afterQuestionId != null) {
    const after = byId.get(afterQuestionId);
    if (!after) {
      throw new QuestionOrderError("QUESTION_NOT_FOUND", "Target question not found in ordering scope");
    }
    if (after.folderId !== question.folderId) {
      throw new QuestionOrderError("CROSS_SCOPE_REORDER", "Cannot reorder across folder scopes");
    }
  }

  const remaining = scopeRows.map((row) => row.id).filter((id) => id !== questionId);
  const insertAt = afterQuestionId == null ? 0 : remaining.indexOf(afterQuestionId) + 1;
  if (afterQuestionId != null && insertAt === 0) {
    throw new QuestionOrderError("QUESTION_NOT_FOUND", "Target question not found in ordering scope");
  }
  remaining.splice(insertAt, 0, questionId);

  const updates: QuestionOrderUpdate[] = [];
  remaining.forEach((id, index) => {
    const row = byId.get(id)!;
    if (row.folderSortOrder !== index) updates.push({ id, folderSortOrder: index });
  });
  return { orderedIds: remaining, updates };
}


// Maps a dnd-kit drop onto the server's insert-after contract. Returns
// undefined for cross-page or unknown targets so the caller can leave state
// untouched; null means the front of the current ordering scope.
export function resolveAfterQuestionId(
  questionIds: readonly string[],
  activeId: string,
  overId: string,
): string | null | undefined {
  if (activeId === overId) return undefined;
  const activeIndex = questionIds.indexOf(activeId);
  const overIndex = questionIds.indexOf(overId);
  if (activeIndex < 0 || overIndex < 0) return undefined;
  const remaining = questionIds.filter((id) => id !== activeId);
  const overRemainingIndex = remaining.indexOf(overId);
  return activeIndex < overIndex
    ? remaining[overRemainingIndex]
    : overRemainingIndex > 0
      ? remaining[overRemainingIndex - 1]
      : null;
}

// Infinite loading still has API page boundaries. A drag is valid only inside
// the active row's loaded page; when dropping at that page front, the
// insert-after anchor is the last row of the preceding page rather than the
// global scope front. This mirrors resolvePageAfterJobId without job pinning.
export function resolvePageAfterQuestionId(
  rows: readonly { id: string }[],
  activeId: string,
  overId: string,
  pageSize: number,
): string | null | undefined {
  const activeIndex = rows.findIndex((row) => row.id === activeId);
  const overIndex = rows.findIndex((row) => row.id === overId);
  if (activeIndex < 0 || overIndex < 0 || pageSize < 1) return undefined;
  const page = Math.floor(activeIndex / pageSize);
  if (Math.floor(overIndex / pageSize) !== page) return undefined;
  const start = page * pageSize;
  const ids = rows.slice(start, start + pageSize).map((row) => row.id);
  const after = resolveAfterQuestionId(ids, activeId, overId);
  if (after !== null) return after;
  return rows.slice(0, start).at(-1)?.id ?? null;
}

// Optimistic client mirror of one same-scope insert-after write.
export function insertQuestionAfter<T extends { id: string }>(
  list: readonly T[],
  questionId: string,
  afterQuestionId: string | null,
): T[] {
  const question = list.find((item) => item.id === questionId);
  if (!question) return [...list];
  const remaining = list.filter((item) => item.id !== questionId);
  const insertAt = afterQuestionId == null
    ? 0
    : remaining.findIndex((item) => item.id === afterQuestionId) + 1;
  const next = [...remaining];
  next.splice(Math.max(0, insertAt), 0, question);
  return next;
}
