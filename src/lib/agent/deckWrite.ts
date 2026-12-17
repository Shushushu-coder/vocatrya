import "server-only";

import type { Prisma, PrismaClient } from "@prisma/client";
import { z } from "zod";
import prisma from "@/lib/db";
import { sha256Utf8 } from "@/lib/career/hash";
import {
  DECK_MAX_SLIDES,
  DeckSlidesSchema,
  createEmptySlide,
  parseDeckSlides,
  serializeDeckSlides,
  type DeckSlide,
} from "@/lib/decks/schema";
import {
  DECK_SLIDES_JSON_MAX_BYTES,
  DeckServiceError,
} from "@/lib/decks/service";
import {
  assertDeckSourceReferenceActive,
  DeckSourceError,
} from "@/lib/decks/source";
import { AgentDeckWriteSchema } from "@/models/agent.schema";
import type { AgentDeckWriteResult } from "@/models/agent.model";
import type { AgentWriteFieldDiff, AgentWriteOriginalVersions } from "./writeDiffs";

export type { AgentDeckWriteResult } from "@/models/agent.model";

/**
 * DECK-STUDIO-S3: validation, read projections, and the shared write executor
 * behind the `decks` on-demand tool group. D6 archive isolation is enforced
 * physically at the query layer — every read and write in this module filters
 * `archivedAt: null`, so an archived deck is indistinguishable from a missing
 * one and no `sourceId` reference can be re-targeted after creation.
 */

type Db = PrismaClient | Prisma.TransactionClient;
type Raw = Record<string, unknown>;

export type DeckWriteValidation =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: string };

function zodError(error: z.ZodError): string {
  return error.issues
    .slice(0, 6)
    .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
    .join("; ")
    .slice(0, 600);
}

/** Readable structural validation for slide payloads. Zod issue paths point
 * at the offending slide/field so the model can repair the same draft in one
 * turn instead of guessing which constraint failed. */
function slidesValidationError(error: unknown): string {
  if (error instanceof z.ZodError) {
    return `Invalid slide structure: ${zodError(error)}`;
  }
  const message = error instanceof Error ? error.message : String(error);
  return `Invalid slide structure: ${message}`.slice(0, 600);
}

export function serializeDeckSlidesOrError(
  value: unknown,
): { ok: true; slidesJson: string; slides: DeckSlide[] } | { ok: false; error: string } {
  try {
    const slidesJson = serializeDeckSlides(value);
    if (Buffer.byteLength(slidesJson, "utf8") > DECK_SLIDES_JSON_MAX_BYTES) {
      return { ok: false, error: "The serialized slides exceed the 512 KB safety limit. Shorten text or split content across fewer slides." };
    }
    return { ok: true, slidesJson, slides: parseDeckSlides(slidesJson) };
  } catch (error) {
    return { ok: false, error: slidesValidationError(error) };
  }
}

/** Validates one replacement slide bound to its target slideId, reusing the
 * full deck schema on a one-element array so layout constraints and swimlane
 * semantics are identical to a whole-deck write. */
export function serializeSingleSlideOrError(
  slideId: string,
  value: unknown,
): { ok: true; slide: DeckSlide } | { ok: false; error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, error: "slide must be a complete slide object matching one of the 5 layouts." };
  }
  const bound = { ...(value as Record<string, unknown>), id: slideId };
  const serialized = serializeDeckSlidesOrError([bound]);
  if (!serialized.ok) return { ok: false, error: serialized.error };
  return { ok: true, slide: serialized.slides[0]! };
}

export function deckSlidesHash(slidesJson: string): string {
  return sha256Utf8(slidesJson);
}

export function validateDeckWriteInput(raw: unknown): DeckWriteValidation {
  const parsed = AgentDeckWriteSchema.safeParse(raw ?? {});
  if (!parsed.success) return { ok: false, error: zodError(parsed.error) };
  const input = parsed.data as Record<string, unknown>;

  if (input.action === "create") {
    if (typeof input.title !== "string" || !input.title.trim()) {
      return { ok: false, error: "title is required for action='create'." };
    }
    if (!input.category) {
      return { ok: false, error: "category is required for action='create': PROJECT, SOP, or RETRO." };
    }
    if (!input.themeId) {
      return { ok: false, error: "themeId is required for action='create'. Use one of the 4 built-in themes." };
    }
    if (input.deckId !== undefined || input.slideId !== undefined || input.slide !== undefined) {
      return { ok: false, error: "deckId, slideId, and slide are update fields. For action='create', pass title, category, themeId and optional slides/layout/source." };
    }
    if ((input.sourceType === undefined) !== (input.sourceId === undefined)) {
      return { ok: false, error: "sourceType and sourceId must be provided together." };
    }
    if (input.slides !== undefined) {
      const serialized = serializeDeckSlidesOrError(input.slides);
      if (!serialized.ok) return { ok: false, error: serialized.error };
    }
    return { ok: true, data: input };
  }

  if (!input.deckId) {
    return { ok: false, error: "deckId is required for action='update'. Use an id returned by list_decks or get_deck — never invent one." };
  }
  if (input.layout !== undefined || input.sourceType !== undefined || input.sourceId !== undefined) {
    return { ok: false, error: "layout, sourceType, and sourceId are create-only fields. A deck's source reference never changes after creation." };
  }
  const hasMetadata = input.title !== undefined || input.category !== undefined || input.themeId !== undefined;
  const hasSlides = input.slides !== undefined;
  const hasSingle = input.slideId !== undefined || input.slide !== undefined;
  if (!hasMetadata && !hasSlides && !hasSingle) {
    return { ok: false, error: "Pass at least one of title, category, themeId, slides, or slideId+slide for action='update'; omitted fields keep their current values." };
  }
  if (hasSlides && hasSingle) {
    return { ok: false, error: "slides (whole-deck replacement) and slideId+slide (single-slide edit) cannot be combined in one call." };
  }
  if ((input.slideId === undefined) !== (input.slide === undefined)) {
    return { ok: false, error: "slideId and slide must be provided together for a single-slide edit." };
  }
  if (hasSlides) {
    const serialized = serializeDeckSlidesOrError(input.slides);
    if (!serialized.ok) return { ok: false, error: serialized.error };
  }
  if (hasSingle) {
    const serialized = serializeSingleSlideOrError(String(input.slideId), input.slide);
    if (!serialized.ok) return { ok: false, error: serialized.error };
  }
  return { ok: true, data: input };
}

// ---------------------------------------------------------------------------
// Read projections. Rows are filtered `archivedAt: null` at the query layer;
// the watermark fields (updatedAt/title/category/themeId/slidesHash) ride
// along so observedEntityState captures can pin exactly what the model saw.
// ---------------------------------------------------------------------------

const DECK_ROW_SELECT = {
  id: true,
  title: true,
  category: true,
  themeId: true,
  slidesJson: true,
  sourceType: true,
  sourceId: true,
  pinnedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

type DeckRow = {
  id: string;
  title: string;
  category: string;
  themeId: string;
  slidesJson: string;
  sourceType: string | null;
  sourceId: string | null;
  pinnedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

function slideProjection(slidesJson: string): {
  slideCount: number;
  firstSlideTitle: string;
  layouts: string[];
} {
  try {
    const parsed = JSON.parse(slidesJson) as unknown;
    if (!Array.isArray(parsed)) return { slideCount: 0, firstSlideTitle: "", layouts: [] };
    const layouts = [...new Set(parsed.map((slide) =>
      slide && typeof slide === "object" && typeof (slide as { layout?: unknown }).layout === "string"
        ? (slide as { layout: string }).layout
        : "",
    ).filter(Boolean))];
    const first = parsed[0];
    return {
      slideCount: parsed.length,
      firstSlideTitle:
        first && typeof first === "object" && typeof (first as { title?: unknown }).title === "string"
          ? (first as { title: string }).title
          : "",
      layouts,
    };
  } catch {
    return { slideCount: 0, firstSlideTitle: "", layouts: [] };
  }
}

function deckListItem(row: DeckRow): Record<string, unknown> {
  const projection = slideProjection(row.slidesJson);
  return {
    id: row.id,
    title: row.title,
    category: row.category,
    themeId: row.themeId,
    updatedAt: row.updatedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    pinnedAt: row.pinnedAt ? row.pinnedAt.toISOString() : null,
    sourceType: row.sourceType,
    sourceId: row.sourceId,
    slidesHash: deckSlidesHash(row.slidesJson),
    slideCount: projection.slideCount,
    firstSlideTitle: projection.firstSlideTitle,
    layouts: projection.layouts,
  };
}

function sortRows(rows: DeckRow[]): DeckRow[] {
  return [...rows].sort(
    (a, b) =>
      Number(b.pinnedAt != null) - Number(a.pinnedAt != null) ||
      Number(b.pinnedAt?.getTime() ?? 0) - Number(a.pinnedAt?.getTime() ?? 0) ||
      b.updatedAt.getTime() - a.updatedAt.getTime(),
  );
}

export async function listDecksForAgent(
  userId: string,
  rawInput: unknown,
  db?: Db,
): Promise<Record<string, unknown>> {
  const client = db ?? prisma;
  const input = (rawInput ?? {}) as { query?: string; category?: string; limit?: number; offset?: number };
  const rows = await client.presentationDeck.findMany({
    where: {
      userId,
      archivedAt: null,
      ...(input.category ? { category: input.category } : {}),
    },
    select: DECK_ROW_SELECT,
  });
  const query = typeof input.query === "string" ? input.query.trim().toLowerCase() : "";
  const filtered = query
    ? rows.filter((row) => row.title.toLowerCase().includes(query))
    : rows;
  const sorted = sortRows(filtered);
  const limit = input.limit ?? 20;
  const offset = input.offset ?? 0;
  const page = sorted.slice(offset, offset + limit);
  return {
    status: "ok",
    total: sorted.length,
    offset,
    hasMore: offset + page.length < sorted.length,
    truncated: offset + page.length < sorted.length,
    decks: page.map(deckListItem),
  };
}

export async function getDeckForAgent(
  userId: string,
  rawInput: unknown,
  db?: Db,
): Promise<Record<string, unknown>> {
  const client = db ?? prisma;
  const input = (rawInput ?? {}) as { deckId?: string };
  if (!input.deckId) {
    return { status: "failed", validationError: "deckId is required." };
  }
  const row = await client.presentationDeck.findFirst({
    where: { id: input.deckId, userId, archivedAt: null },
    select: DECK_ROW_SELECT,
  });
  if (!row) {
    return {
      status: "not_found",
      deckId: input.deckId,
      message: "No active deck with this id exists. It may have been archived or deleted — use list_decks to see the decks currently available.",
    };
  }
  let slides: DeckSlide[];
  try {
    slides = parseDeckSlides(row.slidesJson);
  } catch {
    return {
      status: "unavailable",
      deckId: input.deckId,
      message: "This deck's stored slide data is invalid and cannot be read safely.",
    };
  }
  return {
    status: "ok",
    deck: {
      id: row.id,
      title: row.title,
      category: row.category,
      themeId: row.themeId,
      slides,
      slideCount: slides.length,
      sourceType: row.sourceType,
      sourceId: row.sourceId,
      pinnedAt: row.pinnedAt ? row.pinnedAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      slidesHash: deckSlidesHash(row.slidesJson),
    },
  };
}

/**
 * Resolves the slide-array write half of a deck update against the CURRENT
 * database truth. Single-slide edits patch the stored array in place, so a
 * concurrent canvas edit to another slide is never silently overwritten even
 * when the write itself proceeds. Shared verbatim by the diff preview and the
 * executor so the approved preview can never diverge from what execution does.
 */
export function resolveDeckSlidesUpdate(args: {
  currentSlidesJson: string;
  slides?: unknown;
  slideId?: unknown;
  slide?: unknown;
}): { ok: true; nextSlidesJson: string | null } | { ok: false; error: string } {
  if (args.slides !== undefined) {
    const serialized = serializeDeckSlidesOrError(args.slides);
    if (!serialized.ok) return { ok: false, error: serialized.error };
    return { ok: true, nextSlidesJson: serialized.slidesJson };
  }
  if (args.slideId === undefined || args.slide === undefined) {
    return { ok: true, nextSlidesJson: null };
  }
  const slideId = String(args.slideId);
  const single = serializeSingleSlideOrError(slideId, args.slide);
  if (!single.ok) return { ok: false, error: single.error };
  let currentSlides: DeckSlide[];
  try {
    currentSlides = parseDeckSlides(args.currentSlidesJson);
  } catch {
    return { ok: false, error: "This deck's stored slide data is invalid; repair it in the deck editor before writing." };
  }
  const index = currentSlides.findIndex((slide) => slide.id === slideId);
  if (index < 0) {
    return {
      ok: false,
      error: `No slide with id '${slideId}' exists in this deck. Read the current slides with get_deck and target an existing slide id.`,
    };
  }
  const nextSlides = currentSlides.map((slide, position) => (position === index ? single.slide : slide));
  return { ok: true, nextSlidesJson: serializeDeckSlides(nextSlides) };
}

// ---------------------------------------------------------------------------
// Write execution. `expectedOriginals` carries the approval-frozen original-value
// version basis (AWR-S1 shape): for every writable field the freeze captured a
// content fingerprint, so a field first introduced by an approval-time edit
// still has a trusted baseline. `undefined` remains the low-level direct
// execution escape used by storage-semantics unit tests; production approval
// paths pass the frozen basis or null, and null fails closed.
// ---------------------------------------------------------------------------

export type DeckWriteOriginalVersions = {
  title: { hash: string; length: number } | null;
  category: { hash: string; length: number } | null;
  themeId: { hash: string; length: number } | null;
  slidesHash: { hash: string; length: number } | null;
};

function versionOf(value: string): { hash: string; length: number } {
  return { hash: sha256Utf8(value), length: Buffer.byteLength(value, "utf8") };
}

/** Freeze-time original-value basis for one deck row. slidesHash stores the
 * canonical-slide-array fingerprint directly — it already IS the content hash
 * of the serialized array, so no double hashing. */
export function deckWriteOriginalVersions(row: {
  title: string;
  category: string;
  themeId: string;
  slidesJson: string;
}): DeckWriteOriginalVersions {
  return {
    title: versionOf(row.title),
    category: versionOf(row.category),
    themeId: versionOf(row.themeId),
    slidesHash: { hash: deckSlidesHash(row.slidesJson), length: Buffer.byteLength(row.slidesJson, "utf8") },
  };
}

function currentVersionMatches(
  field: string,
  row: { title: string; category: string; themeId: string; slidesJson: string },
  expected: { hash: string; length: number } | null,
): boolean {
  if (!expected) return false;
  if (field === "slidesHash") return deckSlidesHash(row.slidesJson) === expected.hash;
  const value = field === "title" ? row.title : field === "category" ? row.category : field === "themeId" ? row.themeId : null;
  if (value === null) return false;
  return sha256Utf8(value) === expected.hash;
}

function notFoundResult(deckId: string): AgentDeckWriteResult {
  return {
    action: "update",
    status: "failed",
    saved: false,
    deckId,
    validationError:
      "No active deck with this id exists. It may have been archived or deleted — use list_decks to see the decks currently available, then retry against an active deck.",
  };
}

function staleWriteResult(input: {
  deckId: string;
  conflictFields: string[];
  current: {
    title: string;
    category: string;
    themeId: string;
    updatedAt: Date;
    slidesJson: string;
  };
}): AgentDeckWriteResult {
  const latestSnapshot: Record<string, { value: unknown }> = {
    title: { value: input.current.title },
    category: { value: input.current.category },
    themeId: { value: input.current.themeId },
    updatedAt: { value: input.current.updatedAt.toISOString() },
    slidesHash: { value: deckSlidesHash(input.current.slidesJson) },
  };
  return {
    action: "update",
    status: "failed",
    saved: false,
    staleWrite: true,
    deckId: input.deckId,
    entityKey: `deck:${input.deckId}`,
    conflictFields: input.conflictFields,
    latestSnapshot,
    validationError:
      `Stale write blocked for deck:${input.deckId}: the deck changed after this write was proposed (${input.conflictFields.join(", ")} no longer match the approved before-values). Nothing was written. Read the deck again with get_deck and re-propose only if the user still wants the change.`,
  };
}

function diffRow(field: string, before: unknown, after: unknown): AgentWriteFieldDiff {
  return { field, before, after, ...(after === null ? { cleared: true } : {}) };
}

function deckWatermarkFields(row: {
  title: string;
  category: string;
  themeId: string;
  updatedAt: Date;
  slidesJson: string;
}): Record<string, unknown> {
  return {
    title: row.title,
    category: row.category,
    themeId: row.themeId,
    updatedAt: row.updatedAt.toISOString(),
    slidesHash: deckSlidesHash(row.slidesJson),
  };
}

export async function executeDeckWrite(input: {
  userId: string;
  rawInput: unknown;
  db?: Db;
  /** AWR-S1 proposal-frozen original-value versions. When present, any written
   * field whose stored value drifted since the freeze refuses the write as a
   * conflict instead of silently overwriting the waiting-period edit. Null
   * (production, no frozen basis) fails closed; undefined is the direct
   * low-level execution escape used by unit tests. */
  expectedOriginals?: AgentWriteOriginalVersions | null;
}): Promise<AgentDeckWriteResult> {
  const db = input.db ?? prisma;
  const validated = validateDeckWriteInput(input.rawInput);
  if (!validated.ok) {
    const action = input.rawInput && typeof input.rawInput === "object" && (input.rawInput as { action?: unknown }).action === "update"
      ? "update"
      : "create";
    return {
      action,
      status: "failed",
      saved: false,
      validationError: validated.error,
    };
  }
  const data = validated.data;

  if (data.action === "create") {
    let slidesJson: string;
    if (data.slides !== undefined) {
      const serialized = serializeDeckSlidesOrError(data.slides);
      if (!serialized.ok) {
        return { action: "create", status: "failed", saved: false, validationError: serialized.error };
      }
      slidesJson = serialized.slidesJson;
    } else {
      slidesJson = serializeDeckSlides([createEmptySlide(
        typeof data.layout === "string"
          ? (data.layout as Parameters<typeof createEmptySlide>[0])
          : "star_overview",
      )]);
    }
    const sourceType = typeof data.sourceType === "string" ? data.sourceType as "CAREER_MATERIAL" | "INTERVIEW_DEBRIEF" : null;
    const sourceId = typeof data.sourceId === "string" ? data.sourceId : null;
    if (sourceType && sourceId) {
      try {
        await assertDeckSourceReferenceActive(input.userId, sourceType, sourceId, db);
      } catch (error) {
        if (error instanceof DeckSourceError) {
          return {
            action: "create",
            status: "failed",
            saved: false,
            validationError: `Invalid deck source: ${error.message} Pick an active, unarchived source the user actually owns, or omit the source reference.`,
          };
        }
        throw error;
      }
    }
    try {
      const row = await db.presentationDeck.create({
        data: {
          userId: input.userId,
          title: String(data.title),
          category: String(data.category),
          themeId: String(data.themeId),
          slidesJson,
          sourceType,
          sourceId,
        },
        select: { ...DECK_ROW_SELECT, archivedAt: true },
      });
      const slides = parseDeckSlides(slidesJson);
      return {
        action: "create",
        status: "ok",
        saved: true,
        deckId: row.id,
        slideCount: slides.length,
        changedFields: ["title", "category", "themeId", "slidesHash"],
        fieldDiffs: [
          diffRow("title", null, row.title),
          diffRow("category", null, row.category),
          diffRow("themeId", null, row.themeId),
          diffRow("slidesHash", null, deckSlidesHash(row.slidesJson)),
        ],
        ...deckWatermarkFields(row),
      };
    } catch (error) {
      if (error instanceof DeckServiceError) {
        return { action: "create", status: "failed", saved: false, validationError: error.message };
      }
      throw error;
    }
  }

  // -------------------------------------------------------------- update
  const deckId = String(data.deckId);
  const row = await db.presentationDeck.findFirst({
    where: { id: deckId, userId: input.userId, archivedAt: null },
    select: { ...DECK_ROW_SELECT, archivedAt: true },
  });
  if (!row) return notFoundResult(deckId);

  const resolvedSlides = resolveDeckSlidesUpdate({
    currentSlidesJson: row.slidesJson,
    ...(data.slides !== undefined ? { slides: data.slides } : {}),
    ...(data.slideId !== undefined ? { slideId: data.slideId } : {}),
    ...(data.slide !== undefined ? { slide: data.slide } : {}),
  });
  if (!resolvedSlides.ok) {
    return { action: "update", status: "failed", saved: false, deckId, validationError: resolvedSlides.error };
  }
  let nextSlidesJson: string | null = resolvedSlides.nextSlidesJson;

  // Re-diff against the current stored row first: the write itself is always
  // driven by what actually differs at execution time, and a full no-op
  // settles before any CAS check because it overwrites nothing.
  const details: Record<string, string> = {};
  const fieldDiffs: AgentWriteFieldDiff[] = [];
  if (data.title !== undefined && String(data.title) !== row.title) {
    details.title = String(data.title);
    fieldDiffs.push(diffRow("title", row.title, String(data.title)));
  }
  if (data.category !== undefined && String(data.category) !== row.category) {
    details.category = String(data.category);
    fieldDiffs.push(diffRow("category", row.category, String(data.category)));
  }
  if (data.themeId !== undefined && String(data.themeId) !== row.themeId) {
    details.themeId = String(data.themeId);
    fieldDiffs.push(diffRow("themeId", row.themeId, String(data.themeId)));
  }
  if (nextSlidesJson !== null && nextSlidesJson !== row.slidesJson) {
    fieldDiffs.push(diffRow("slidesHash", deckSlidesHash(row.slidesJson), deckSlidesHash(nextSlidesJson)));
  } else {
    nextSlidesJson = null;
  }

  if (fieldDiffs.length === 0) {
    return {
      action: "update",
      status: "ok",
      saved: true,
      updated: true,
      noChanges: true,
      changedFields: [],
      fieldDiffs: [],
      deckId,
      slideCount: slideProjection(row.slidesJson).slideCount,
      ...deckWatermarkFields(row),
    };
  }

  // Waiting-period overwrite protection: any written field whose stored value
  // drifted from the proposal-frozen original refuses the whole write.
  // Production callers pass null when no frozen basis exists; missing
  // per-field evidence is likewise untrusted and fails closed rather than
  // silently overwriting a canvas edit. `undefined` remains the low-level
  // direct execution escape used by storage-semantics unit tests.
  if (input.expectedOriginals !== undefined) {
    const writtenFields = [...new Set(fieldDiffs.map((row) => row.field))];
    const missingEvidenceFields = writtenFields.filter(
      (field) => !input.expectedOriginals || !(field in input.expectedOriginals),
    );
    const driftConflictFields = input.expectedOriginals
      ? writtenFields.filter(
          (field) =>
            field in input.expectedOriginals! &&
            !currentVersionMatches(field, row, input.expectedOriginals![field] ?? null),
        )
      : [];
    const conflictFields = [...new Set([...missingEvidenceFields, ...driftConflictFields])];
    if (conflictFields.length > 0) {
      const result = staleWriteResult({ deckId, conflictFields, current: row });
      if (missingEvidenceFields.length > 0) {
        result.evidenceMissingFields = [...missingEvidenceFields];
        result.validationError =
          `The original-value evidence for ${missingEvidenceFields.join(", ")} is missing, so nothing was written. ` +
          "Read the deck again with get_deck, then propose again with fresh evidence.";
      } else {
        result.validationError =
          `The ${conflictFields.join(", ")} of this deck changed after the proposal was made, so nothing was written. ` +
          "Read the deck again with get_deck, then propose again against the current content.";
      }
      return result;
    }
  }

  // Row-level CAS: updatedAt in the where clause atomically blocks a write
  // when the row moved between our read and the update (canvas autosave,
  // archive, or a second agent write). SQLite serializes the mutation itself.
  const writeData: Record<string, unknown> = { ...details };
  if (nextSlidesJson !== null) writeData.slidesJson = nextSlidesJson;
  const updated = await db.presentationDeck.updateMany({
    where: { id: deckId, userId: input.userId, archivedAt: null, updatedAt: row.updatedAt },
    data: writeData,
  });
  if (updated.count !== 1) {
    const fresh = await db.presentationDeck.findFirst({
      where: { id: deckId, userId: input.userId },
      select: { ...DECK_ROW_SELECT, archivedAt: true },
    });
    if (!fresh || fresh.archivedAt !== null) return notFoundResult(deckId);
    return staleWriteResult({
      deckId,
      conflictFields: fieldDiffs.map((row) => row.field),
      current: fresh,
    });
  }
  const written = await db.presentationDeck.findFirst({
    where: { id: deckId, userId: input.userId },
    select: DECK_ROW_SELECT,
  });
  if (!written) return notFoundResult(deckId);
  return {
    action: "update",
    status: "ok",
    saved: true,
    updated: true,
    noChanges: false,
    deckId,
    slideCount: slideProjection(written.slidesJson).slideCount,
    changedFields: [...new Set(fieldDiffs.map((row) => row.field.split(".")[0]!))],
    fieldDiffs,
    ...deckWatermarkFields(written),
  };
}

export const DECK_WRITE_MUTABLE_FIELDS = ["title", "category", "themeId", "slidesHash"] as const;
