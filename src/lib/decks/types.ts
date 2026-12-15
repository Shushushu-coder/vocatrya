import type { DeckCategory, DeckLayoutId, DeckSlide, DeckThemeId } from "./schema";

export const DECK_SOURCE_TYPES = [
  "CAREER_MATERIAL",
  "INTERVIEW_DEBRIEF",
] as const;
export type DeckSourceType = (typeof DECK_SOURCE_TYPES)[number];

export interface PresentationDeckDTO {
  id: string;
  title: string;
  category: DeckCategory;
  themeId: DeckThemeId;
  slides: DeckSlide[];
  sourceType: DeckSourceType | null;
  sourceId: string | null;
  pinnedAt: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DeckListItemDTO extends Omit<PresentationDeckDTO, "slides"> {
  slideCount: number;
  firstSlideTitle: string;
  layouts: DeckLayoutId[];
}

export interface CreateDeckInput {
  title: string;
  category: DeckCategory;
  themeId: DeckThemeId;
  layout: DeckLayoutId;
  /** Optional weak source reference, written only at creation time after server-side ownership/active-state verification. */
  sourceType?: DeckSourceType | null;
  sourceId?: string | null;
}

export interface CreateDeckWithSlidesInput {
  title: string;
  category: DeckCategory;
  themeId: DeckThemeId;
  slides: DeckSlide[];
  sourceType?: DeckSourceType | null;
  sourceId?: string | null;
}

export interface UpdateDeckDetailsInput {
  title?: string;
  category?: DeckCategory;
  themeId?: DeckThemeId;
}
