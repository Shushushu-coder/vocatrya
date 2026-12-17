"use server";

import { revalidatePath } from "next/cache";
import { ZodError } from "zod";
import type { ActionResult } from "@/models/action.model";
import {
  DeckServiceError,
  createPresentationDeck,
  deletePresentationDeck,
  duplicatePresentationDeck,
  getPresentationDeck,
  savePresentationDeckSlides,
  setPresentationDeckArchived,
  setPresentationDeckPinned,
  updatePresentationDeckDetails,
} from "@/lib/decks/service";
import type { CreateDeckInput, UpdateDeckDetailsInput } from "@/lib/decks/types";
import { getServerI18n } from "@/i18n/server";
import { requireUser } from "./shared";

function deckError(error: unknown, fallback: string): { success: false; message: string; code?: string } {
  if (error instanceof DeckServiceError) {
    return { success: false, code: error.code, message: error.message };
  }
  if (error instanceof ZodError) {
    return { success: false, code: "DECK_INPUT_INVALID", message: "Invalid presentation deck input." };
  }
  return {
    success: false,
    message: error instanceof Error && error.message ? error.message : fallback,
  };
}

function revalidateDeckPaths(deckId?: string): void {
  revalidatePath("/dashboard/extensions/decks");
  if (deckId) revalidatePath(`/dashboard/extensions/decks/${deckId}`);
}

export async function createDeckAction(
  input: CreateDeckInput,
): Promise<ActionResult<Awaited<ReturnType<typeof createPresentationDeck>>>> {
  try {
    const user = await requireUser();
    const data = await createPresentationDeck(user.id, input);
    revalidateDeckPaths(data.id);
    return { success: true, data };
  } catch (error) {
    return deckError(error, "Failed to create presentation deck");
  }
}

export async function updateDeckDetailsAction(
  deckId: string,
  input: UpdateDeckDetailsInput,
): Promise<ActionResult<Awaited<ReturnType<typeof updatePresentationDeckDetails>>>> {
  try {
    const user = await requireUser();
    const data = await updatePresentationDeckDetails(user.id, deckId, input);
    revalidateDeckPaths(deckId);
    return { success: true, data };
  } catch (error) {
    return deckError(error, "Failed to update presentation deck");
  }
}

export async function saveDeckSlidesAction(
  deckId: string,
  slides: unknown,
): Promise<ActionResult<Awaited<ReturnType<typeof savePresentationDeckSlides>>>> {
  try {
    const user = await requireUser();
    const data = await savePresentationDeckSlides(user.id, deckId, slides);
    revalidateDeckPaths(deckId);
    return { success: true, data };
  } catch (error) {
    return deckError(error, "Failed to save presentation deck slides");
  }
}

export async function duplicateDeckAction(
  deckId: string,
): Promise<ActionResult<Awaited<ReturnType<typeof duplicatePresentationDeck>>>> {
  try {
    const user = await requireUser();
    const { t } = await getServerI18n();
    const data = await duplicatePresentationDeck(user.id, deckId, t("decks.copySuffix"));
    revalidateDeckPaths(data.id);
    return { success: true, data };
  } catch (error) {
    return deckError(error, "Failed to duplicate presentation deck");
  }
}

export async function setDeckPinnedAction(
  deckId: string,
  pinned: boolean,
): Promise<ActionResult<Awaited<ReturnType<typeof setPresentationDeckPinned>>>> {
  try {
    const user = await requireUser();
    const data = await setPresentationDeckPinned(user.id, deckId, pinned);
    revalidateDeckPaths(deckId);
    return { success: true, data };
  } catch (error) {
    return deckError(error, "Failed to update presentation deck pin state");
  }
}

export async function setDeckArchivedAction(
  deckId: string,
  archived: boolean,
): Promise<ActionResult<Awaited<ReturnType<typeof setPresentationDeckArchived>>>> {
  try {
    const user = await requireUser();
    const data = await setPresentationDeckArchived(user.id, deckId, archived);
    revalidateDeckPaths(deckId);
    return { success: true, data };
  } catch (error) {
    return deckError(error, "Failed to update presentation deck archive state");
  }
}

export async function deleteDeckAction(
  deckId: string,
): Promise<ActionResult<{ deleted: true }>> {
  try {
    const user = await requireUser();
    await deletePresentationDeck(user.id, deckId);
    revalidateDeckPaths(deckId);
    return { success: true, data: { deleted: true } };
  } catch (error) {
    return deckError(error, "Failed to delete presentation deck");
  }
}


// DECK-STUDIO-S3: read-back for the same-window agent-write refresh. The
// editor only calls this after the decks-changed broadcast proves a persisted
// write landed; the dirty-guard lives in the client, never here.
export async function getDeckSnapshotAction(
  deckId: string,
): Promise<ActionResult<Awaited<ReturnType<typeof getPresentationDeck>>>> {
  try {
    const user = await requireUser();
    const data = await getPresentationDeck(user.id, deckId);
    return { success: true, data };
  } catch (error) {
    return deckError(error, "Failed to read presentation deck");
  }
}
