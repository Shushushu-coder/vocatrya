"use server";

import { revalidatePath } from "next/cache";
import { ZodError } from "zod";
import type { ActionResult } from "@/models/action.model";
import { AIBusinessError } from "@/lib/ai/connections";
import {
  createDeckFromAiDraft,
  generateDeckAiDraft,
} from "@/lib/decks/ai";
import type {
  CreateDeckFromAiDraftInput,
  DeckAiDraftOutcome,
  DeckAiSourceInput,
} from "@/lib/decks/aiDraft";
import { DeckServiceError } from "@/lib/decks/service";
import { DeckSourceError } from "@/lib/decks/source";
import type { PresentationDeckDTO } from "@/lib/decks/types";
import { requireUser } from "./shared";

function deckAiError(
  error: unknown,
  fallback: string,
): { success: false; message: string; code?: string } {
  if (
    error instanceof AIBusinessError ||
    error instanceof DeckServiceError ||
    error instanceof DeckSourceError
  ) {
    return { success: false, code: error.code, message: error.message };
  }
  if (error instanceof ZodError) {
    return {
      success: false,
      code: "DECK_CONTENT_INVALID",
      message: "The AI deck draft is invalid.",
    };
  }
  return {
    success: false,
    message: error instanceof Error && error.message ? error.message : fallback,
  };
}

export async function generateDeckAiDraftAction(input: {
  source: DeckAiSourceInput;
}): Promise<ActionResult<DeckAiDraftOutcome>> {
  try {
    const user = await requireUser();
    const outcome = await generateDeckAiDraft({
      userId: user.id,
      source: input?.source,
    });
    return { success: true, data: outcome };
  } catch (error) {
    return deckAiError(error, "Failed to generate the deck draft.");
  }
}

export async function createDeckFromAiDraftAction(
  input: CreateDeckFromAiDraftInput,
): Promise<ActionResult<PresentationDeckDTO>> {
  try {
    const user = await requireUser();
    const deck = await createDeckFromAiDraft(user.id, input);
    revalidatePath("/dashboard/extensions/decks");
    revalidatePath(`/dashboard/extensions/decks/${deck.id}`);
    return { success: true, data: deck };
  } catch (error) {
    return deckAiError(error, "Failed to create the deck from the AI draft.");
  }
}
