/**
 * AWR-S1.5: same-window signal that agent question writes changed persisted
 * question rows. This is the streaming-write coverage half of the page
 * linkage contract; the cross-context notification backbone (durable proposal
 * executions, writes driven from other surfaces) is S2's entity-change
 * mechanism and is deliberately not reinvented here. The consumer contract is
 * shaped so the S2 producer can feed the same event detail when it lands.
 */

export const QUESTIONS_CHANGED_EVENT = "vocatrya:questions-changed";

export type QuestionsChangedDetail = {
  /** Ids of existing questions whose stored content actually changed. */
  updatedQuestionIds: string[];
  /** Ids of newly created questions. Creates never patch the visible list
   * in place (they would shift scroll); they only justify stats refreshes. */
  createdQuestionIds: string[];
};

export function dispatchQuestionsChanged(detail: QuestionsChangedDetail): void {
  if (typeof window === "undefined") return;
  if (detail.updatedQuestionIds.length === 0 && detail.createdQuestionIds.length === 0) return;
  window.dispatchEvent(new CustomEvent<QuestionsChangedDetail>(QUESTIONS_CHANGED_EVENT, { detail }));
}

export function readQuestionsChangedOutcome(output: unknown): QuestionsChangedDetail | null {
  if (!output || typeof output !== "object" || Array.isArray(output)) return null;
  const result = output as Record<string, unknown>;
  const updatedQuestionIds: string[] = [];
  const createdQuestionIds: string[] = [];
  if (result.action === "update") {
    // noChanges and every failure variant mean zero persisted change; only a
    // saved write with real changed fields justifies a refresh.
    if (
      result.saved === true &&
      result.noChanges !== true &&
      Array.isArray(result.changedFields) &&
      result.changedFields.length > 0 &&
      typeof result.questionId === "string"
    ) {
      updatedQuestionIds.push(result.questionId);
    }
  } else if (result.action === "create" && Array.isArray(result.items)) {
    for (const item of result.items) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const row = item as Record<string, unknown>;
      if (row.status === "created" && typeof row.questionId === "string") {
        createdQuestionIds.push(row.questionId);
      }
    }
  }
  if (updatedQuestionIds.length === 0 && createdQuestionIds.length === 0) return null;
  return { updatedQuestionIds, createdQuestionIds };
}

export function subscribeQuestionsChanged(
  handler: (detail: QuestionsChangedDetail) => void,
): () => void {
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<QuestionsChangedDetail>).detail;
    if (!detail || typeof detail !== "object") return;
    handler({
      updatedQuestionIds: Array.isArray(detail.updatedQuestionIds) ? detail.updatedQuestionIds : [],
      createdQuestionIds: Array.isArray(detail.createdQuestionIds) ? detail.createdQuestionIds : [],
    });
  };
  window.addEventListener(QUESTIONS_CHANGED_EVENT, listener);
  return () => window.removeEventListener(QUESTIONS_CHANGED_EVENT, listener);
}
