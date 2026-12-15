import "server-only";

import type { PrismaClient, PresentationDeck } from "@prisma/client";
import { z } from "zod";
import prisma from "@/lib/db";
import {
  DECK_CATEGORIES,
  DECK_LAYOUT_IDS,
  DECK_MAX_SLIDES,
  DECK_THEME_IDS,
  DECK_TITLE_MAX,
  createEmptySlide,
  parseDeckSlides,
  serializeDeckSlides,
  type DeckSlide,
} from "./schema";
import {
  assertDeckSourceReferenceActive,
  type DeckSourceDbClient,
} from "./source";
import {
  DECK_SOURCE_TYPES,
  type CreateDeckInput,
  type CreateDeckWithSlidesInput,
  type DeckListItemDTO,
  type DeckSourceType,
  type PresentationDeckDTO,
  type UpdateDeckDetailsInput,
} from "./types";

export const DECK_SLIDES_JSON_MAX_BYTES = 512 * 1024;

export class DeckServiceError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DeckServiceError";
  }
}

const sourceFieldsSchema = {
  sourceType: z.enum(DECK_SOURCE_TYPES).nullish(),
  sourceId: z.string().trim().min(1).max(120).nullish(),
} as const;

const createDeckSchema = z
  .object({
    title: z.string().trim().min(1).max(DECK_TITLE_MAX),
    category: z.enum(DECK_CATEGORIES),
    themeId: z.enum(DECK_THEME_IDS),
    layout: z.enum(DECK_LAYOUT_IDS),
    ...sourceFieldsSchema,
  })
  .strict();

const createDeckWithSlidesSchema = z
  .object({
    title: z.string().trim().min(1).max(DECK_TITLE_MAX),
    category: z.enum(DECK_CATEGORIES),
    themeId: z.enum(DECK_THEME_IDS),
    slides: z.array(z.unknown()).min(1).max(DECK_MAX_SLIDES),
    ...sourceFieldsSchema,
  })
  .strict();

const updateDeckDetailsSchema = z
  .object({
    title: z.string().trim().min(1).max(DECK_TITLE_MAX).optional(),
    category: z.enum(DECK_CATEGORIES).optional(),
    themeId: z.enum(DECK_THEME_IDS).optional(),
  })
  .strict();

type DbClient = Pick<PrismaClient, "presentationDeck">;
type SourceAwareDbClient = DbClient & DeckSourceDbClient;

function client(db?: DbClient): DbClient {
  return db ?? prisma;
}

function normalizeSourceFields(input: {
  sourceType?: DeckSourceType | null;
  sourceId?: string | null;
}): { sourceType: DeckSourceType | null; sourceId: string | null } {
  const sourceType = input.sourceType ?? null;
  const sourceId = input.sourceId ?? null;
  if ((sourceType === null) !== (sourceId === null)) {
    throw new DeckServiceError(
      "DECK_SOURCE_INVALID",
      "Deck sourceType and sourceId must be provided together.",
    );
  }
  return { sourceType, sourceId };
}

async function assertSourceReferenceIfPresent(
  userId: string,
  source: { sourceType: DeckSourceType | null; sourceId: string | null },
  db: SourceAwareDbClient,
): Promise<void> {
  if (!source.sourceType || !source.sourceId) return;
  await assertDeckSourceReferenceActive(
    userId,
    source.sourceType,
    source.sourceId,
    db,
  );
}

function serializeSlidesForWrite(slides: unknown): string {
  let slidesJson: string;
  try {
    slidesJson = serializeDeckSlides(slides);
  } catch (error) {
    throw new DeckServiceError(
      "DECK_CONTENT_INVALID",
      error instanceof Error ? error.message : "Invalid deck slide payload.",
    );
  }
  if (Buffer.byteLength(slidesJson, "utf8") > DECK_SLIDES_JSON_MAX_BYTES) {
    throw new DeckServiceError("DECK_CONTENT_TOO_LARGE", "Deck slide payload exceeds the 512 KB safety limit.");
  }
  return slidesJson;
}

function iso(date: Date | null): string | null {
  return date ? date.toISOString() : null;
}

function parseSlidesOrThrow(row: PresentationDeck): DeckSlide[] {
  try {
    return parseDeckSlides(row.slidesJson);
  } catch (error) {
    throw new DeckServiceError(
      "DECK_CONTENT_INVALID",
      `Deck ${row.id} contains invalid slide data: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function assertCanonicalCategory(row: PresentationDeck): void {
  if (!DECK_CATEGORIES.includes(row.category as (typeof DECK_CATEGORIES)[number])) {
    throw new DeckServiceError("DECK_CATEGORY_INVALID", `Deck ${row.id} has an unknown category.`);
  }
  if (!DECK_THEME_IDS.includes(row.themeId as (typeof DECK_THEME_IDS)[number])) {
    throw new DeckServiceError("DECK_THEME_INVALID", `Deck ${row.id} has an unknown theme.`);
  }
}

function toDeckDTO(row: PresentationDeck): PresentationDeckDTO {
  assertCanonicalCategory(row);
  const slides = parseSlidesOrThrow(row);
  return {
    id: row.id,
    title: row.title,
    category: row.category as PresentationDeckDTO["category"],
    themeId: row.themeId as PresentationDeckDTO["themeId"],
    slides,
    sourceType: (row.sourceType as DeckSourceType | null) ?? null,
    sourceId: row.sourceId,
    pinnedAt: iso(row.pinnedAt),
    archivedAt: iso(row.archivedAt),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toDeckListItemDTO(row: PresentationDeck): DeckListItemDTO {
  const deck = toDeckDTO(row);
  const { slides, ...rest } = deck;
  return {
    ...rest,
    slideCount: slides.length,
    firstSlideTitle: slides[0]?.title ?? "",
    layouts: [...new Set(slides.map((slide) => slide.layout))],
  };
}

function sortForList<T extends { pinnedAt: Date | null; updatedAt: Date }>(rows: T[]): T[] {
  return [...rows].sort(
    (a, b) =>
      Number(b.pinnedAt != null) - Number(a.pinnedAt != null) ||
      Number(b.pinnedAt?.getTime() ?? 0) - Number(a.pinnedAt?.getTime() ?? 0) ||
      b.updatedAt.getTime() - a.updatedAt.getTime(),
  );
}

export async function listPresentationDecks(
  userId: string,
  options: { category?: string | null; includeArchived?: boolean } = {},
  db?: DbClient,
): Promise<DeckListItemDTO[]> {
  const rows = await client(db).presentationDeck.findMany({
    where: {
      userId,
      ...(options.category ? { category: options.category } : {}),
      ...(options.includeArchived ? {} : { archivedAt: null }),
    },
  });
  return sortForList(rows).map(toDeckListItemDTO);
}

export async function getPresentationDeck(userId: string, deckId: string, db?: DbClient): Promise<PresentationDeckDTO> {
  const row = await client(db).presentationDeck.findFirst({
    where: { id: deckId, userId },
  });
  if (!row) throw new DeckServiceError("DECK_NOT_FOUND", "Presentation deck not found.");
  return toDeckDTO(row);
}

export async function createPresentationDeck(
  userId: string,
  input: CreateDeckInput,
  db?: SourceAwareDbClient,
): Promise<PresentationDeckDTO> {
  const parsed = createDeckSchema.parse(input);
  const slides = [createEmptySlide(parsed.layout)];
  const source = normalizeSourceFields(parsed);
  const dbClient = client(db) as SourceAwareDbClient;
  await assertSourceReferenceIfPresent(userId, source, dbClient);
  const row = await dbClient.presentationDeck.create({
    data: {
      userId,
      title: parsed.title,
      category: parsed.category,
      themeId: parsed.themeId,
      slidesJson: serializeDeckSlides(slides),
      sourceType: source.sourceType,
      sourceId: source.sourceId,
    },
  });
  return toDeckDTO(row);
}

/**
 * Creates a deck from an already validated multi-slide draft. Like manual
 * creation the source reference is written once here; later deck edits and
 * archive state never write back to the source record.
 */
export async function createPresentationDeckWithSlides(
  userId: string,
  input: CreateDeckWithSlidesInput,
  db?: SourceAwareDbClient,
): Promise<PresentationDeckDTO> {
  const parsed = createDeckWithSlidesSchema.parse(input);
  const slidesJson = serializeSlidesForWrite(parsed.slides);
  const source = normalizeSourceFields(parsed);
  const dbClient = client(db) as SourceAwareDbClient;
  await assertSourceReferenceIfPresent(userId, source, dbClient);
  const row = await dbClient.presentationDeck.create({
    data: {
      userId,
      title: parsed.title,
      category: parsed.category,
      themeId: parsed.themeId,
      slidesJson,
      sourceType: source.sourceType,
      sourceId: source.sourceId,
    },
  });
  return toDeckDTO(row);
}

export async function updatePresentationDeckDetails(
  userId: string,
  deckId: string,
  input: UpdateDeckDetailsInput,
  db?: DbClient,
): Promise<PresentationDeckDTO> {
  const parsed = updateDeckDetailsSchema.parse(input);
  if (Object.keys(parsed).length === 0) return getPresentationDeck(userId, deckId, db);
  await getPresentationDeck(userId, deckId, db);
  const row = await client(db).presentationDeck.update({
    where: { id: deckId },
    data: parsed,
  });
  if (row.userId !== userId) throw new DeckServiceError("DECK_NOT_FOUND", "Presentation deck not found.");
  return toDeckDTO(row);
}

export async function savePresentationDeckSlides(
  userId: string,
  deckId: string,
  slides: unknown,
  db?: DbClient,
): Promise<PresentationDeckDTO> {
  await getPresentationDeck(userId, deckId, db);
  let slidesJson: string;
  try {
    slidesJson = serializeDeckSlides(slides);
  } catch (error) {
    throw new DeckServiceError(
      "DECK_CONTENT_INVALID",
      error instanceof Error ? error.message : "Invalid deck slide payload.",
    );
  }
  if (Buffer.byteLength(slidesJson, "utf8") > DECK_SLIDES_JSON_MAX_BYTES) {
    throw new DeckServiceError("DECK_CONTENT_TOO_LARGE", "Deck slide payload exceeds the 512 KB safety limit.");
  }
  const row = await client(db).presentationDeck.update({
    where: { id: deckId },
    data: { slidesJson },
  });
  if (row.userId !== userId) throw new DeckServiceError("DECK_NOT_FOUND", "Presentation deck not found.");
  return toDeckDTO(row);
}

export async function duplicatePresentationDeck(
  userId: string,
  deckId: string,
  titleSuffix: string,
  db?: DbClient,
): Promise<PresentationDeckDTO> {
  const source = await getPresentationDeck(userId, deckId, db);
  const row = await client(db).presentationDeck.create({
    data: {
      userId,
      title: `${source.title}${titleSuffix}`.slice(0, DECK_TITLE_MAX),
      category: source.category,
      themeId: source.themeId,
      slidesJson: serializeDeckSlides(source.slides),
      sourceType: source.sourceType,
      sourceId: source.sourceId,
    },
  });
  return toDeckDTO(row);
}

export async function setPresentationDeckPinned(
  userId: string,
  deckId: string,
  pinned: boolean,
  db?: DbClient,
): Promise<PresentationDeckDTO> {
  await getPresentationDeck(userId, deckId, db);
  const row = await client(db).presentationDeck.update({
    where: { id: deckId },
    data: { pinnedAt: pinned ? new Date() : null },
  });
  if (row.userId !== userId) throw new DeckServiceError("DECK_NOT_FOUND", "Presentation deck not found.");
  return toDeckDTO(row);
}

export async function setPresentationDeckArchived(
  userId: string,
  deckId: string,
  archived: boolean,
  db?: DbClient,
): Promise<PresentationDeckDTO> {
  await getPresentationDeck(userId, deckId, db);
  const row = await client(db).presentationDeck.update({
    where: { id: deckId },
    data: { archivedAt: archived ? new Date() : null },
  });
  if (row.userId !== userId) throw new DeckServiceError("DECK_NOT_FOUND", "Presentation deck not found.");
  return toDeckDTO(row);
}

export async function deletePresentationDeck(
  userId: string,
  deckId: string,
  db?: DbClient,
): Promise<void> {
  const result = await client(db).presentationDeck.deleteMany({
    where: { id: deckId, userId },
  });
  if (result.count === 0) throw new DeckServiceError("DECK_NOT_FOUND", "Presentation deck not found.");
}
