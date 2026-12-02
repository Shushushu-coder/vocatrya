"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { BUILT_IN_SKILLS, type BuiltInSkillEntry } from "./registry";

const STORAGE_KEY = "vocatrya:agent-toolbar-skills:v1";
const CHANGED_EVENT = "vocatrya:toolbar-skills-changed";

function defaultEnabledSet(): Set<string> {
  return new Set(
    BUILT_IN_SKILLS.filter((s) => s.defaultToolbarEnabled).map((s) => s.id),
  );
}

const KNOWN_IDS = new Set(BUILT_IN_SKILLS.map((s) => s.id));

function parseEnabledSet(raw: string | null): Set<string> {
  if (!raw) return defaultEnabledSet();
  const parsed: unknown = JSON.parse(raw);
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !Array.isArray((parsed as { enabled?: unknown }).enabled)
  ) {
    return defaultEnabledSet();
  }
  const enabled = (parsed as { enabled: unknown[] }).enabled.filter(
    (id): id is string => typeof id === "string" && KNOWN_IDS.has(id),
  );
  return new Set(enabled);
}

function readRawToolbarSkills(): string | null {
  if (typeof window === "undefined") return null;
  const bridge = window.vocatryaToolbarSkillsPreferences;
  if (!bridge) return window.localStorage.getItem(STORAGE_KEY);
  try {
    const saved = bridge.read();
    if (saved !== null) return saved;
    // Migrate a currently reachable legacy origin once; future ephemeral ports
    // read from the main-process device config file.
    const legacy = window.localStorage.getItem(STORAGE_KEY);
    if (!legacy) return null;
    const sanitized = JSON.stringify({ enabled: Array.from(parseEnabledSet(legacy)) });
    return bridge.write(sanitized);
  } catch {
    return window.localStorage.getItem(STORAGE_KEY);
  }
}

/**
 * Reads which built-in skills are enabled in the agent composer toolbar.
 * Absent storage falls back to each skill's `defaultToolbarEnabled`.
 */
export function readEnabledToolbarSkills(): Set<string> {
  if (typeof window === "undefined") return defaultEnabledSet();
  try {
    return parseEnabledSet(readRawToolbarSkills());
  } catch {
    return defaultEnabledSet();
  }
}

export function isToolbarSkillEnabled(skillId: string): boolean {
  return readEnabledToolbarSkills().has(skillId);
}

export function setToolbarSkillEnabled(
  skillId: string,
  enabled: boolean,
): Set<string> {
  const next = readEnabledToolbarSkills();
  if (enabled) {
    if (KNOWN_IDS.has(skillId)) next.add(skillId);
  } else {
    next.delete(skillId);
  }
  if (typeof window !== "undefined") {
    const raw = JSON.stringify({ enabled: Array.from(next) });
    if (window.vocatryaToolbarSkillsPreferences) {
      try {
        window.vocatryaToolbarSkillsPreferences.write(raw);
      } catch {
        // Fall through to localStorage mirror; event still updates live UI.
      }
    }
    try {
      window.localStorage.setItem(STORAGE_KEY, raw);
    } catch {
      // Ignore quota / private-mode storage errors; event still updates live UI.
    }
    window.dispatchEvent(new CustomEvent(CHANGED_EVENT));
  }
  return next;
}

export function resetToolbarSkillsPreference(): void {
  if (typeof window === "undefined") return;
  if (window.vocatryaToolbarSkillsPreferences) {
    try {
      window.vocatryaToolbarSkillsPreferences.write(
        JSON.stringify({ enabled: Array.from(defaultEnabledSet()) }),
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

export function useToolbarSkills(): {
  enabledIds: ReadonlySet<string>;
  enabledSkills: BuiltInSkillEntry[];
  isEnabled: (skillId: string) => boolean;
  setEnabled: (skillId: string, enabled: boolean) => void;
} {
  // Start with defaults during SSR/initial render to avoid hydration mismatch,
  // then sync with localStorage on mount and on cross-component/cross-tab edits.
  const [enabledIds, setEnabledIds] = useState<Set<string>>(defaultEnabledSet);

  useEffect(() => {
    const sync = () => setEnabledIds(readEnabledToolbarSkills());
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

  const isEnabled = useCallback(
    (skillId: string) => enabledIds.has(skillId),
    [enabledIds],
  );

  const setEnabled = useCallback((skillId: string, enabled: boolean) => {
    const next = setToolbarSkillEnabled(skillId, enabled);
    setEnabledIds(new Set(next));
  }, []);

  const enabledSkills = useMemo(
    () => BUILT_IN_SKILLS.filter((skill) => enabledIds.has(skill.id)),
    [enabledIds],
  );

  return { enabledIds, enabledSkills, isEnabled, setEnabled };
}
