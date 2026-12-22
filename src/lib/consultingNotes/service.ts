import "server-only";

import type { CareerConsultingNote, PrismaClient } from "@prisma/client";
import { z } from "zod";
import { parseDateOnly } from "@/lib/datetime";
import prisma from "@/lib/db";
import type {
  CareerConsultingAdvisorSuggestion,
  CareerConsultingNoteDTO,
  UpsertCareerConsultingNoteInput,
} from "./types";

export const CONSULTING_NOTE_TITLE_MAX = 120;
export const CONSULTING_NOTE_ADVISOR_NAME_MAX = 120;
export const CONSULTING_NOTE_ADVISOR_BACKGROUND_MAX = 500;
export const CONSULTING_NOTE_TAG_MAX = 30;
export const CONSULTING_NOTE_TAGS_MAX = 8;
export const CONSULTING_NOTE_HIGHLIGHT_MAX = 500;
export const CONSULTING_NOTE_HIGHLIGHTS_MAX = 20;
export const CONSULTING_NOTE_CONTENT_MAX = 50_000;
const ADVISOR_SUGGESTION_SCAN_LIMIT = 200;
const ADVISOR_SUGGESTION_LIMIT = 50;

export class ConsultingNotesServiceError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ConsultingNotesServiceError";
  }
}

const upsertSchema = z
  .object({
    title: z.string().max(CONSULTING_NOTE_TITLE_MAX * 4).optional(),
    consultedOn: z.string().nullable().optional(),
    advisorName: z.string().max(CONSULTING_NOTE_ADVISOR_NAME_MAX * 4).optional(),
    advisorBackground: z
      .string()
      .max(CONSULTING_NOTE_ADVISOR_BACKGROUND_MAX * 4)
      .optional(),
    tags: z.array(z.string()).max(CONSULTING_NOTE_TAGS_MAX * 4).optional(),
    highlights: z
      .array(z.string())
      .max(CONSULTING_NOTE_HIGHLIGHTS_MAX * 4)
      .optional(),
    content: z.string().max(CONSULTING_NOTE_CONTENT_MAX * 4).optional(),
  })
  .strict();

type DbClient = Pick<PrismaClient, "careerConsultingNote">;

function client(db?: DbClient): DbClient {
  return db ?? prisma;
}

interface NormalizedNoteFields {
  title: string;
  consultedOn: string | null;
  advisorName: string;
  advisorBackground: string;
  tags: string[];
  highlights: string[];
  content: string;
}

function fail(code: string, message: string): never {
  throw new ConsultingNotesServiceError(code, message);
}

function normalizeTags(raw: string[] | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const item of raw) {
    const tag = item.trim();
    if (!tag || seen.has(tag)) continue;
    if (tag.length > CONSULTING_NOTE_TAG_MAX) {
      fail("NOTE_TAG_TOO_LONG", `Tag exceeds ${CONSULTING_NOTE_TAG_MAX} characters.`);
    }
    seen.add(tag);
    tags.push(tag);
    if (tags.length >= CONSULTING_NOTE_TAGS_MAX) break;
  }
  return tags;
}

function normalizeHighlights(raw: string[] | undefined): string[] {
  if (!raw) return [];
  const highlights = raw
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (highlights.length > CONSULTING_NOTE_HIGHLIGHTS_MAX) {
    fail(
      "NOTE_HIGHLIGHTS_TOO_MANY",
      `A note supports at most ${CONSULTING_NOTE_HIGHLIGHTS_MAX} highlights.`,
    );
  }
  for (const highlight of highlights) {
    if (highlight.length > CONSULTING_NOTE_HIGHLIGHT_MAX) {
      fail(
        "NOTE_HIGHLIGHT_TOO_LONG",
        `Highlight exceeds ${CONSULTING_NOTE_HIGHLIGHT_MAX} characters.`,
      );
    }
  }
  return highlights;
}

function normalizeNoteFields(
  input: z.infer<typeof upsertSchema>,
): NormalizedNoteFields {
  const title = (input.title ?? "").trim();
  if (title.length > CONSULTING_NOTE_TITLE_MAX) {
    fail("NOTE_TITLE_TOO_LONG", `Title exceeds ${CONSULTING_NOTE_TITLE_MAX} characters.`);
  }
  const advisorName = (input.advisorName ?? "").trim();
  if (advisorName.length > CONSULTING_NOTE_ADVISOR_NAME_MAX) {
    fail(
      "NOTE_ADVISOR_NAME_TOO_LONG",
      `Advisor name exceeds ${CONSULTING_NOTE_ADVISOR_NAME_MAX} characters.`,
    );
  }
  const advisorBackground = (input.advisorBackground ?? "").trim();
  if (advisorBackground.length > CONSULTING_NOTE_ADVISOR_BACKGROUND_MAX) {
    fail(
      "NOTE_ADVISOR_BACKGROUND_TOO_LONG",
      `Advisor background exceeds ${CONSULTING_NOTE_ADVISOR_BACKGROUND_MAX} characters.`,
    );
  }
  const content = input.content ?? "";
  if (content.length > CONSULTING_NOTE_CONTENT_MAX) {
    fail(
      "NOTE_CONTENT_TOO_LONG",
      `Content exceeds ${CONSULTING_NOTE_CONTENT_MAX} characters.`,
    );
  }

  let consultedOn: string | null = null;
  const rawConsultedOn = input.consultedOn;
  if (rawConsultedOn != null && rawConsultedOn !== "") {
    const parsed = parseDateOnly(rawConsultedOn);
    if (!parsed) {
      fail("NOTE_DATE_INVALID", "consultedOn must be a real YYYY-MM-DD calendar date.");
    }
    consultedOn = parsed;
  }

  const tags = normalizeTags(input.tags);
  const highlights = normalizeHighlights(input.highlights);

  if (!title && highlights.length === 0 && !content.trim()) {
    fail(
      "NOTE_CONTENT_EMPTY",
      "A consulting note needs a title, at least one highlight, or body content.",
    );
  }

  return {
    title,
    consultedOn,
    advisorName,
    advisorBackground,
    tags,
    highlights,
    content,
  };
}

function parseJsonStringArray(raw: string, noteId: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    throw new ConsultingNotesServiceError(
      "NOTE_CONTENT_INVALID",
      `Consulting note ${noteId} contains invalid JSON payload.`,
    );
  }
}

function iso(date: Date | null): string | null {
  return date ? date.toISOString() : null;
}

function toDTO(row: CareerConsultingNote): CareerConsultingNoteDTO {
  return {
    id: row.id,
    title: row.title,
    consultedOn: row.consultedOn,
    advisorName: row.advisorName,
    advisorBackground: row.advisorBackground,
    tags: parseJsonStringArray(row.tagsJson, row.id),
    highlights: parseJsonStringArray(row.highlightsJson, row.id),
    content: row.content,
    pinnedAt: iso(row.pinnedAt),
    archivedAt: iso(row.archivedAt),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function sortForList<T extends { pinnedAt: Date | null; consultedOn: string | null; updatedAt: Date; id: string }>(
  rows: T[],
): T[] {
  return [...rows].sort((a, b) => {
    const pinDelta =
      Number(b.pinnedAt != null) - Number(a.pinnedAt != null) ||
      (b.pinnedAt?.getTime() ?? 0) - (a.pinnedAt?.getTime() ?? 0);
    if (pinDelta !== 0) return pinDelta;
    const aDate = a.consultedOn ?? "";
    const bDate = b.consultedOn ?? "";
    if (aDate !== bDate) return aDate < bDate ? 1 : -1;
    const updatedDelta = b.updatedAt.getTime() - a.updatedAt.getTime();
    if (updatedDelta !== 0) return updatedDelta;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export async function listCareerConsultingNotes(
  userId: string,
  options: { includeArchived?: boolean } = {},
  db?: DbClient,
): Promise<CareerConsultingNoteDTO[]> {
  const rows = await client(db).careerConsultingNote.findMany({
    where: {
      userId,
      ...(options.includeArchived ? {} : { archivedAt: null }),
    },
  });
  return sortForList(rows).map(toDTO);
}

export async function getCareerConsultingNote(
  userId: string,
  noteId: string,
  db?: DbClient,
): Promise<CareerConsultingNoteDTO> {
  const row = await client(db).careerConsultingNote.findFirst({
    where: { id: noteId, userId },
  });
  if (!row) {
    throw new ConsultingNotesServiceError("NOTE_NOT_FOUND", "Consulting note not found.");
  }
  return toDTO(row);
}

export async function createCareerConsultingNote(
  userId: string,
  input: UpsertCareerConsultingNoteInput,
  db?: DbClient,
): Promise<CareerConsultingNoteDTO> {
  const fields = normalizeNoteFields(upsertSchema.parse(input));
  const row = await client(db).careerConsultingNote.create({
    data: {
      userId,
      title: fields.title,
      consultedOn: fields.consultedOn,
      advisorName: fields.advisorName,
      advisorBackground: fields.advisorBackground,
      tagsJson: JSON.stringify(fields.tags),
      highlightsJson: JSON.stringify(fields.highlights),
      content: fields.content,
    },
  });
  return toDTO(row);
}

export async function updateCareerConsultingNote(
  userId: string,
  noteId: string,
  input: UpsertCareerConsultingNoteInput,
  db?: DbClient,
): Promise<CareerConsultingNoteDTO> {
  const fields = normalizeNoteFields(upsertSchema.parse(input));
  await getCareerConsultingNote(userId, noteId, db);
  const row = await client(db).careerConsultingNote.update({
    where: { id: noteId },
    data: {
      title: fields.title,
      consultedOn: fields.consultedOn,
      advisorName: fields.advisorName,
      advisorBackground: fields.advisorBackground,
      tagsJson: JSON.stringify(fields.tags),
      highlightsJson: JSON.stringify(fields.highlights),
      content: fields.content,
    },
  });
  if (row.userId !== userId) {
    throw new ConsultingNotesServiceError("NOTE_NOT_FOUND", "Consulting note not found.");
  }
  return toDTO(row);
}

export async function setCareerConsultingNotePinned(
  userId: string,
  noteId: string,
  pinned: boolean,
  db?: DbClient,
): Promise<CareerConsultingNoteDTO> {
  await getCareerConsultingNote(userId, noteId, db);
  const row = await client(db).careerConsultingNote.update({
    where: { id: noteId },
    data: { pinnedAt: pinned ? new Date() : null },
  });
  if (row.userId !== userId) {
    throw new ConsultingNotesServiceError("NOTE_NOT_FOUND", "Consulting note not found.");
  }
  return toDTO(row);
}

export async function setCareerConsultingNoteArchived(
  userId: string,
  noteId: string,
  archived: boolean,
  db?: DbClient,
): Promise<CareerConsultingNoteDTO> {
  await getCareerConsultingNote(userId, noteId, db);
  const row = await client(db).careerConsultingNote.update({
    where: { id: noteId },
    data: { archivedAt: archived ? new Date() : null },
  });
  if (row.userId !== userId) {
    throw new ConsultingNotesServiceError("NOTE_NOT_FOUND", "Consulting note not found.");
  }
  return toDTO(row);
}

/**
 * D3 advisor autocomplete: aggregates advisorName/advisorBackground pairs from
 * the user's ACTIVE notes only (archived notes stay invisible here, matching
 * the archive isolation contract), most recently used first.
 */
export async function listCareerConsultingAdvisorSuggestions(
  userId: string,
  db?: DbClient,
): Promise<CareerConsultingAdvisorSuggestion[]> {
  const rows = await client(db).careerConsultingNote.findMany({
    where: { userId, archivedAt: null, advisorName: { not: "" } },
    orderBy: { updatedAt: "desc" },
    take: ADVISOR_SUGGESTION_SCAN_LIMIT,
    select: {
      advisorName: true,
      advisorBackground: true,
      updatedAt: true,
    },
  });
  const seen = new Set<string>();
  const suggestions: CareerConsultingAdvisorSuggestion[] = [];
  for (const row of rows) {
    const name = row.advisorName.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    suggestions.push({
      name,
      background: row.advisorBackground,
      lastUsedAt: row.updatedAt.toISOString(),
    });
    if (suggestions.length >= ADVISOR_SUGGESTION_LIMIT) break;
  }
  return suggestions;
}
