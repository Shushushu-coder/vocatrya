import type { Prisma, PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import { assertLegacyCareerWriteAllowed } from "@/lib/career/writeGuard";
import { resolveJobStatus } from "./resolve";
import type { UpdateAgentApplicationStepInput } from "@/lib/career/updateAgentApplicationStatus";

export type UpdateAgentLegacyApplicationStatusInput = {
  status?: string;
  appliedDate?: Date;
  step?: UpdateAgentApplicationStepInput;
};

export type UpdateAgentLegacyApplicationStatusOutcome =
  | {
      kind: "updated" | "unchanged";
      jobId: string;
      status: string;
      appliedDate: string | null;
    }
  | { kind: "not_found"; jobId: string }
  | { kind: "archived"; jobId: string }
  | { kind: "unavailable"; jobId: string; reason: string };

function iso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}

/**
 * Legacy application-progress write. Legacy Job has only the overall status
 * plus the first-application fact; it has no process-step timeline model, so
 * a step-bearing call is refused before any write instead of silently
 * dropping half of what the user approved. Archived rows stay read-only (D6).
 */
export async function updateAgentLegacyApplicationStatus(
  jobId: string,
  input: UpdateAgentLegacyApplicationStatusInput,
  userId: string,
  db: Prisma.TransactionClient | PrismaClient = prisma,
): Promise<UpdateAgentLegacyApplicationStatusOutcome> {
  const existing = await db.job.findFirst({
    where: { id: jobId, userId },
    select: {
      id: true,
      statusId: true,
      applied: true,
      appliedDate: true,
      Status: { select: { value: true } },
    },
  });
  if (!existing) return { kind: "not_found", jobId };
  if (existing.Status.value === "archived") return { kind: "archived", jobId };
  if (input.step) {
    return {
      kind: "unavailable",
      jobId,
      reason:
        "This installation's legacy job records have no application process-step timeline. Update the overall status without a step, or use the canonical jobs runtime for round tracking.",
    };
  }
  if (!input.status) return { kind: "unchanged", jobId, status: existing.Status.value, appliedDate: iso(existing.appliedDate) };

  await assertLegacyCareerWriteAllowed(db);
  const statusId = await resolveJobStatus(input.status, db);

  const data: Record<string, unknown> = {};
  if (statusId !== existing.statusId) data.statusId = statusId;
  if (input.status === "applied") {
    if (!existing.applied) data.applied = true;
    const nextAppliedDate = existing.appliedDate ?? input.appliedDate ?? new Date();
    if (!existing.appliedDate) data.appliedDate = nextAppliedDate;
  } else if (input.status === "interview" && !existing.applied) {
    // Mirrors the existing My Jobs status action: advancing to interview is
    // proof the job was applied, but it never invents an application date.
    data.applied = true;
  }

  if (Object.keys(data).length > 0) {
    await db.job.update({ where: { id: jobId, userId }, data });
  }

  const final = await db.job.findUniqueOrThrow({
    where: { id: jobId },
    select: {
      appliedDate: true,
      Status: { select: { value: true } },
    },
  });
  return {
    kind: Object.keys(data).length > 0 ? "updated" : "unchanged",
    jobId,
    status: final.Status.value,
    appliedDate: iso(final.appliedDate),
  };
}
