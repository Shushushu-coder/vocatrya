import type { AgentRole } from "@/lib/agent/agentRoles";

export const COMPANION_COLOR_IDS = [
  "cobalt",
  "emerald",
  "violet",
  "amber",
  "coral",
  "rose",
  "teal",
  "indigo",
  "lime",
  "slate",
] as const;

export type CompanionColorId = (typeof COMPANION_COLOR_IDS)[number];

export const COMPANION_SHAPE_IDS = [
  "squircle",
  "gumdrop",
  "blossom",
  "arch",
  "hexagon",
  "cloud",
  "shield",
  "clover",
] as const;

export type CompanionShapeId = (typeof COMPANION_SHAPE_IDS)[number];

export interface CompanionRoleStyle {
  color: CompanionColorId;
  shape: CompanionShapeId;
}

export type CompanionAppearanceRole = AgentRole | "voca";

export type CompanionAppearanceSettings = Record<
  CompanionAppearanceRole,
  CompanionRoleStyle
>;

export type CompanionAppearancePatch = Partial<
  Record<CompanionAppearanceRole, Partial<CompanionRoleStyle>>
>;

export type JourneyStageKey = "prepare" | "act" | "review";

export const JOURNEY_STAGE_TO_ROLE: Record<JourneyStageKey, AgentRole> = {
  prepare: "insight",
  act: "pilot",
  review: "reflect",
};

export interface JourneyStageTone {
  card: string;
  title: string;
  desc: string;
  icon: string;
  entry: string;
  entryIcon: string;
  chevron: string;
  agent: string;
}

export interface CompanionColorSpec {
  id: CompanionColorId;
  /** Dual-hue ceramic gradient stops [topLeft, bottomRight]. */
  avatarGradient: readonly [string, string];
  /** Representative swatch fill for color pickers. */
  swatch: string;
  /** Coordinated light + dark Tailwind classes for Homepage Journey cards. */
  stageTone: JourneyStageTone;
}

export interface CompanionShapeSpec {
  id: CompanionShapeId;
  /** Organic-geometric silhouette path on a 24x24 viewBox. */
  bodyPath: string;
  /** Optical vertical placement for the glossy eyes. */
  eyeY: number;
  /** Eye capsule height. */
  eyeH: number;
  /** Horizontal center-to-center distance between eyes. */
  eyeSpan: number;
}

export interface CompanionColorPreset {
  id: string;
  colors: Record<AgentRole, CompanionColorId>;
}

/**
 * Default appearance aligns the three AI companions with the homepage's
 * three-stage journey palette (Blue / Green / Purple):
 * - prepare / insight (职业顾问): cobalt + squircle
 * - act     / pilot   (执行助手): emerald + gumdrop
 * - review  / reflect (复盘教练): violet + blossom
 */
export const DEFAULT_COMPANION_APPEARANCE: CompanionAppearanceSettings = {
  // Voca inherits the original Pilot look: it is the continuity surface for
  // the retired execution assistant rather than a fourth visual species.
  voca: { color: "emerald", shape: "gumdrop" },
  insight: { color: "cobalt", shape: "squircle" },
  pilot: { color: "emerald", shape: "gumdrop" },
  reflect: { color: "violet", shape: "blossom" },
};

export const COMPANION_COLORS: Record<CompanionColorId, CompanionColorSpec> = {
  cobalt: {
    id: "cobalt",
    avatarGradient: ["#6CC8FF", "#2578FA"],
    swatch: "#3B82F6",
    stageTone: {
      card: "border-blue-200/70 bg-blue-50 dark:border-blue-900/60 dark:bg-blue-950/30",
      title: "text-blue-900 dark:text-blue-100",
      desc: "text-blue-800/75 dark:text-blue-200/75",
      icon: "text-blue-700 dark:text-blue-300",
      entry:
        "bg-blue-100/80 text-blue-950 hover:bg-blue-100 dark:bg-blue-900/40 dark:text-blue-50 dark:hover:bg-blue-900/70",
      entryIcon: "text-blue-600 dark:text-blue-300",
      chevron: "text-blue-400 dark:text-blue-500",
      agent:
        "text-blue-800/80 hover:bg-blue-100 hover:text-blue-900 dark:text-blue-200/75 dark:hover:bg-blue-900/70 dark:hover:text-blue-100",
    },
  },
  emerald: {
    id: "emerald",
    avatarGradient: ["#5EE8B7", "#15B37E"],
    swatch: "#10B981",
    stageTone: {
      card: "border-green-200/70 bg-green-50 dark:border-green-900/60 dark:bg-green-950/30",
      title: "text-green-900 dark:text-green-100",
      desc: "text-green-800/75 dark:text-green-200/75",
      icon: "text-green-700 dark:text-green-300",
      entry:
        "bg-green-100/80 text-green-950 hover:bg-green-100 dark:bg-green-900/40 dark:text-green-50 dark:hover:bg-green-900/70",
      entryIcon: "text-green-600 dark:text-green-300",
      chevron: "text-green-500 dark:text-green-500",
      agent:
        "text-green-800/80 hover:bg-green-100 hover:text-green-900 dark:text-green-200/75 dark:hover:bg-green-900/70 dark:hover:text-green-100",
    },
  },
  violet: {
    id: "violet",
    avatarGradient: ["#C09CFF", "#7C5CFC"],
    swatch: "#8B5CF6",
    stageTone: {
      card: "border-purple-200/70 bg-purple-50 dark:border-purple-900/60 dark:bg-purple-950/30",
      title: "text-purple-900 dark:text-purple-100",
      desc: "text-purple-800/75 dark:text-purple-200/75",
      icon: "text-purple-700 dark:text-purple-300",
      entry:
        "bg-purple-100/80 text-purple-950 hover:bg-purple-100 dark:bg-purple-900/40 dark:text-purple-50 dark:hover:bg-purple-900/70",
      entryIcon: "text-purple-600 dark:text-purple-300",
      chevron: "text-purple-400 dark:text-purple-500",
      agent:
        "text-purple-800/80 hover:bg-purple-100 hover:text-purple-900 dark:text-purple-200/75 dark:hover:bg-purple-900/70 dark:hover:text-purple-100",
    },
  },
  amber: {
    id: "amber",
    avatarGradient: ["#FFD86B", "#F39200"],
    swatch: "#F59E0B",
    stageTone: {
      card: "border-amber-200/70 bg-amber-50 dark:border-amber-900/60 dark:bg-amber-950/30",
      title: "text-amber-950 dark:text-amber-100",
      desc: "text-amber-900/75 dark:text-amber-200/75",
      icon: "text-amber-700 dark:text-amber-300",
      entry:
        "bg-amber-100/80 text-amber-950 hover:bg-amber-100 dark:bg-amber-900/40 dark:text-amber-50 dark:hover:bg-amber-900/70",
      entryIcon: "text-amber-600 dark:text-amber-300",
      chevron: "text-amber-500 dark:text-amber-500",
      agent:
        "text-amber-900/80 hover:bg-amber-100 hover:text-amber-950 dark:text-amber-200/75 dark:hover:bg-amber-900/70 dark:hover:text-amber-100",
    },
  },
  coral: {
    id: "coral",
    avatarGradient: ["#FF9E80", "#F05044"],
    swatch: "#F97316",
    stageTone: {
      card: "border-orange-200/70 bg-orange-50 dark:border-orange-900/60 dark:bg-orange-950/30",
      title: "text-orange-950 dark:text-orange-100",
      desc: "text-orange-900/75 dark:text-orange-200/75",
      icon: "text-orange-700 dark:text-orange-300",
      entry:
        "bg-orange-100/80 text-orange-950 hover:bg-orange-100 dark:bg-orange-900/40 dark:text-orange-50 dark:hover:bg-orange-900/70",
      entryIcon: "text-orange-600 dark:text-orange-300",
      chevron: "text-orange-400 dark:text-orange-500",
      agent:
        "text-orange-900/80 hover:bg-orange-100 hover:text-orange-950 dark:text-orange-200/75 dark:hover:bg-orange-900/70 dark:hover:text-orange-100",
    },
  },
  rose: {
    id: "rose",
    avatarGradient: ["#FF94CB", "#E33E83"],
    swatch: "#EC4899",
    stageTone: {
      card: "border-rose-200/70 bg-rose-50 dark:border-rose-900/60 dark:bg-rose-950/30",
      title: "text-rose-950 dark:text-rose-100",
      desc: "text-rose-900/75 dark:text-rose-200/75",
      icon: "text-rose-700 dark:text-rose-300",
      entry:
        "bg-rose-100/80 text-rose-950 hover:bg-rose-100 dark:bg-rose-900/40 dark:text-rose-50 dark:hover:bg-rose-900/70",
      entryIcon: "text-rose-600 dark:text-rose-300",
      chevron: "text-rose-400 dark:text-rose-500",
      agent:
        "text-rose-900/80 hover:bg-rose-100 hover:text-rose-950 dark:text-rose-200/75 dark:hover:bg-rose-900/70 dark:hover:text-rose-100",
    },
  },
  teal: {
    id: "teal",
    avatarGradient: ["#56E6E2", "#0C948A"],
    swatch: "#14B8A6",
    stageTone: {
      card: "border-teal-200/70 bg-teal-50 dark:border-teal-900/60 dark:bg-teal-950/30",
      title: "text-teal-950 dark:text-teal-100",
      desc: "text-teal-900/75 dark:text-teal-200/75",
      icon: "text-teal-700 dark:text-teal-300",
      entry:
        "bg-teal-100/80 text-teal-950 hover:bg-teal-100 dark:bg-teal-900/40 dark:text-teal-50 dark:hover:bg-teal-900/70",
      entryIcon: "text-teal-600 dark:text-teal-300",
      chevron: "text-teal-500 dark:text-teal-500",
      agent:
        "text-teal-900/80 hover:bg-teal-100 hover:text-teal-950 dark:text-teal-200/75 dark:hover:bg-teal-900/70 dark:hover:text-teal-100",
    },
  },
  indigo: {
    id: "indigo",
    avatarGradient: ["#96AEFF", "#4B46E5"],
    swatch: "#6366F1",
    stageTone: {
      card: "border-indigo-200/70 bg-indigo-50 dark:border-indigo-900/60 dark:bg-indigo-950/30",
      title: "text-indigo-950 dark:text-indigo-100",
      desc: "text-indigo-900/75 dark:text-indigo-200/75",
      icon: "text-indigo-700 dark:text-indigo-300",
      entry:
        "bg-indigo-100/80 text-indigo-950 hover:bg-indigo-100 dark:bg-indigo-900/40 dark:text-indigo-50 dark:hover:bg-indigo-900/70",
      entryIcon: "text-indigo-600 dark:text-indigo-300",
      chevron: "text-indigo-400 dark:text-indigo-500",
      agent:
        "text-indigo-900/80 hover:bg-indigo-100 hover:text-indigo-950 dark:text-indigo-200/75 dark:hover:bg-indigo-900/70 dark:hover:text-indigo-100",
    },
  },
  lime: {
    id: "lime",
    avatarGradient: ["#B4EE55", "#4FA616"],
    swatch: "#84CC16",
    stageTone: {
      card: "border-lime-200/70 bg-lime-50 dark:border-lime-900/60 dark:bg-lime-950/30",
      title: "text-lime-950 dark:text-lime-100",
      desc: "text-lime-900/75 dark:text-lime-200/75",
      icon: "text-lime-700 dark:text-lime-300",
      entry:
        "bg-lime-100/80 text-lime-950 hover:bg-lime-100 dark:bg-lime-900/40 dark:text-lime-50 dark:hover:bg-lime-900/70",
      entryIcon: "text-lime-600 dark:text-lime-300",
      chevron: "text-lime-500 dark:text-lime-500",
      agent:
        "text-lime-900/80 hover:bg-lime-100 hover:text-lime-950 dark:text-lime-200/75 dark:hover:bg-lime-900/70 dark:hover:text-lime-100",
    },
  },
  slate: {
    id: "slate",
    avatarGradient: ["#B0BECB", "#5A6B7E"],
    swatch: "#64748B",
    stageTone: {
      card: "border-slate-200/80 bg-slate-50 dark:border-slate-800 dark:bg-slate-900/50",
      title: "text-slate-900 dark:text-slate-100",
      desc: "text-slate-700/80 dark:text-slate-300/80",
      icon: "text-slate-700 dark:text-slate-300",
      entry:
        "bg-slate-200/65 text-slate-950 hover:bg-slate-200/90 dark:bg-slate-800/70 dark:text-slate-50 dark:hover:bg-slate-800",
      entryIcon: "text-slate-600 dark:text-slate-300",
      chevron: "text-slate-400 dark:text-slate-500",
      agent:
        "text-slate-700/85 hover:bg-slate-200/70 hover:text-slate-950 dark:text-slate-300/80 dark:hover:bg-slate-800 dark:hover:text-slate-100",
    },
  },
};

export const COMPANION_SHAPES: Record<CompanionShapeId, CompanionShapeSpec> = {
  squircle: {
    id: "squircle",
    bodyPath:
      "M 12 2.2 C 19.6 2.2 21.8 4.4 21.8 12 C 21.8 19.6 19.6 21.8 12 21.8 C 4.4 21.8 2.2 19.6 2.2 12 C 2.2 4.4 4.4 2.2 12 2.2 Z",
    eyeY: 9.2,
    eyeH: 4.8,
    eyeSpan: 6.1,
  },
  gumdrop: {
    id: "gumdrop",
    bodyPath:
      "M 12 2.0 C 15.4 2.0 21.8 12.2 21.8 17.2 C 21.8 20.6 18.8 21.8 12 21.8 C 5.2 21.8 2.2 20.6 2.2 17.2 C 2.2 12.2 8.6 2.0 12 2.0 Z",
    eyeY: 11.4,
    eyeH: 4.6,
    eyeSpan: 5.7,
  },
  blossom: {
    id: "blossom",
    bodyPath:
      "M 12 1.75 C 14.62 1.75 15.5 4.9 16.7 5.78 C 17.91 6.65 21.18 6.52 21.99 9.01 C 22.79 11.49 20.07 13.31 19.61 14.72 C 19.15 16.14 20.29 19.21 18.17 20.74 C 16.05 22.28 13.49 20.25 12 20.25 C 10.51 20.25 7.95 22.28 5.83 20.74 C 3.71 19.21 4.85 16.14 4.39 14.72 C 3.93 13.31 1.21 11.49 2.01 9.01 C 2.82 6.52 6.09 6.65 7.3 5.78 C 8.5 4.9 9.38 1.75 12 1.75 Z",
    eyeY: 9.7,
    eyeH: 4.7,
    eyeSpan: 5.9,
  },
  arch: {
    id: "arch",
    bodyPath:
      "M 12 2.1 C 17.6 2.1 21.4 5.9 21.4 11.5 L 21.4 17.4 C 21.4 20.2 19.5 21.7 16.4 21.7 L 7.6 21.7 C 4.5 21.7 2.6 20.2 2.6 17.4 L 2.6 11.5 C 2.6 5.9 6.4 2.1 12 2.1 Z",
    eyeY: 9.6,
    eyeH: 4.8,
    eyeSpan: 6.0,
  },
  hexagon: {
    id: "hexagon",
    bodyPath:
      "M 12 1.9 C 13.4 1.9 19.8 5.4 20.6 6.8 C 21.4 8.2 21.4 15.8 20.6 17.2 C 19.8 18.6 13.4 22.1 12 22.1 C 10.6 22.1 4.2 18.6 3.4 17.2 C 2.6 15.8 2.6 8.2 3.4 6.8 C 4.2 5.4 10.6 1.9 12 1.9 Z",
    eyeY: 9.4,
    eyeH: 4.8,
    eyeSpan: 6.0,
  },
  cloud: {
    id: "cloud",
    bodyPath:
      "M 8.2 19.8 C 4.3 19.8 1.8 17.4 1.8 14.2 C 1.8 11.6 3.5 9.5 6.0 8.9 C 6.8 5.2 9.8 3.0 13.2 3.2 C 16.5 3.4 19.0 5.7 19.5 8.8 C 21.2 9.6 22.2 11.4 22.2 13.7 C 22.2 17.2 19.6 19.8 15.8 19.8 Z",
    eyeY: 10.3,
    eyeH: 4.6,
    eyeSpan: 5.9,
  },
  shield: {
    id: "shield",
    bodyPath:
      "M 12 2.1 C 16.6 2.1 20.6 3.4 21.1 5.6 C 21.6 7.8 21.2 12.9 19.3 16.3 C 17.5 19.6 14.1 21.9 12 21.9 C 9.9 21.9 6.5 19.6 4.7 16.3 C 2.8 12.9 2.4 7.8 2.9 5.6 C 3.4 3.4 7.4 2.1 12 2.1 Z",
    eyeY: 8.9,
    eyeH: 4.8,
    eyeSpan: 6.0,
  },
  clover: {
    id: "clover",
    bodyPath:
      "M 12 4.3 C 14.2 1.7 19.3 2.0 20.6 5.4 C 21.5 7.7 20.5 10.3 19.7 12 C 20.5 13.7 21.5 16.3 20.6 18.6 C 19.3 22.0 14.2 22.3 12 19.7 C 9.8 22.3 4.7 22.0 3.4 18.6 C 2.5 16.3 3.5 13.7 4.3 12 C 3.5 10.3 2.5 7.7 3.4 5.4 C 4.7 2.0 9.8 1.7 12 4.3 Z",
    eyeY: 9.4,
    eyeH: 4.7,
    eyeSpan: 5.9,
  },
};

export const COMPANION_COLOR_PRESETS: readonly CompanionColorPreset[] = [
  {
    id: "classic",
    colors: { insight: "cobalt", pilot: "emerald", reflect: "violet" },
  },
  {
    id: "aurora",
    colors: { insight: "indigo", pilot: "teal", reflect: "violet" },
  },
  {
    id: "sunlit",
    colors: { insight: "coral", pilot: "amber", reflect: "emerald" },
  },
  {
    id: "botanical",
    colors: { insight: "teal", pilot: "lime", reflect: "rose" },
  },
  {
    id: "studio",
    colors: { insight: "slate", pilot: "cobalt", reflect: "amber" },
  },
];

const COLOR_SET = new Set<string>(COMPANION_COLOR_IDS);
const SHAPE_SET = new Set<string>(COMPANION_SHAPE_IDS);
const ROLE_KEYS = new Set<string>(["voca", "insight", "pilot", "reflect"]);

export function isCompanionColorId(value: unknown): value is CompanionColorId {
  return typeof value === "string" && COLOR_SET.has(value);
}

export function isCompanionShapeId(value: unknown): value is CompanionShapeId {
  return typeof value === "string" && SHAPE_SET.has(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function normalizeCompanionAppearance(
  raw: unknown,
): CompanionAppearanceSettings {
  const input = isPlainRecord(raw) ? raw : {};
  const resolveRole = (
    role: CompanionAppearanceRole,
    fallback = DEFAULT_COMPANION_APPEARANCE[role],
  ): CompanionRoleStyle => {
    const entry = isPlainRecord(input[role]) ? input[role] : {};
    return {
      color: isCompanionColorId(entry.color) ? entry.color : fallback.color,
      shape: isCompanionShapeId(entry.shape) ? entry.shape : fallback.shape,
    };
  };
  const pilot = resolveRole("pilot");
  return {
    // VOCA-S3 compatibility: appearance objects saved before the voca key
    // existed inherit their original pilot customization unchanged.
    voca: resolveRole("voca", pilot),
    insight: resolveRole("insight"),
    pilot,
    reflect: resolveRole("reflect"),
  };
}

export function isDefaultCompanionAppearance(
  appearance: CompanionAppearanceSettings,
): boolean {
  return (["voca", "insight", "pilot", "reflect"] as const).every(
    (role) =>
      appearance[role].color === DEFAULT_COMPANION_APPEARANCE[role].color &&
      appearance[role].shape === DEFAULT_COMPANION_APPEARANCE[role].shape,
  );
}

/**
 * Returns true when all three subagent / journey stage colors match the
 * primary Voca color ("follow primary color" mode).
 */
export function isSubagentFollowingVoca(
  appearance: CompanionAppearanceSettings,
): boolean {
  const vocaColor = appearance.voca.color;
  return (
    appearance.insight.color === vocaColor &&
    appearance.pilot.color === vocaColor &&
    appearance.reflect.color === vocaColor
  );
}

export function validateCompanionAppearancePatch(
  raw: unknown,
):
  | { ok: true; value: CompanionAppearancePatch }
  | { ok: false; reason: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, reason: "display.companions must be an object" };
  }
  const out: CompanionAppearancePatch = {};
  for (const roleKey of Object.keys(raw)) {
    if (!ROLE_KEYS.has(roleKey)) {
      return {
        ok: false,
        reason: `unsupported display.companions role "${roleKey}"`,
      };
    }
    const entry = raw[roleKey];
    if (entry === undefined) {
      out[roleKey as CompanionAppearanceRole] = undefined;
      continue;
    }
    if (!isPlainRecord(entry)) {
      return {
        ok: false,
        reason: `display.companions.${roleKey} must be an object`,
      };
    }
    const roleOut: Partial<CompanionRoleStyle> = {};
    for (const field of Object.keys(entry)) {
      if (field !== "color" && field !== "shape") {
        return {
          ok: false,
          reason: `unsupported display.companions.${roleKey} key "${field}"`,
        };
      }
      const val = entry[field];
      if (val === undefined) {
        roleOut[field] = undefined;
        continue;
      }
      if (field === "color") {
        if (!isCompanionColorId(val)) {
          return {
            ok: false,
            reason: `invalid display.companions.${roleKey}.color`,
          };
        }
        roleOut.color = val;
      } else {
        if (!isCompanionShapeId(val)) {
          return {
            ok: false,
            reason: `invalid display.companions.${roleKey}.shape`,
          };
        }
        roleOut.shape = val;
      }
    }
    out[roleKey as CompanionAppearanceRole] = roleOut;
  }
  return { ok: true, value: out };
}
