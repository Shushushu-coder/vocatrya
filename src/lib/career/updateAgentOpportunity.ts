import type { Prisma } from "@prisma/client";
import prisma from "@/lib/db";
import { normalizeJobUrl } from "@/lib/scraper/utils";
import {
  resolveCompany,
  resolveJobSource,
  resolveJobTitle,
  resolveJobType,
  resolveLocation,
  resolveWorkplaceType,
  type ResolvedEntity,
} from "@/lib/jobs/resolve";
import { sha256Utf8 } from "./hash";
import { syncJdVersion } from "./jobOpportunityAdapter";
import { normalizeOptionalText, OpportunityService } from "./opportunityService";

/**
 * Fields the agent `update_job` tool may write on a canonical JobOpportunity.
 * Only the supplied fields change; application-status semantics are absent —
 * they belong to `update_application_status` (attempt stage/outcome + steps).
 */
export type UpdateAgentOpportunityInput = {
  company?: string;
  jobTitle?: string;
  jobDescription?: string;
  location?: string | null;
  source?: string | null;
  jobType?: string;
  workplaceType?: string;
  dueDate?: Date | null;
  /** Day-level deadline "YYYY-MM-DD" — mutually exclusive with dueDate.
   * Null (or empty string, normalized upstream) explicitly clears the triple. */
  deadlineOn?: string | null;
  jobUrl?: string | null;
  salaryRange?: string | null;
};

export type UpdateAgentOpportunityOutcome =
  | {
      kind: "updated";
      jobOpportunityId: string;
      company: string;
      title: string;
      changedFields: string[];
      resolutions: ResolvedEntity[];
    }
  | { kind: "unchanged"; jobOpportunityId: string; company: string; title: string }
  | { kind: "not_found"; jobOpportunityId: string }
  | { kind: "archived"; jobOpportunityId: string };

/**
 * Canonical Agent update — the write-side sibling of createAgentOpportunity.
 * Name fields go through the same resolvers My Jobs uses; the safe-field
 * update and a JD-version append commit inside the caller's transaction.
 *
 * The archive contract is a hard boundary (D6): an archived opportunity
 * refuses the write rather than reviving silently. updateSafe additionally
 * throws OPPORTUNITY_ARCHIVED on a race — the caller maps it to the same
 * "archived" outcome.
 */
export async function updateAgentOpportunity(
  jobOpportunityId: string,
  input: UpdateAgentOpportunityInput,
  userId: string,
): Promise<UpdateAgentOpportunityOutcome> {
  return prisma.$transaction((tx) =>
    updateAgentOpportunityInTransaction(tx, jobOpportunityId, input, userId),
  );
}

export async function updateAgentOpportunityInTransaction(
  db: Prisma.TransactionClient,
  jobOpportunityId: string,
  input: UpdateAgentOpportunityInput,
  userId: string,
): Promise<UpdateAgentOpportunityOutcome> {
  const opportunity = await db.jobOpportunity.findFirst({
    where: { id: jobOpportunityId, userId },
    select: {
      id: true,
      companyId: true,
      title: true,
      locationText: true,
      employmentType: true,
      workplaceType: true,
      sourceLabel: true,
      sourceUrl: true,
      deadline: true,
      deadlineOn: true,
      salaryText: true,
      archivedAt: true,
      company: { select: { label: true } },
      currentJdVersion: { select: { contentHash: true } },
    },
  });
  if (!opportunity) return { kind: "not_found", jobOpportunityId };
  if (opportunity.archivedAt !== null) {
    return { kind: "archived", jobOpportunityId };
  }

  const companyName = input.company?.trim() || null;
  const titleName = input.jobTitle?.trim() || null;
  const locationName = input.location?.trim() || null;
  const sourceName = input.source?.trim() || null;
  const employmentType =
    input.jobType !== undefined ? resolveJobType(input.jobType) : undefined;
  const workplaceType =
    input.workplaceType !== undefined
      ? resolveWorkplaceType(input.workplaceType)
      : undefined;

  const [resolvedCompany, resolvedTitle, resolvedLocation, resolvedSource] =
    await Promise.all([
      companyName ? resolveCompany(companyName, userId, db) : null,
      titleName ? resolveJobTitle(titleName, userId, db) : null,
      locationName ? resolveLocation(locationName, userId, db) : null,
      sourceName ? resolveJobSource(sourceName, userId, db) : null,
    ]);

  const resolutions: ResolvedEntity[] = [
    ...(resolvedCompany ? [resolvedCompany] : []),
    ...(resolvedTitle ? [resolvedTitle] : []),
    ...(resolvedLocation ? [resolvedLocation] : []),
    ...(resolvedSource ? [resolvedSource] : []),
  ];

  const safeFields: Parameters<OpportunityService["updateSafe"]>[1] = {};
  const changedFields: string[] = [];

  if (resolvedCompany && resolvedCompany.id !== opportunity.companyId) {
    safeFields.companyId = resolvedCompany.id;
    changedFields.push("company");
  }
  if (resolvedTitle && resolvedTitle.label !== opportunity.title) {
    safeFields.title = resolvedTitle.label;
    changedFields.push("jobTitle");
  }
  if (locationName !== null || input.location !== undefined) {
    // DEFECT-EDIT-CLEAR-CONSTRAINED: empty string input.location is
    // normalized to null by the parse schema, then locationName is null here,
    // so this branch explicitly clears locationText on canonical jobs.
    const next = resolvedLocation?.label ?? null;
    if (next !== opportunity.locationText) {
      safeFields.locationText = next;
      changedFields.push("location");
    }
  }
  if (input.source !== undefined) {
    // DEFECT-EDIT-CLEAR-CONSTRAINED: null input.source clears sourceLabel.
    const next = resolvedSource?.label ?? null;
    if (next !== opportunity.sourceLabel) {
      safeFields.sourceLabel = next;
      changedFields.push("source");
    }
  }
  if (
    employmentType !== undefined &&
    employmentType !== opportunity.employmentType
  ) {
    safeFields.employmentType = employmentType;
    changedFields.push("jobType");
  }
  if (
    workplaceType !== undefined &&
    workplaceType !== opportunity.workplaceType
  ) {
    safeFields.workplaceType = workplaceType;
    changedFields.push("workplaceType");
  }
  if (input.jobUrl !== undefined) {
    // DEFECT-EDIT-CLEAR-CONSTRAINED: null/"" clears the URL instead of
    // feeding a bogus value into normalizeJobUrl.
    const next =
      input.jobUrl === null || input.jobUrl.trim() === ""
        ? null
        : normalizeJobUrl(input.jobUrl);
    if (next !== opportunity.sourceUrl) {
      safeFields.sourceUrl = next;
      changedFields.push("jobUrl");
    }
  }
  if (input.salaryRange !== undefined) {
    // DEFECT-EDIT-CLEAR-CONSTRAINED: null/"" explicitly clears salaryText.
    const next =
      input.salaryRange === null || input.salaryRange === ""
        ? null
        : normalizeOptionalText(input.salaryRange) ?? null;
    if (next !== opportunity.salaryText) {
      safeFields.salaryText = next;
      changedFields.push("salaryRange");
    }
  }
  // updateSafe treats a defined deadlineOn as the whole deadline write — the
  // instant carrier is only sent when the calendar-day carrier is absent.
  // DEFECT-EDIT-CLEAR-CONSTRAINED: null/empty string explicitly clears the
  // whole deadline triple (deadlineOn + deadlinePrecision + deadline).
  if (input.deadlineOn !== undefined) {
    const on = input.deadlineOn === "" ? null : input.deadlineOn;
    if (on !== opportunity.deadlineOn) {
      safeFields.deadlineOn = on;
      changedFields.push("deadlineOn");
    }
  } else if (input.dueDate !== undefined) {
    const next = input.dueDate ?? null;
    if (next?.getTime() !== opportunity.deadline?.getTime()) {
      safeFields.deadline = next;
      changedFields.push("dueDate");
    }
  }

  // syncJdVersion dedupes on the content hash, so a re-sent description costs
  // one lookup and zero version rows. Report it as changed only when the
  // hash actually differs.
  const rawDescription =
    typeof input.jobDescription === "string" && input.jobDescription.trim()
      ? input.jobDescription
      : null;
  const descriptionChanged =
    rawDescription !== null &&
    sha256Utf8(rawDescription) !==
      opportunity.currentJdVersion?.contentHash;

  if (Object.keys(safeFields).length === 0 && !descriptionChanged) {
    return {
      kind: "unchanged",
      jobOpportunityId,
      company: opportunity.company.label,
      title: opportunity.title,
    };
  }

  const opportunities = new OpportunityService(db, userId);
  if (Object.keys(safeFields).length > 0) {
    await opportunities.updateSafe(jobOpportunityId, safeFields);
  }
  if (rawDescription) {
    await syncJdVersion(
      db,
      jobOpportunityId,
      rawDescription,
      safeFields.sourceUrl !== undefined
        ? (safeFields.sourceUrl as string | null)
        : opportunity.sourceUrl,
      "PLAIN_TEXT",
    );
    changedFields.push("jobDescription");
  }

  const companyLabel = resolvedCompany?.label ?? opportunity.company.label;
  const titleLabel = resolvedTitle?.label ?? opportunity.title;
  return {
    kind: "updated",
    jobOpportunityId,
    company: companyLabel,
    title: titleLabel,
    changedFields,
    resolutions,
  };
}
