/**
 * DECK-STUDIO-S3: same-window signal that an approved agent deck write
 * changed persisted deck rows. Mirrors the AWR-S1.5 questions-changed
 * contract: streaming writes publish from the tool-part stream, durable
 * proposal executions republish from the proposal card rendering their
 * terminal outcome. Anything outside this window stays covered by
 * focus-regain revalidation; the cross-context notification backbone is not
 * reinvented here.
 *
 * The deck editor consumes this to refresh its canvas — critically WITHOUT
 * silently overwriting unsaved inline edits: a dirty editor surfaces a
 * refresh prompt instead, and only a clean editor auto-applies the fresh
 * snapshot.
 */

export const DECKS_CHANGED_EVENT = "vocatrya:decks-changed";

export type DecksChangedDetail = {
  /** Ids of decks whose stored content actually changed (create or update). */
  updatedDeckIds: string[];
};

export function dispatchDecksChanged(detail: DecksChangedDetail): void {
  if (typeof window === "undefined") return;
  if (detail.updatedDeckIds.length === 0) return;
  window.dispatchEvent(new CustomEvent<DecksChangedDetail>(DECKS_CHANGED_EVENT, { detail }));
}

export function readDecksChangedOutcome(output: unknown): DecksChangedDetail | null {
  if (!output || typeof output !== "object" || Array.isArray(output)) return null;
  const result = output as Record<string, unknown>;
  // noChanges and every failure variant mean zero persisted change; only a
  // saved write justifies a canvas refresh.
  if (result.saved !== true || result.noChanges === true) return null;
  if (typeof result.deckId !== "string" || !result.deckId.trim()) return null;
  if (result.action !== "create" && result.action !== "update") return null;
  if (result.status !== "ok") return null;
  return { updatedDeckIds: [result.deckId] };
}

export function subscribeDecksChanged(
  handler: (detail: DecksChangedDetail) => void,
): () => void {
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<DecksChangedDetail>).detail;
    if (!detail || typeof detail !== "object") return;
    handler({
      updatedDeckIds: Array.isArray(detail.updatedDeckIds) ? detail.updatedDeckIds : [],
    });
  };
  window.addEventListener(DECKS_CHANGED_EVENT, listener);
  return () => window.removeEventListener(DECKS_CHANGED_EVENT, listener);
}
