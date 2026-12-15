import { z } from "zod";

export const DECK_CATEGORIES = ["PROJECT", "SOP", "RETRO"] as const;
export type DeckCategory = (typeof DECK_CATEGORIES)[number];

export const DECK_THEME_IDS = [
  "slate-navy",
  "minimal-ink",
  "teal-ops",
  "amber-retro",
] as const;
export type DeckThemeId = (typeof DECK_THEME_IDS)[number];

export const DECK_LAYOUT_IDS = [
  "star_overview",
  "stage_flow",
  "swimlane_sop",
  "decision_tree",
  "retro_compare",
] as const;
export type DeckLayoutId = (typeof DECK_LAYOUT_IDS)[number];

export const DECK_MAX_SLIDES = 30;
export const DECK_TITLE_MAX = 120;

const id = z.string().min(1).max(80);
const text120 = z.string().max(120);
const text240 = z.string().max(240);
const text500 = z.string().max(500);
const longText = z.string().max(4000);

const slideBase = {
  id,
  title: z.string().max(160),
  takeaway: z.string().max(240),
  speakerNotes: longText.default(""),
  defenseNotes: longText.default(""),
};

const MetricSchema = z.object({
  id,
  value: z.string().max(80),
  label: text120,
  note: text240.optional(),
});

const StageSchema = z.object({
  id,
  title: text120,
  summary: text500,
  deliverable: text240.optional(),
  isKeyMilestone: z.boolean().default(false),
});

const SwimlaneSchema = z.object({
  id,
  title: text120,
});

const SwimlaneColumnSchema = z.object({
  id,
  title: text120,
});

const SwimlaneNodeSchema = z.object({
  id,
  laneId: id,
  colIndex: z.number().int().min(0).max(4),
  title: text120,
  detail: text500.optional(),
  nextIds: z.array(id).max(8).default([]),
});

const DecisionBranchSchema = z.object({
  id,
  conditionLabel: z.string().max(80),
  actionTitle: text120,
  steps: z.array(text240).min(1).max(6),
});

export const StarOverviewSlideSchema = z.object({
  ...slideBase,
  layout: z.literal("star_overview"),
  contextItems: z.array(text240).min(2).max(4),
  solutionHighlights: z.array(text240).min(2).max(4),
  metrics: z.array(MetricSchema).min(2).max(4),
});

export const StageFlowSlideSchema = z.object({
  ...slideBase,
  layout: z.literal("stage_flow"),
  stages: z.array(StageSchema).min(3).max(6),
});

export const SwimlaneSopSlideSchema = z.object({
  ...slideBase,
  layout: z.literal("swimlane_sop"),
  lanes: z.array(SwimlaneSchema).min(2).max(4),
  columns: z.array(SwimlaneColumnSchema).min(3).max(5),
  nodes: z.array(SwimlaneNodeSchema).min(1).max(30),
});

export const DecisionTreeSlideSchema = z.object({
  ...slideBase,
  layout: z.literal("decision_tree"),
  trigger: text240,
  condition: text240,
  branches: z.array(DecisionBranchSchema).min(2).max(4),
});

export const RetroCompareSlideSchema = z.object({
  ...slideBase,
  layout: z.literal("retro_compare"),
  beforeItems: z.array(text240).min(2).max(4),
  rootCauses: z.array(text240).min(2).max(4),
  afterSopItems: z.array(text240).min(2).max(4),
});

export const DeckSlideSchema = z.discriminatedUnion("layout", [
  StarOverviewSlideSchema,
  StageFlowSlideSchema,
  SwimlaneSopSlideSchema,
  DecisionTreeSlideSchema,
  RetroCompareSlideSchema,
]);

export const DeckSlidesSchema = z.array(DeckSlideSchema).min(1).max(DECK_MAX_SLIDES);

export type DeckSlide = z.infer<typeof DeckSlideSchema>;
export type StarOverviewSlide = z.infer<typeof StarOverviewSlideSchema>;
export type StageFlowSlide = z.infer<typeof StageFlowSlideSchema>;
export type SwimlaneSopSlide = z.infer<typeof SwimlaneSopSlideSchema>;
export type DecisionTreeSlide = z.infer<typeof DecisionTreeSlideSchema>;
export type RetroCompareSlide = z.infer<typeof RetroCompareSlideSchema>;

export function isDeckCategory(value: unknown): value is DeckCategory {
  return typeof value === "string" && (DECK_CATEGORIES as readonly string[]).includes(value);
}

export function isDeckThemeId(value: unknown): value is DeckThemeId {
  return typeof value === "string" && (DECK_THEME_IDS as readonly string[]).includes(value);
}

export function isDeckLayoutId(value: unknown): value is DeckLayoutId {
  return typeof value === "string" && (DECK_LAYOUT_IDS as readonly string[]).includes(value);
}

export function deckSlideTextMaxLength(path: string): number {
  if (path === "title") return 160;
  if (path === "takeaway") return 240;
  if (path === "speakerNotes" || path === "defenseNotes") return 4000;
  if (path.endsWith(".summary") || path.endsWith(".detail")) return 500;
  if (path.endsWith(".value") || path.endsWith(".conditionLabel")) return 80;
  if (path.endsWith(".title") || path.endsWith(".label") || path.endsWith(".actionTitle")) return 120;
  return 240;
}

function assertDeckSlidesSemantic(slides: DeckSlide[]): void {
  for (const slide of slides) {
    if (slide.layout !== "swimlane_sop") continue;
    const laneIds = new Set(slide.lanes.map((lane) => lane.id));
    const nodeIds = new Set(slide.nodes.map((node) => node.id));
    if (nodeIds.size !== slide.nodes.length) {
      throw new Error("Swimlane node ids must be unique within a slide.");
    }
    for (const node of slide.nodes) {
      if (!laneIds.has(node.laneId)) {
        throw new Error("Swimlane node references a missing lane.");
      }
      if (node.colIndex >= slide.columns.length) {
        throw new Error("Swimlane node column index is outside the declared columns.");
      }
      for (const nextId of node.nextIds) {
        if (!nodeIds.has(nextId)) {
          throw new Error("Swimlane connector references a missing node.");
        }
      }
    }
  }
}

export function parseDeckSlides(serialized: string): DeckSlide[] {
  const slides = DeckSlidesSchema.parse(JSON.parse(serialized));
  assertDeckSlidesSemantic(slides);
  return slides;
}

export function serializeDeckSlides(slides: unknown): string {
  const parsed = DeckSlidesSchema.parse(slides);
  assertDeckSlidesSemantic(parsed);
  return JSON.stringify(parsed);
}

function emptyStrings(count: number): string[] {
  return Array.from({ length: count }, () => "");
}

function makeId(prefix: string): string {
  const random = globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2);
  return `${prefix}-${random}`;
}

export function createEmptySlide(layout: DeckLayoutId, slideId = makeId("slide")): DeckSlide {
  const base = {
    id: slideId,
    title: "",
    takeaway: "",
    speakerNotes: "",
    defenseNotes: "",
  };

  if (layout === "star_overview") {
    return {
      ...base,
      layout,
      contextItems: emptyStrings(2),
      solutionHighlights: emptyStrings(2),
      metrics: [
        { id: makeId("metric"), value: "", label: "" },
        { id: makeId("metric"), value: "", label: "" },
      ],
    };
  }

  if (layout === "stage_flow") {
    return {
      ...base,
      layout,
      stages: Array.from({ length: 3 }, () => ({
        id: makeId("stage"),
        title: "",
        summary: "",
        isKeyMilestone: false,
      })),
    };
  }

  if (layout === "swimlane_sop") {
    const laneA = makeId("lane");
    const laneB = makeId("lane");
    const nodeA = makeId("node");
    const nodeB = makeId("node");
    return {
      ...base,
      layout,
      lanes: [{ id: laneA, title: "" }, { id: laneB, title: "" }],
      columns: [
        { id: makeId("column"), title: "" },
        { id: makeId("column"), title: "" },
        { id: makeId("column"), title: "" },
      ],
      nodes: [
        { id: nodeA, laneId: laneA, colIndex: 0, title: "", detail: "", nextIds: [nodeB] },
        { id: nodeB, laneId: laneB, colIndex: 1, title: "", detail: "", nextIds: [] },
      ],
    };
  }

  if (layout === "decision_tree") {
    return {
      ...base,
      layout,
      trigger: "",
      condition: "",
      branches: [
        { id: makeId("branch"), conditionLabel: "", actionTitle: "", steps: [""] },
        { id: makeId("branch"), conditionLabel: "", actionTitle: "", steps: [""] },
      ],
    };
  }

  return {
    ...base,
    layout: "retro_compare",
    beforeItems: emptyStrings(2),
    rootCauses: emptyStrings(2),
    afterSopItems: emptyStrings(2),
  };
}

export function getValueAtPath(value: unknown, path: string): unknown {
  let current = value;
  for (const part of path.split(".")) {
    if (current === null || current === undefined) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

export function setValueAtPath<T>(value: T, path: string, nextValue: unknown): T {
  const parts = path.split(".").filter(Boolean);
  if (parts.length === 0) return value;
  const clone = JSON.parse(JSON.stringify(value)) as T;
  let current: Record<string, unknown> | unknown[] = clone as Record<string, unknown>;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const part = parts[index];
    current = (current as Record<string, unknown>)[part] as Record<string, unknown> | unknown[];
  }
  (current as Record<string, unknown>)[parts[parts.length - 1]] = nextValue;
  return clone;
}

export function moveItem<T>(items: readonly T[], from: number, to: number): T[] {
  const next = [...items];
  if (from < 0 || from >= next.length || to < 0 || to >= next.length) return next;
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}
