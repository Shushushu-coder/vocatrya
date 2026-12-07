import { NextRequest, NextResponse } from "next/server";
import { getPatrolRunSnapshot, startManualPatrolRun } from "@/lib/patrol/service";
import { patrolApiError, publicRunStart, requirePatrolApiUser, unauthorizedPatrolResponse } from "../utils";

export async function GET() {
  const userId = await requirePatrolApiUser();
  if (!userId) return unauthorizedPatrolResponse();
  return NextResponse.json({ success: true, run: getPatrolRunSnapshot(userId) });
}

export async function POST(req: NextRequest) {
  const userId = await requirePatrolApiUser();
  if (!userId) return unauthorizedPatrolResponse();
  try {
    const body = await req.json().catch(() => ({}));
    const sourceId = typeof body.sourceId === "string" && body.sourceId.trim() ? body.sourceId : undefined;
    const result = await startManualPatrolRun(userId, { sourceId });
    if (result.reason === "COOLDOWN") {
      return NextResponse.json(
        { success: false, code: "PATROL_REFRESH_COOLDOWN", ...publicRunStart(result) },
        { status: 429 },
      );
    }
    return NextResponse.json({ success: true, ...publicRunStart(result) });
  } catch (error) {
    return patrolApiError(error, "Failed to start patrol run");
  }
}
