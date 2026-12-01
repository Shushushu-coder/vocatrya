"use client";

/**
 * Shared dirty-draft registry for the career-profile workspace. Every
 * autosave field reports whether it currently holds input that has not
 * landed on the server (still typing, validation-blocked, save failed or
 * in flight). The workspace uses the aggregate to arm a beforeunload
 * guard — without it, a refresh silently discarded blocked/failed drafts.
 *
 * Module-level singleton: fields mount/unmount freely across tabs, and the
 * registry never outlives the page itself.
 */

const dirtyKeys = new Set<string>();
const listeners = new Set<() => void>();

function emit() {
  for (const fn of listeners) fn();
}

export function reportFieldDirty(key: string, dirty: boolean) {
  const had = dirtyKeys.has(key);
  if (dirty && !had) {
    dirtyKeys.add(key);
    emit();
  } else if (!dirty && had) {
    dirtyKeys.delete(key);
    emit();
  }
}

export function clearFieldDirty(key: string) {
  reportFieldDirty(key, false);
}

export function hasDirtyFields(): boolean {
  return dirtyKeys.size > 0;
}

export function subscribeDirtyFields(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
