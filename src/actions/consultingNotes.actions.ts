"use server";

import { revalidatePath } from "next/cache";
import { ZodError } from "zod";
import type { ActionResult } from "@/models/action.model";
import {
  ConsultingNotesServiceError,
  createCareerConsultingNote,
  setCareerConsultingNoteArchived,
  setCareerConsultingNotePinned,
  updateCareerConsultingNote,
} from "@/lib/consultingNotes/service";
import type {
  CareerConsultingNoteDTO,
  UpsertCareerConsultingNoteInput,
} from "@/lib/consultingNotes/types";
import { requireUser } from "./shared";

const NOTES_PATH = "/dashboard/extensions/consulting-notes";

function noteError(
  error: unknown,
  fallback: string,
): { success: false; message: string; code?: string } {
  if (error instanceof ConsultingNotesServiceError) {
    return { success: false, code: error.code, message: error.message };
  }
  if (error instanceof ZodError) {
    return {
      success: false,
      code: "NOTE_INPUT_INVALID",
      message: "Invalid consulting note input.",
    };
  }
  return {
    success: false,
    message: error instanceof Error && error.message ? error.message : fallback,
  };
}

export async function createConsultingNoteAction(
  input: UpsertCareerConsultingNoteInput,
): Promise<ActionResult<CareerConsultingNoteDTO>> {
  try {
    const user = await requireUser();
    const data = await createCareerConsultingNote(user.id, input);
    revalidatePath(NOTES_PATH);
    return { success: true, data };
  } catch (error) {
    return noteError(error, "Failed to create consulting note");
  }
}

export async function updateConsultingNoteAction(
  noteId: string,
  input: UpsertCareerConsultingNoteInput,
): Promise<ActionResult<CareerConsultingNoteDTO>> {
  try {
    const user = await requireUser();
    const data = await updateCareerConsultingNote(user.id, noteId, input);
    revalidatePath(NOTES_PATH);
    return { success: true, data };
  } catch (error) {
    return noteError(error, "Failed to update consulting note");
  }
}

export async function setConsultingNotePinnedAction(
  noteId: string,
  pinned: boolean,
): Promise<ActionResult<CareerConsultingNoteDTO>> {
  try {
    const user = await requireUser();
    const data = await setCareerConsultingNotePinned(user.id, noteId, pinned);
    revalidatePath(NOTES_PATH);
    return { success: true, data };
  } catch (error) {
    return noteError(error, "Failed to update consulting note pin state");
  }
}

export async function setConsultingNoteArchivedAction(
  noteId: string,
  archived: boolean,
): Promise<ActionResult<CareerConsultingNoteDTO>> {
  try {
    const user = await requireUser();
    const data = await setCareerConsultingNoteArchived(user.id, noteId, archived);
    revalidatePath(NOTES_PATH);
    return { success: true, data };
  } catch (error) {
    return noteError(error, "Failed to update consulting note archive state");
  }
}
