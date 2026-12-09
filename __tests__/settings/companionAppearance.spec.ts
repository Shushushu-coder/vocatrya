import { describe, expect, it } from "vitest";
import {
  COMPANION_COLOR_IDS,
  COMPANION_COLOR_PRESETS,
  COMPANION_COLORS,
  COMPANION_SHAPE_IDS,
  COMPANION_SHAPES,
  DEFAULT_COMPANION_APPEARANCE,
  isDefaultCompanionAppearance,
  isSubagentFollowingVoca,
  normalizeCompanionAppearance,
} from "@/lib/appearance/companions";
import {
  mergeSettingsDocument,
  prepareSettingsPatch,
  SETTINGS_INVALID,
} from "@/lib/userSettings/patch";

describe("companion appearance model and persistence patch", () => {
  it("aligns defaults with the Voca and journey palette", () => {
    expect(DEFAULT_COMPANION_APPEARANCE).toEqual({
      insight: { color: "cobalt", shape: "squircle" },
      pilot: { color: "emerald", shape: "gumdrop" },
      reflect: { color: "violet", shape: "blossom" },
      voca: { color: "emerald", shape: "gumdrop" },
    });
    expect(isDefaultCompanionAppearance(DEFAULT_COMPANION_APPEARANCE)).toBe(
      true,
    );
  });

  it("provides 10 curated colors and 8 original shapes with complete specs", () => {
    expect(COMPANION_COLOR_IDS).toHaveLength(10);
    expect(COMPANION_SHAPE_IDS).toHaveLength(8);
    expect(COMPANION_COLOR_PRESETS.length).toBeGreaterThanOrEqual(5);

    for (const colorId of COMPANION_COLOR_IDS) {
      const spec = COMPANION_COLORS[colorId];
      expect(spec.avatarGradient).toHaveLength(2);
      expect(spec.stageTone.card.length).toBeGreaterThan(0);
      expect(spec.stageTone.title.length).toBeGreaterThan(0);
      expect(spec.stageTone.entry.length).toBeGreaterThan(0);
      expect(spec.stageTone.agent.length).toBeGreaterThan(0);
    }

    for (const shapeId of COMPANION_SHAPE_IDS) {
      const spec = COMPANION_SHAPES[shapeId];
      expect(spec.bodyPath.startsWith("M ")).toBe(true);
      expect(spec.eyeH).toBeGreaterThan(0);
    }
  });

  it("persists display.companions via atomic patch without clobbering display.theme, with legacy voca inheriting pilot", () => {
    const existing = {
      display: { theme: "dark" },
    };
    const prepared = prepareSettingsPatch({
      display: {
        companions: {
          insight: { color: "coral", shape: "hexagon" },
          pilot: { color: "amber", shape: "shield" },
          reflect: { color: "teal", shape: "cloud" },
        },
      },
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;

    const merged = mergeSettingsDocument(existing, prepared.patch);
    expect((merged.display as Record<string, unknown>).theme).toBe("dark");
    const normalized = normalizeCompanionAppearance(
      (merged.display as Record<string, unknown>).companions,
    );
    expect(normalized).toEqual({
      insight: { color: "coral", shape: "hexagon" },
      pilot: { color: "amber", shape: "shield" },
      reflect: { color: "teal", shape: "cloud" },
      voca: { color: "amber", shape: "shield" },
    });
    expect(isDefaultCompanionAppearance(normalized)).toBe(false);
  });

  it("clears display.companions cleanly when reset to undefined or null", () => {
    const existing = {
      display: {
        theme: "light",
        companions: {
          insight: { color: "rose", shape: "arch" },
        },
      },
    };
    for (const resetValue of [undefined, null] as const) {
      const prepared = prepareSettingsPatch({
        display: { companions: resetValue },
      });
      expect(prepared.ok).toBe(true);
      if (!prepared.ok) return;

      const merged = mergeSettingsDocument(existing, prepared.patch);
      const display = merged.display as Record<string, unknown>;
      expect(display.theme).toBe("light");
      expect("companions" in display).toBe(false);
      expect(normalizeCompanionAppearance(display.companions)).toEqual(
        DEFAULT_COMPANION_APPEARANCE,
      );
    }
  });

  it("detects when subagent colors follow Voca primary color", () => {
    expect(isSubagentFollowingVoca(DEFAULT_COMPANION_APPEARANCE)).toBe(false);
    expect(
      isSubagentFollowingVoca({
        voca: { color: "lime", shape: "squircle" },
        insight: { color: "lime", shape: "squircle" },
        pilot: { color: "lime", shape: "gumdrop" },
        reflect: { color: "lime", shape: "blossom" },
      }),
    ).toBe(true);
  });

  it("rejects invalid companion roles, colors, and shapes", () => {
    const badRole = prepareSettingsPatch({
      display: { companions: { unknown: { color: "cobalt" } } },
    });
    expect(badRole.ok).toBe(false);
    if (!badRole.ok) expect(badRole.code).toBe(SETTINGS_INVALID);

    const badColor = prepareSettingsPatch({
      display: { companions: { insight: { color: "#ff00ff" } } },
    });
    expect(badColor.ok).toBe(false);

    const badShape = prepareSettingsPatch({
      display: { companions: { pilot: { shape: "banana" } } },
    });
    expect(badShape.ok).toBe(false);
  });
});
