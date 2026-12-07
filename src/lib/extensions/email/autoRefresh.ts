import "server-only";

/**
 * EXT-EMAIL controlled automatic refresh. This is an in-process chained timer
 * owned by the running Next/Electron app: it never installs a service, never
 * wakes the OS, and has no independent background process. Users opt in per
 * connection; each due connection still passes through the existing per-
 * connection single-flight sync lock.
 */
import type { PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import { syncEmailConnection } from "./sync";
import {
  EMAIL_AUTO_REFRESH_POLICY,
  EMAIL_ERROR,
  EmailError,
  emailAutoRefreshDelayMs,
} from "./types";

type Db = Pick<PrismaClient, "emailConnection" | "emailSyncState" | "emailMessageScan" | "emailIntakeProposal" | "jobOpportunity">;

let timer: NodeJS.Timeout | null = null;
let ticking = false;

function scheduleNextTick(): void {
  timer?.unref();
  timer = setTimeout(() => {
    void runEmailAutoRefreshTick().finally(scheduleNextTick);
  }, EMAIL_AUTO_REFRESH_POLICY.TICK_MS);
  timer.unref();
}

export function startEmailAutoRefreshScheduler(): void {
  if (timer) return;
  scheduleNextTick();
}

/** Test hook for isolating the process-local scheduler. */
export function stopEmailAutoRefreshScheduler(): void {
  if (timer) clearTimeout(timer);
  timer = null;
}

export async function runEmailAutoRefreshTick(
  now = new Date(),
  db: Db = prisma,
): Promise<{ due: number; attempted: number; skippedInFlight: number; errors: number }> {
  if (ticking) return { due: 0, attempted: 0, skippedInFlight: 0, errors: 0 };
  ticking = true;
  try {
    const dueRows = await db.emailConnection.findMany({
      where: {
        status: "CONNECTED",
        autoRefreshEnabled: true,
        nextAutoRefreshAt: { lte: now },
      },
      orderBy: { nextAutoRefreshAt: "asc" },
      take: 10,
      select: { id: true, userId: true },
    });
    let attempted = 0;
    let skippedInFlight = 0;
    let errors = 0;
    for (const row of dueRows) {
      try {
        attempted++;
        await syncEmailConnection({
          userId: row.userId,
          connectionId: row.id,
          db,
        });
      } catch (error) {
        if (error instanceof EmailError && error.code === EMAIL_ERROR.SYNC_IN_PROGRESS) {
          // A manual or already-running automatic round owns the connection.
          // Its successful completion writes the next jittered due time.
          skippedInFlight++;
          continue;
        }
        errors++;
        // Auth/sync failure already updated lastError inside sync when possible.
        // Move the schedule forward regardless so one failing account cannot
        // monopolize every minute tick; jitter keeps fleets from synchronizing.
        await db.emailConnection.updateMany({
          where: { id: row.id, autoRefreshEnabled: true },
          data: { nextAutoRefreshAt: new Date(Date.now() + emailAutoRefreshDelayMs()) },
        });
      }
    }
    return { due: dueRows.length, attempted, skippedInFlight, errors };
  } finally {
    ticking = false;
  }
}
