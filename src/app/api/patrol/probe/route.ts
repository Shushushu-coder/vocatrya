import { NextRequest, NextResponse } from "next/server";
import { probePatrolSite, PatrolServiceError } from "@/lib/patrol/service";
import { requirePatrolApiUser, unauthorizedPatrolResponse } from "../utils";

export async function POST(req: NextRequest) {
  const userId = await requirePatrolApiUser();
  if (!userId) return unauthorizedPatrolResponse();
  try {
    const body = await req.json().catch(() => ({}));
    const url = typeof body.url === "string" ? body.url : "";
    const result = await probePatrolSite({ url });
    return NextResponse.json({ success: true, data: result });
  } catch (error) {
    if (error instanceof PatrolServiceError) {
      return NextResponse.json({ success: false, code: error.code, message: error.message });
    }
    return NextResponse.json({ success: false, code: "PATROL_PROBE_FAILED", message: "Could not probe this page" });
  }
}
