import { NextResponse } from "next/server";
import { countUnreadPatrolPostings } from "@/lib/patrol/service";
import { patrolApiError, requirePatrolApiUser, unauthorizedPatrolResponse } from "../utils";

export async function GET() {
  const userId = await requirePatrolApiUser();
  if (!userId) return unauthorizedPatrolResponse();
  try {
    return NextResponse.json({ success: true, count: await countUnreadPatrolPostings(userId) });
  } catch (error) {
    return patrolApiError(error, "Failed to count patrol postings");
  }
}
