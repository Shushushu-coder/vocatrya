"use server";

import prisma from "@/lib/db";
import { handleError } from "@/lib/utils";
import type { ActionResult } from "@/models/action.model";
import { requireUser } from "./shared";
import { assertResumeV1Readable } from "@/lib/career/capabilities";
import { getResumeTargetJobCompareData } from "@/lib/career/resumeJobCompare";

export async function getResumeTargetJobCompare(jobOpportunityId: string): Promise<ActionResult> {
  try {
    const user = await requireUser();
    await assertResumeV1Readable(prisma as never);
    if (typeof jobOpportunityId !== "string" || jobOpportunityId.trim() === "") {
      throw new Error("Target job opportunity not found");
    }
    const data = await getResumeTargetJobCompareData(user.id, jobOpportunityId.trim(), prisma);
    return { success: true, data };
  } catch (error) {
    return handleError(error, "Failed to load target job comparison.");
  }
}
