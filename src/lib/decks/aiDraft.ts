import { z } from "zod";
import {
  DECK_CATEGORIES,
  DECK_THEME_IDS,
  DECK_TITLE_MAX,
  DeckSlideSchema,
  serializeDeckSlides,
} from "./schema";
import type { DeckSourceType } from "./types";

export const DECK_AI_SOURCE_KINDS = [
  "CAREER_MATERIAL",
  "INTERVIEW_DEBRIEF",
  "FREE_TEXT",
] as const;
export type DeckAiSourceKind = (typeof DECK_AI_SOURCE_KINDS)[number];

/** D6 source types: active project / internship / legacy employment / research facts. */
export const DECK_AI_CAREER_MATERIAL_TYPES = [
  "PROJECT",
  "INTERNSHIP",
  "EMPLOYMENT",
  "RESEARCH",
] as const;
export type DeckAiCareerMaterialType =
  (typeof DECK_AI_CAREER_MATERIAL_TYPES)[number];

export const DECK_AI_MIN_SLIDES = 2;
export const DECK_AI_MAX_SLIDES = 8;
export const DECK_AI_FREE_TEXT_MAX_CHARS = 12_000;
export const DECK_METRIC_PLACEHOLDER = "[待补充量化指标]";

export function isDeckAiSourceKind(value: unknown): value is DeckAiSourceKind {
  return (
    typeof value === "string" &&
    (DECK_AI_SOURCE_KINDS as readonly string[]).includes(value)
  );
}

export function isDeckAiCareerMaterialType(
  value: unknown,
): value is DeckAiCareerMaterialType {
  return (
    typeof value === "string" &&
    (DECK_AI_CAREER_MATERIAL_TYPES as readonly string[]).includes(value)
  );
}

export const DeckAiDraftSchema = z
  .object({
    title: z.string().trim().min(1).max(DECK_TITLE_MAX),
    category: z.enum(DECK_CATEGORIES),
    themeId: z.enum(DECK_THEME_IDS),
    slides: z
      .array(DeckSlideSchema)
      .min(DECK_AI_MIN_SLIDES)
      .max(DECK_AI_MAX_SLIDES),
  })
  .strict();

export type DeckAiDraft = z.infer<typeof DeckAiDraftSchema>;

/**
 * AI drafts are stricter than a blank editor document: a generated deck must
 * already be presentable. Persistence still validates through the same five
 * layout discriminated union and swimlane referential-integrity rules used by
 * hand-authored decks.
 */
export function validateDeckAiDraft(input: unknown): DeckAiDraft {
  const draft = DeckAiDraftSchema.parse(input);
  serializeDeckSlides(draft.slides);

  const slideIds = new Set<string>();
  for (const slide of draft.slides) {
    if (slideIds.has(slide.id)) {
      throw new Error("Generated slide ids must be unique.");
    }
    slideIds.add(slide.id);
    if (!slide.title.trim()) {
      throw new Error("Generated slides require a non-empty title.");
    }
    if (!slide.takeaway.trim()) {
      throw new Error("Generated slides require a non-empty takeaway.");
    }
    if (!slide.speakerNotes.trim()) {
      throw new Error("Generated slides require per-page speaker notes.");
    }
  }
  return draft;
}

export type DeckAiSourceInput =
  | { kind: "CAREER_MATERIAL"; sourceId: string }
  | { kind: "INTERVIEW_DEBRIEF"; sourceId: string }
  | { kind: "FREE_TEXT"; text: string };

export type DeckAiDraftOutcome =
  | { status: "DRAFT"; draft: DeckAiDraft }
  | { status: "NOT_CONFIGURED" }
  | { status: "INVALID_ASSIGNMENT"; code: string };

export interface DeckAiCareerMaterialOption {
  id: string;
  type: DeckAiCareerMaterialType;
  title: string;
  updatedAt: string;
}

export interface DeckAiInterviewDebriefOption {
  id: string;
  label: string;
  jobTitle: string;
  company: string;
  completedAt: string;
}

export interface DeckAiSourceOptions {
  careerMaterials: DeckAiCareerMaterialOption[];
  interviewDebriefs: DeckAiInterviewDebriefOption[];
}

export interface CreateDeckFromAiDraftInput {
  draft: DeckAiDraft;
  sourceType: DeckSourceType | null;
  sourceId: string | null;
}

export interface DeckSourceLinkDTO {
  sourceType: DeckSourceType;
  sourceId: string;
  title: string;
  detail: string | null;
  href: string;
}

export function buildDeckWizardHref(
  sourceType: DeckSourceType,
  sourceId: string,
): string {
  const params = new URLSearchParams({
    createFrom: sourceType,
    sourceId,
  });
  return `/dashboard/extensions/decks?${params.toString()}`;
}

export function careerMaterialProfileTab(
  type: string,
): "project" | "internship" | "education" {
  if (type === "PROJECT") return "project";
  if (type === "INTERNSHIP" || type === "EMPLOYMENT") return "internship";
  return "education";
}

export function buildCareerMaterialProfileHref(
  type: string,
  materialId: string,
): string {
  const params = new URLSearchParams({
    tab: careerMaterialProfileTab(type),
    materialId,
  });
  return `/dashboard/profile?${params.toString()}`;
}

export function buildInterviewDebriefHref(
  jobOpportunityId: string,
  processStepId: string,
): string {
  const params = new URLSearchParams({
    tab: "timeline",
    reflectionStepId: processStepId,
  });
  return `/dashboard/myjobs/${encodeURIComponent(jobOpportunityId)}?${params.toString()}`;
}
