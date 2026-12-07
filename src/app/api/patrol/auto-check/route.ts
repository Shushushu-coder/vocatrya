import { NextResponse } from "next/server";
import { runAutoPatrolCheck } from "@/lib/patrol/service";
import { patrolApiError, publicRunStart, requirePatrolApiUser, unauthorizedPatrolResponse } from "../utils";

export async function POST() {
  const userId = await requirePatrolApiUser();
  if (!userId) return unauthorizedPatrolResponse();
  try {
    const result = await runAutoPatrolCheck(userId);
    return NextResponse.json({ success: true, ...publicRunStart(result) });
  } catch (error) {
    return patrolApiError(error, "Failed to run automatic patrol check");
  }
}
