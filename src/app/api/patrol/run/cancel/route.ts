import { NextResponse } from "next/server";
import { cancelActivePatrolRun } from "@/lib/patrol/service";
import { requirePatrolApiUser, unauthorizedPatrolResponse } from "../../utils";

export async function POST() {
  const userId = await requirePatrolApiUser();
  if (!userId) return unauthorizedPatrolResponse();
  const result = cancelActivePatrolRun(userId);
  return NextResponse.json({ success: true, ...result });
}
