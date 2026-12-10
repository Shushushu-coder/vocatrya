"use server";

import { after } from "next/server";
import { revalidatePath } from "next/cache";
import type { ActionResult } from "@/models/action.model";
import { requireUser } from "./shared";
import {
  acceptPatrolPosting,
  createPatrolSource,
  deletePatrolSource,
  dismissPatrolPosting,
  dismissPatrolPostings,
  listPatrolDashboard,
  previewPatrolKeywordTerms,
  setPatrolSourceEnabled,
  updatePatrolSource,
  PatrolServiceError,
  type CreatePatrolSourceInput,
  type UpdatePatrolSourceInput,
} from "@/lib/patrol/service";

function patrolError(error: unknown, fallback: string): { success: false; message: string; code?: string } {
  if (error instanceof PatrolServiceError) {
    return { success: false, code: error.code, message: error.message };
  }
  return {
    success: false,
    message: error instanceof Error && error.message ? error.message : fallback,
  };
}

export async function getPatrolDashboardData(): Promise<ActionResult<Awaited<ReturnType<typeof listPatrolDashboard>>>> {
  try {
    const user = await requireUser();
    return { success: true, data: await listPatrolDashboard(user.id) };
  } catch (error) {
    return patrolError(error, "Failed to load patrol dashboard");
  }
}

export async function createPatrolSourceAction(
  input: CreatePatrolSourceInput,
): Promise<ActionResult<Awaited<ReturnType<typeof createPatrolSource>>>> {
  try {
    const user = await requireUser();
    const data = await createPatrolSource(user.id, input, { afterCreate: after });
    revalidatePath("/dashboard/patrol");
    return { success: true, data };
  } catch (error) {
    return patrolError(error, "Failed to create patrol source");
  }
}

export async function updatePatrolSourceAction(
  sourceId: string,
  input: UpdatePatrolSourceInput,
): Promise<ActionResult<Awaited<ReturnType<typeof updatePatrolSource>>>> {
  try {
    const user = await requireUser();
    return { success: true, data: await updatePatrolSource(user.id, sourceId, input) };
  } catch (error) {
    return patrolError(error, "Failed to update patrol source");
  }
}

export async function deletePatrolSourceAction(
  sourceId: string,
): Promise<ActionResult<Awaited<ReturnType<typeof deletePatrolSource>>>> {
  try {
    const user = await requireUser();
    return { success: true, data: await deletePatrolSource(user.id, sourceId) };
  } catch (error) {
    return patrolError(error, "Failed to delete patrol source");
  }
}

export async function setPatrolSourceEnabledAction(
  sourceId: string,
  isEnabled: boolean,
): Promise<ActionResult<Awaited<ReturnType<typeof setPatrolSourceEnabled>>>> {
  try {
    const user = await requireUser();
    return { success: true, data: await setPatrolSourceEnabled(user.id, sourceId, isEnabled) };
  } catch (error) {
    return patrolError(error, "Failed to update patrol source");
  }
}

export async function previewPatrolKeywordExpansionAction(input: {
  seedKeywords: string[];
}): Promise<ActionResult<Awaited<ReturnType<typeof previewPatrolKeywordTerms>>>> {
  try {
    const user = await requireUser();
    return { success: true, data: await previewPatrolKeywordTerms(user.id, input) };
  } catch (error) {
    return patrolError(error, "Failed to generate patrol terms");
  }
}

export async function acceptPatrolPostingAction(
  postingId: string,
): Promise<ActionResult<Awaited<ReturnType<typeof acceptPatrolPosting>>>> {
  try {
    const user = await requireUser();
    return { success: true, data: await acceptPatrolPosting(user.id, postingId) };
  } catch (error) {
    return patrolError(error, "Failed to add posting to jobs");
  }
}

export async function dismissPatrolPostingAction(
  postingId: string,
): Promise<ActionResult<Awaited<ReturnType<typeof dismissPatrolPosting>>>> {
  try {
    const user = await requireUser();
    return { success: true, data: await dismissPatrolPosting(user.id, postingId) };
  } catch (error) {
    return patrolError(error, "Failed to dismiss posting");
  }
}

export async function dismissPatrolPostingsAction(input: {
  sourceId?: string;
  postingIds?: string[];
}): Promise<ActionResult<Awaited<ReturnType<typeof dismissPatrolPostings>>>> {
  try {
    const user = await requireUser();
    return { success: true, data: await dismissPatrolPostings(user.id, input) };
  } catch (error) {
    return patrolError(error, "Failed to dismiss postings");
  }
}
