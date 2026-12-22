"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { isSettingsSection } from "@/lib/settings/sections";
import { BUILT_IN_SKILLS } from "@/lib/agent/skills/registry";

const STORAGE_KEY = "vocatrya:dashboard-quick-shortcuts:v1";
const CHANGED_EVENT = "vocatrya:dashboard-quick-shortcuts-changed";

export const MIN_QUICK_SHORTCUTS = 1;
export const MAX_QUICK_SHORTCUTS = 8;

export const STATIC_QUICK_SHORTCUT_IDS = [
  "addJob",
  "resumes",
  "patrol",
  "upcoming",
  "voca",
  "jobs",
  "materials",
  "addTask",
  "tasks",
  "questions",
  "addQuestion",
  "analytics",
  "extensions",
  "decks",
  "extensionConnections",
  "extensionSkills",
  "extensionCompanion",
  "extensionNotion",
  "extensionFeishu",
  "extensionEmail",
  "extensionAutoApply",
  "consultingNotes",
  "interview",
  "startInterview",
] as const;

export type StaticQuickShortcutId = (typeof STATIC_QUICK_SHORTCUT_IDS)[number];

export const DEFAULT_QUICK_SHORTCUT_IDS: readonly string[] = [
  "addJob",
  "upcoming",
  "addTask",
];

export function skillQuickShortcutId(skillId: string): string {
  return `skill:${skillId}`;
}

export function skillIdFromQuickShortcut(shortcutId: string): string | null {
  if (!shortcutId.startsWith("skill:")) return null;
  const skillId = shortcutId.slice("skill:".length);
  return BUILT_IN_SKILLS.some((skill) => skill.id === skillId) ? skillId : null;
}

export function isValidQuickShortcutId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if ((STATIC_QUICK_SHORTCUT_IDS as readonly string[]).includes(value)) {
    return true;
  }
  if (value.startsWith("settings:")) return isSettingsSection(value.slice("settings:".length));
  return skillIdFromQuickShortcut(value) !== null;
}

function normalizeShortcutIds(rawIds: readonly unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const candidate of rawIds) {
    if (!isValidQuickShortcutId(candidate) || seen.has(candidate)) continue;
    seen.add(candidate);
    out.push(candidate);
    if (out.length >= MAX_QUICK_SHORTCUTS) break;
  }
  return out;
}

function parseSavedShortcuts(raw: string | null): string[] {
  if (!raw) return [...DEFAULT_QUICK_SHORTCUT_IDS];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !Array.isArray((parsed as { items?: unknown }).items)
    ) {
      return [...DEFAULT_QUICK_SHORTCUT_IDS];
    }
    const normalized = normalizeShortcutIds(
      (parsed as { items: unknown[] }).items,
    );
    return normalized.length >= MIN_QUICK_SHORTCUTS
      ? normalized
      : [...DEFAULT_QUICK_SHORTCUT_IDS];
  } catch {
    return [...DEFAULT_QUICK_SHORTCUT_IDS];
  }
}

// The desktop backend binds an ephemeral loopback port each launch, so the
// renderer origin — and with it localStorage — changes every run. The
// Electron preload bridge keeps the pinned ids in the app-owned device
// config file; localStorage remains the web/dev fallback and a one-time
// migration source for the last reachable origin.
function readRawQuickShortcutSnapshot(): string | null {
  if (typeof window === "undefined") return null;
  const bridge = window.vocatryaQuickShortcutsPreferences;
  if (!bridge) return window.localStorage.getItem(STORAGE_KEY);
  try {
    const saved = bridge.read();
    if (saved !== null) return saved;
    const legacy = window.localStorage.getItem(STORAGE_KEY);
    if (!legacy) return null;
    const migrated = migrateLegacySnapshot(legacy);
    return migrated === null ? null : bridge.write(migrated);
  } catch {
    return window.localStorage.getItem(STORAGE_KEY);
  }
}

function migrateLegacySnapshot(raw: string): string | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !Array.isArray((parsed as { items?: unknown }).items)
    ) {
      return null;
    }
    return JSON.stringify({
      items: normalizeShortcutIds((parsed as { items: unknown[] }).items),
    });
  } catch {
    return null;
  }
}

export function readQuickShortcutIds(): string[] {
  if (typeof window === "undefined") return [...DEFAULT_QUICK_SHORTCUT_IDS];
  try {
    return parseSavedShortcuts(readRawQuickShortcutSnapshot());
  } catch {
    return [...DEFAULT_QUICK_SHORTCUT_IDS];
  }
}

export function writeQuickShortcutIds(nextIds: readonly string[]): string[] {
  const normalized = normalizeShortcutIds(nextIds);
  const safe =
    normalized.length >= MIN_QUICK_SHORTCUTS
      ? normalized
      : [...DEFAULT_QUICK_SHORTCUT_IDS];
  if (typeof window !== "undefined") {
    const raw = JSON.stringify({ items: safe });
    if (window.vocatryaQuickShortcutsPreferences) {
      try {
        window.vocatryaQuickShortcutsPreferences.write(raw);
      } catch {
        // Fall through to the localStorage mirror; the event still updates live UI.
      }
    }
    try {
      window.localStorage.setItem(STORAGE_KEY, raw);
    } catch {
      // Ignore quota / private-mode storage failures; live event still fires.
    }
    window.dispatchEvent(new CustomEvent(CHANGED_EVENT));
  }
  return safe;
}

export function resetQuickShortcutsPreference(): string[] {
  if (typeof window !== "undefined") {
    if (window.vocatryaQuickShortcutsPreferences) {
      try {
        window.vocatryaQuickShortcutsPreferences.write(
          JSON.stringify({ items: DEFAULT_QUICK_SHORTCUT_IDS }),
        );
      } catch {
        // ignore
      }
    }
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
    window.dispatchEvent(new CustomEvent(CHANGED_EVENT));
  }
  return [...DEFAULT_QUICK_SHORTCUT_IDS];
}

export function canRemoveQuickShortcut(
  id: string,
  selectedIds: readonly string[],
  availableIds: ReadonlySet<string>,
): boolean {
  if (selectedIds.length <= MIN_QUICK_SHORTCUTS || !selectedIds.includes(id)) return false;
  return !availableIds.has(id) ||
    selectedIds.some((otherId) => otherId !== id && availableIds.has(otherId));
}

export function useQuickShortcuts() {
  const [selectedIds, setSelectedIds] = useState<string[]>(() => [
    ...DEFAULT_QUICK_SHORTCUT_IDS,
  ]);

  useEffect(() => {
    const sync = () => setSelectedIds(readQuickShortcutIds());
    sync();
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === STORAGE_KEY) sync();
    };
    window.addEventListener(CHANGED_EVENT, sync);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(CHANGED_EVENT, sync);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const addShortcut = useCallback((id: string) => {
    if (!isValidQuickShortcutId(id)) return;
    const current = readQuickShortcutIds();
    if (current.includes(id) || current.length >= MAX_QUICK_SHORTCUTS) return;
    setSelectedIds(writeQuickShortcutIds([...current, id]));
  }, []);

  const removeShortcut = useCallback((id: string, availableIds: ReadonlySet<string>) => {
    const current = readQuickShortcutIds();
    if (!canRemoveQuickShortcut(id, current, availableIds)) return;
    setSelectedIds(writeQuickShortcutIds(current.filter((item) => item !== id)));
  }, []);

  const moveShortcut = useCallback((id: string, direction: "up" | "down") => {
    const current = readQuickShortcutIds();
    const index = current.indexOf(id);
    if (index === -1) return;
    const target = direction === "up" ? index - 1 : index + 1;
    if (target < 0 || target >= current.length) return;
    const next = [...current];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    setSelectedIds(writeQuickShortcutIds(next));
  }, []);

  const resetShortcuts = useCallback(() => {
    setSelectedIds(resetQuickShortcutsPreference());
  }, []);

  const isDefault = useMemo(
    () =>
      selectedIds.length === DEFAULT_QUICK_SHORTCUT_IDS.length &&
      selectedIds.every((id, index) => id === DEFAULT_QUICK_SHORTCUT_IDS[index]),
    [selectedIds],
  );

  return {
    selectedIds,
    isDefault,
    addShortcut,
    removeShortcut,
    moveShortcut,
    resetShortcuts,
  };
}
