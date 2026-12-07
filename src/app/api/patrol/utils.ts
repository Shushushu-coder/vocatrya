import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { PatrolServiceError } from "@/lib/patrol/service";

export async function requirePatrolApiUser(): Promise<string | null> {
  const session = await auth();
  return session?.user?.id ?? null;
}

export function unauthorizedPatrolResponse() {
  return NextResponse.json({ success: false, message: "Not Authenticated" }, { status: 401 });
}

export function patrolApiError(error: unknown, fallback: string) {
  if (error instanceof PatrolServiceError) {
    const status = error.code === "PATROL_SOURCE_NOT_FOUND" || error.code === "PATROL_POSTING_NOT_FOUND" ? 404 : 400;
    return NextResponse.json(
      { success: false, code: error.code, message: error.message },
      { status },
    );
  }
  return NextResponse.json(
    { success: false, message: error instanceof Error && error.message ? error.message : fallback },
    { status: 500 },
  );
}

export function publicRunStart<T extends { completion?: Promise<void> }>(result: T) {
  const { completion: _completion, ...publicResult } = result;
  return publicResult;
}
