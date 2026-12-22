export interface CareerConsultingNoteDTO {
  id: string;
  title: string;
  /** DateOnly carrier `YYYY-MM-DD`; null when unset. Never a timestamp. */
  consultedOn: string | null;
  advisorName: string;
  advisorBackground: string;
  tags: string[];
  highlights: string[];
  content: string;
  pinnedAt: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CareerConsultingAdvisorSuggestion {
  name: string;
  background: string;
  lastUsedAt: string;
}

export interface UpsertCareerConsultingNoteInput {
  title?: string;
  consultedOn?: string | null;
  advisorName?: string;
  advisorBackground?: string;
  tags?: string[];
  highlights?: string[];
  content?: string;
}
