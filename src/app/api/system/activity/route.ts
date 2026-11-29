import { auth } from "@/auth";
import { NextResponse } from "next/server";
import prisma from "@/lib/db";
import { ACTIVE_TASK_STATUSES } from "@/lib/harness/types";

// Read-only activity snapshot for the desktop self-update flow: before the
// verified installer takes over, the UI asks whether an AI stream, a running
// HarnessTask, or a tracked write is still in flight so the user can wait or
// explicitly confirm the restart.
export async function GET() {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }
  const userId = session.user.id;
  const now = new Date();

  const [activeConversations, activeTasks] = await Promise.all([
    // A leased conversation row means a chat stream still owns it; expired
    // leases are stale crash residue, not live work.
    prisma.chatConversation.count({
      where: {
        userId,
        activeRequestId: { not: null },
        activeRequestExpiresAt: { gt: now },
      },
    }),
    prisma.harnessTask.count({
      where: {
        userId,
        status: { in: [...ACTIVE_TASK_STATUSES] },
      },
    }),
  ]);

  return NextResponse.json(
    {
      activeConversations,
      activeTasks,
      busy: activeConversations + activeTasks > 0,
    },
    { status: 200 },
  );
}
