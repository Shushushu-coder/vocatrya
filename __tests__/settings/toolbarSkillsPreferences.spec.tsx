import { afterEach, describe, expect, it } from "vitest";
import {
  isToolbarSkillEnabled,
  readEnabledToolbarSkills,
  resetToolbarSkillsPreference,
  setToolbarSkillEnabled,
} from "@/lib/agent/skills/preferences";
import { RESUME_EVIDENCE_SKILL_ID } from "@/lib/agent/skills/resumeEvidence/contract";
import { BUILT_IN_SKILLS } from "@/lib/agent/skills/registry";

const STORAGE_KEY = "vocatrya:agent-toolbar-skills:v1";

function installDesktopBridge(initial: string | null = null) {
  let stored = initial;
  const writes: string[] = [];
  window.vocatryaToolbarSkillsPreferences = {
    read: () => stored,
    write: (raw: string) => {
      stored = raw;
      writes.push(raw);
      return raw;
    },
  };
  return {
    get stored() {
      return stored;
    },
    writes,
  };
}

afterEach(() => {
  delete window.vocatryaToolbarSkillsPreferences;
  window.localStorage.removeItem(STORAGE_KEY);
});

describe("toolbar skills desktop persistence", () => {
  it("persists toggles to the desktop bridge and survives an empty localStorage on a new port", () => {
    const bridge = installDesktopBridge(null);
    const defaultEnabledIds = BUILT_IN_SKILLS.filter((s) => s.defaultToolbarEnabled).map((s) => s.id);
    const withoutResumeEvidence = defaultEnabledIds.filter((id) => id !== RESUME_EVIDENCE_SKILL_ID);

    setToolbarSkillEnabled(RESUME_EVIDENCE_SKILL_ID, false);
    expect(bridge.stored).toBe(JSON.stringify({ enabled: withoutResumeEvidence }));
    expect(isToolbarSkillEnabled(RESUME_EVIDENCE_SKILL_ID)).toBe(false);

    // Simulate a restart on a fresh ephemeral loopback port (empty localStorage).
    window.localStorage.removeItem(STORAGE_KEY);
    expect(isToolbarSkillEnabled(RESUME_EVIDENCE_SKILL_ID)).toBe(false);
    expect(Array.from(readEnabledToolbarSkills())).toEqual(withoutResumeEvidence);

    resetToolbarSkillsPreference();
    expect(isToolbarSkillEnabled(RESUME_EVIDENCE_SKILL_ID)).toBe(true);
    expect(bridge.stored).toBe(JSON.stringify({ enabled: defaultEnabledIds }));
  });

  it("migrates legacy localStorage preferences once into the desktop bridge", () => {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ enabled: [] }));
    const bridge = installDesktopBridge(null);

    expect(isToolbarSkillEnabled(RESUME_EVIDENCE_SKILL_ID)).toBe(false);
    expect(bridge.writes).toEqual([JSON.stringify({ enabled: [] })]);
  });
});
