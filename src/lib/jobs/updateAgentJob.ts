import MarkdownIt from "markdown-it";
import type { Prisma, PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import { assertLegacyCareerWriteAllowed } from "@/lib/career/writeGuard";
import { normalizeJobUrl } from "@/lib/scraper/utils";
import { classifyDescriptionCompleteness } from "@/lib/jobs/descriptionCompleteness";
import type { DescriptionCompleteness } from "@/models/job.model";
import {
  resolveCompany,
  resolveJobTitle,
  resolveLocation,
  resolveJobSource,
  resolveJobType,
  resolveWorkplaceType,
  type ResolvedEntity,
} from "./resolve";

// Same renderer config as createJobFromNames / updateJobFromNames —
// html:false escapes raw HTML inside the stored description.
const md = new MarkdownIt({ html: false, linkify: false, breaks: true });

/**
 * Fields the agent `update_job` tool may write on a legacy Job. Only the
 * supplied fields change; application-status semantics (status/applied/
 * appliedDate) are deliberately absent — those belong to
 * `update_application_status`, never to this field-update path.
 */
export interface UpdateAgentJobInput {
  company?: string;
  jobTitle?: string;
  jobDescription?: string;
  location?: string | null;
  source?: string | null;
  jobType?: string;
  workplaceType?: string;
  // DEFECT-EDIT-CLEAR-CONSTRAINED: null means explicit clear of the deadline.
  dueDate?: Date | null;
  // DEFECT-EDIT-CLEAR-CONSTRAINED: null/empty clears the URL.
  jobUrl?: string | null;
  // DEFECT-EDIT-CLEAR-CONSTRAINED: null/empty clears the salary range.
  salaryRange?: string | null;
}

export type UpdateAgentJobOutcome =
  | {
      kind: "updated";
      jobId: string;
      changedFields: string[];
      resolutions: ResolvedEntity[];
      descriptionCompleteness: DescriptionCompleteness | null;
    }
  | { kind: "unchanged"; jobId: string }
  | { kind: "not_found"; jobId: string }
  | { kind: "archived"; jobId: string };

/**
 * Legacy-side update primitive for the agent `update_job` tool. Unlike the
 * MCP `updateJobFromNames` it is NOT gated on `createdVia` — the chat agent
 * may update any owned job it can read (UI-created rows included). The one
 * hard boundary is the archive contract (D6): a Job whose Status.value is
 * "archived" refuses the write outright rather than reviving silently.
 *
 * Runs on the supplied client, so it composes inside a caller's transaction
 * (e.g. the conversation checkpoint) exactly like createJobFromNames does.
 */
export async function updateAgentJob(
  jobId: string,
  input: UpdateAgentJobInput,
  userId: string,
  db: Prisma.TransactionClient | PrismaClient = prisma,
): Promise<UpdateAgentJobOutcome> {
  const existing = await db.job.findFirst({
    where: { id: jobId, userId },
    select: {
      id: true,
      companyId: true,
      jobTitleId: true,
      locationId: true,
      jobSourceId: true,
      jobType: true,
      workplaceType: true,
      salaryRange: true,
      dueDate: true,
      jobUrl: true,
      description: true,
      descriptionCompleteness: true,
      Status: { select: { value: true } },
    },
  });
  if (!existing) return { kind: "not_found", jobId };
  if (existing.Status.value === "archived") return { kind: "archived", jobId };

  // Validate synchronously before any async resolution starts, matching
  // updateJobFromNames — an invalid enum must not orphan in-flight promises.
  const jobTypeValue =
    input.jobType !== undefined ? resolveJobType(input.jobType) : undefined;
  const workplaceTypeValue =
    input.workplaceType !== undefined
      ? resolveWorkplaceType(input.workplaceType)
      : undefined;

  await assertLegacyCareerWriteAllowed(db);

  const [resolvedCompany, resolvedTitle, resolvedLocation, resolvedSource] =
    await Promise.all([
      input.company !== undefined
        ? resolveCompany(input.company, userId, db)
        : null,
      input.jobTitle !== undefined
        ? resolveJobTitle(input.jobTitle, userId, db)
        : null,
      input.location !== undefined && input.location !== null && input.location.trim() !== ""
        ? resolveLocation(input.location, userId, db)
        : null,
      input.source !== undefined && input.source !== null && input.source.trim() !== ""
        ? resolveJobSource(input.source, userId, db)
        : null,
    ]);

  const resolutions: ResolvedEntity[] = [
    ...(resolvedCompany ? [resolvedCompany] : []),
    ...(resolvedTitle ? [resolvedTitle] : []),
    ...(resolvedLocation ? [resolvedLocation] : []),
    ...(resolvedSource ? [resolvedSource] : []),
  ];

  const data: Record<string, unknown> = {};
  const changedFields: string[] = [];
  if (resolvedCompany && resolvedCompany.id !== existing.companyId) {
    data.companyId = resolvedCompany.id;
    changedFields.push("company");
  }
  if (resolvedTitle && resolvedTitle.id !== existing.jobTitleId) {
    data.jobTitleId = resolvedTitle.id;
    changedFields.push("jobTitle");
  }
  if (input.location !== undefined) {
    // DEFECT-EDIT-CLEAR-CONSTRAINED: null/empty-string clears locationId;
    // a name resolves through the entity registry as before.
    const nextId = resolvedLocation?.id ?? null;
    if (nextId !== existing.locationId) {
      data.locationId = nextId;
      changedFields.push("location");
    }
  }
  if (input.source !== undefined) {
    // DEFECT-EDIT-CLEAR-CONSTRAINED: null/empty-string clears jobSourceId.
    const nextId = resolvedSource?.id ?? null;
    if (nextId !== existing.jobSourceId) {
      data.jobSourceId = nextId;
      changedFields.push("source");
    }
  }
  if (jobTypeValue !== undefined && jobTypeValue !== existing.jobType) {
    data.jobType = jobTypeValue;
    changedFields.push("jobType");
  }
  if (
    workplaceTypeValue !== undefined &&
    workplaceTypeValue !== existing.workplaceType
  ) {
    data.workplaceType = workplaceTypeValue;
    changedFields.push("workplaceType");
  }
  if (input.salaryRange !== undefined) {
    // DEFECT-EDIT-CLEAR-CONSTRAINED: null/empty-string explicitly clears.
    const next = input.salaryRange === null || input.salaryRange === "" ? null : input.salaryRange;
    if (next !== existing.salaryRange) {
      data.salaryRange = next;
      changedFields.push("salaryRange");
    }
  }
  if (input.dueDate !== undefined) {
    // DEFECT-EDIT-CLEAR-CONSTRAINED: null explicitly clears the deadline.
    const nextMs = input.dueDate === null ? null : input.dueDate.getTime();
    const prevMs = existing.dueDate?.getTime() ?? null;
    if (nextMs !== prevMs) {
      data.dueDate = input.dueDate;
      changedFields.push("dueDate");
    }
  }
  if (input.jobUrl !== undefined) {
    // DEFECT-EDIT-CLEAR-CONSTRAINED: null/empty-string explicitly clears.
    const normalized =
      input.jobUrl === null || input.jobUrl.trim() === ""
        ? null
        : normalizeJobUrl(input.jobUrl);
    if (normalized !== existing.jobUrl) {
      data.jobUrl = normalized;
      changedFields.push("jobUrl");
    }
  }

  let descriptionCompleteness: DescriptionCompleteness | null =
    (existing.descriptionCompleteness as DescriptionCompleteness | null) ??
    null;
  if (input.jobDescription !== undefined) {
    const rendered = md.render(input.jobDescription);
    if (rendered !== existing.description) {
      descriptionCompleteness = classifyDescriptionCompleteness(
        input.jobDescription,
      );
      data.description = rendered;
      data.descriptionCompleteness = descriptionCompleteness;
      changedFields.push("jobDescription");
    }
  }

  if (Object.keys(data).length === 0) {
    return { kind: "unchanged", jobId };
  }

  await db.job.update({ where: { id: jobId, userId }, data });
  return {
    kind: "updated",
    jobId,
    changedFields,
    resolutions,
    descriptionCompleteness,
  };
}
