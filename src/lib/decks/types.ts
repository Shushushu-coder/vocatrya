import type { DeckCategory, DeckLayoutId, DeckSlide, DeckThemeId } from "./schema";

export type DeckSourceType = "CAREER_MATERIAL" | "INTERVIEW_DEBRIEF";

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
}

export interface UpdateDeckDetailsInput {
  title?: string;
  category?: DeckCategory;
  themeId?: DeckThemeId;
}
