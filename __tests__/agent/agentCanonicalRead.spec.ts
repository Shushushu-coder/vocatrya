// @vitest-environment node
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import {
  AB_MIGRATION_STATUS,
  AB_ROLLOUT_SCOPE_ENV,
  AB_RUNTIME_FEATURE_ENV,
  activateFreshAbNative,
  writeInstanceMigrationState,
} from "@/lib/career";
import { createOpportunityFromJobForm } from "@/lib/career/jobOpportunityAdapter";
import { preprocessText } from "@/lib/ai/tools/preprocessing";
import {
  makeTestDbUrl,
  pushSchema,
  resetDisposableDb,
  seedAccount,
} from "../helpers/backupTestDb";

const ctx = makeTestDbUrl();
process.env.DATABASE_URL = ctx.url;
delete process.env[AB_RUNTIME_FEATURE_ENV];
delete process.env[AB_ROLLOUT_SCOPE_ENV];

type JobRead = typeof import("@/lib/agent/canonicalJobRead");
type ResumeRead = typeof import("@/lib/agent/resumeLookup");
type JobWrite = typeof import("@/lib/agent/jobLookup");
type ContextServer = typeof import("@/lib/agent/conversationContext.server");

let appPrisma: PrismaClient;
let jobs: JobRead;
let resumes: ResumeRead;
let legacyJobs: JobWrite;
let server: ContextServer;
let userId: string;
let otherUserId: string;

beforeAll(async () => {
  pushSchema(ctx.url);
  const dbMod = await import("@/lib/db");
  appPrisma = dbMod.default;
  jobs = await import("@/lib/agent/canonicalJobRead");
  resumes = await import("@/lib/agent/resumeLookup");
  legacyJobs = await import("@/lib/agent/jobLookup");
  server = await import("@/lib/agent/conversationContext.server");
}, 120_000);

afterAll(async () => {
  await appPrisma?.$disconnect();
  try {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  } catch {
    // Windows EPERM on temp cleanup is a known flake.
  }
});

beforeEach(async () => {
  delete process.env[AB_RUNTIME_FEATURE_ENV];
  delete process.env[AB_ROLLOUT_SCOPE_ENV];
  await resetDisposableDb(appPrisma);
  userId = await seedAccount(appPrisma, `agent-read-${Date.now()}@example.com`);
  otherUserId = await seedAccount(
    appPrisma,
    `agent-read-other-${Date.now()}@example.com`,
  );
});

function enable(scope: "full" | "resume_v1" | "none") {
  if (scope === "none") return;
  process.env[AB_RUNTIME_FEATURE_ENV] = "true";
  process.env[AB_ROLLOUT_SCOPE_ENV] = scope;
}

async function createLegacyJob(
  ownerId: string,
  label: string,
  company: string,
  options: {
    statusValue?: string;
    createdAt?: Date;
    description?: string;
    applied?: boolean;
  } = {},
) {
  const status = await appPrisma.jobStatus.findFirstOrThrow({
    where: { value: options.statusValue ?? "draft" },
  });
  const title = await appPrisma.jobTitle.create({
    data: { label, value: `${label}-${randomUUID()}`, createdBy: ownerId },
  });
  const companyRow = await appPrisma.company.create({
    data: { label: company, value: `${company}-${randomUUID()}`, createdBy: ownerId },
  });
  return appPrisma.job.create({
    data: {
      userId: ownerId,
      description: options.description ?? `${label} description that is long enough to read`,
      jobType: "FT",
      createdAt: options.createdAt ?? new Date(),
      applied: options.applied ?? false,
      statusId: status.id,
      jobTitleId: title.id,
      companyId: companyRow.id,
    },
  });
}

async function createOpportunity(ownerId: string, description: string) {
  const company = await appPrisma.company.create({
    data: { label: "Acme", value: `acme-${randomUUID()}`, createdBy: ownerId },
  });
  const title = await appPrisma.jobTitle.create({
    data: { label: "Engineer", value: `eng-${randomUUID()}`, createdBy: ownerId },
  });
  const location = await appPrisma.location.create({
    data: { label: "Remote", value: `remote-${randomUUID()}`, createdBy: ownerId },
  });
  const source = await appPrisma.jobSource.findFirstOrThrow({ where: { createdBy: ownerId } });
  const status = await appPrisma.jobStatus.findFirstOrThrow({ where: { value: "draft" } });
  return createOpportunityFromJobForm(
    appPrisma,
    ownerId,
    {
      title: title.id,
      company: company.id,
      location: location.id,
      type: "FT",
      source: source.id,
      status: status.id,
      dueDate: new Date(),
      jobDescription: description,
      applied: false,
    },
  );
}

async function createLegacyResume(ownerId: string, title: string) {
  const profile = await appPrisma.profile.create({ data: { userId: ownerId } });
  return appPrisma.resume.create({ data: { profileId: profile.id, title } });
}

async function createVariant(
  ownerId: string,
  name: string,
  currentMarker: string,
  otherMarker: string,
) {
  const variant = await appPrisma.resumeVariant.create({
    data: { userId: ownerId, name },
  });
  const older = await appPrisma.resumeVariantVersion.create({
    data: { resumeVariantId: variant.id, versionNumber: 1, status: "DRAFT" },
  });
  const newer = await appPrisma.resumeVariantVersion.create({
    data: { resumeVariantId: variant.id, versionNumber: 2, status: "DRAFT" },
  });
  await addExpression(older.id, currentMarker);
  await addExpression(newer.id, otherMarker);
  await appPrisma.resumeVariant.update({
    where: { id: variant.id },
    data: { currentVersionId: older.id },
  });
  return { variant, currentVersionId: older.id };
}

async function addExpression(versionId: string, content: string) {
  const section = await appPrisma.resumeVariantSection.create({
    data: { resumeVariantVersionId: versionId, title: "Experience", sortOrder: 0 },
  });
  const item = await appPrisma.resumeVariantSectionItem.create({
    data: {
      resumeVariantSectionId: section.id,
      itemKind: "CUSTOM",
      sortOrder: 0,
    },
  });
  await appPrisma.resumeExpression.create({
    data: {
      resumeVariantSectionItemId: item.id,
      kind: "BULLET",
      content,
      sortOrder: 0,
    },
  });
}

const LONG = `${"Built production services and wrote design notes. ".repeat(8)}`;

describe("agent canonical job reads", () => {
  it("lists and gets a legacy job, and hides another user's job", async () => {
    const job = await createLegacyJob(userId, "Legacy Title", "Legacy Co");
    await createLegacyJob(otherUserId, "Other Title", "Other Co");

    const listed = await jobs.listJobsForAgent(userId);
    expect(listed.status).toBe("ok");
    if (listed.status !== "ok") return;
    expect(listed.jobs.map((row) => row.id)).toEqual([job.id]);
    expect(listed.jobs[0]).toMatchObject({
      title: "Legacy Title",
      company: "Legacy Co",
    });

    const loaded = await jobs.getJobForAgent(userId, job.id);
    expect(loaded.status).toBe("ok");
    if (loaded.status === "ok") {
      expect(loaded.job.id).toBe(job.id);
      expect(loaded.job.jobDescription).toContain("Legacy Title description");
    }
    expect(await jobs.getJobForAgent(userId, randomUUID())).toEqual({ status: "no_job" });
    expect((await jobs.listJobsForAgent(otherUserId)).status).toBe("ok");
    const other = await jobs.listJobsForAgent(userId);
    expect(other.status === "ok" && other.jobs.some((row) => row.company === "Other Co")).toBe(false);
  });

  it("returns an empty list when the caller has no jobs", async () => {
    const listed = await jobs.listJobsForAgent(userId);
    expect(listed).toMatchObject({ status: "ok", jobs: [], total: 0, truncated: false });
  });

  it("reads the A+B opportunity My Jobs can see, including from page context", async () => {
    enable("full");
    await activateFreshAbNative(appPrisma);
    const opportunity = await createOpportunity(userId, "Canonical posting for the agent");
    const page = await server.resolvePageContextItems(userId, { jobId: opportunity.id });
    expect(page.items[0]?.entityId).toBe(opportunity.id);

    const listed = await jobs.listJobsForAgent(userId);
    expect(listed.status).toBe("ok");
    if (listed.status !== "ok") return;
    expect(listed.jobs.map((row) => row.id)).toEqual([opportunity.id]);

    const loaded = await jobs.getJobForAgent(userId, listed.jobs[0].id);
    expect(loaded.status).toBe("ok");
    if (loaded.status === "ok") {
      expect(loaded.job.id).toBe(page.items[0].entityId);
      expect(loaded.job.jobDescription).toContain("Canonical posting");
      expect(loaded.job).not.toHaveProperty("abCompat");
    }
    expect(await legacyJobs.resolveJobForAgent(userId, opportunity.id)).toEqual({
      status: "no_job",
    });
    expect(await jobs.getJobForAgent(otherUserId, opportunity.id)).toEqual({ status: "no_job" });
  });

  it("reads opportunities when fresh A+B is explicitly disabled", async () => {
    enable("full");
    await activateFreshAbNative(appPrisma);
    const opportunity = await createOpportunity(userId, "Ready disabled posting");
    process.env[AB_RUNTIME_FEATURE_ENV] = "false";
    delete process.env[AB_ROLLOUT_SCOPE_ENV];
    const listed = await jobs.listJobsForAgent(userId);
    expect(listed.status).toBe("ok");
    if (listed.status !== "ok") return;
    expect(listed.jobs.map((row) => row.id)).toEqual([opportunity.id]);
    expect(await jobs.getJobForAgent(userId, randomUUID())).toEqual({ status: "no_job" });
  });

  it("does not read legacy jobs for a fresh resume_v1 database", async () => {
    enable("full");
    await activateFreshAbNative(appPrisma);
    await createOpportunity(userId, "Not the job list yet");
    enable("resume_v1");
    const listed = await jobs.listJobsForAgent(userId);
    expect(listed.status).toBe("unavailable");
  });

  it("does not fall back to a legacy job when the runtime is blocked", async () => {
    const legacy = await createLegacyJob(userId, "Blocked Title", "Blocked Co");
    await writeInstanceMigrationState(appPrisma, {
      status: AB_MIGRATION_STATUS.IN_PROGRESS,
    });
    const listed = await jobs.listJobsForAgent(userId);
    expect(listed.status).toBe("unavailable");
    const loaded = await jobs.getJobForAgent(userId, legacy.id);
    expect(loaded.status).toBe("unavailable");
    expect(JSON.stringify(loaded)).not.toContain(legacy.id);
  });

  it("filters, paginates, enriches metadata/latestMatch, and keeps archived jobs invisible in A+B mode", async () => {
    enable("full");
    await activateFreshAbNative(appPrisma);

    const makeOpp = async (opts: {
      ownerId?: string;
      company: string;
      title: string;
      statusValue?: string;
      salaryRange?: string;
      workplaceType?: string;
      description: string;
      archived?: boolean;
    }) => {
      const owner = opts.ownerId ?? userId;
      const company = await appPrisma.company.create({
        data: { label: opts.company, value: `${opts.company.toLowerCase()}-${randomUUID()}`, createdBy: owner },
      });
      const title = await appPrisma.jobTitle.create({
        data: { label: opts.title, value: `${opts.title.toLowerCase()}-${randomUUID()}`, createdBy: owner },
      });
      const location = await appPrisma.location.create({
        data: { label: "Beijing", value: `beijing-${randomUUID()}`, createdBy: owner },
      });
      const source = await appPrisma.jobSource.findFirstOrThrow({ where: { createdBy: owner } });
      const status = await appPrisma.jobStatus.findFirstOrThrow({
        where: { value: opts.statusValue ?? "draft" },
      });
      const opp = await createOpportunityFromJobForm(appPrisma, owner, {
        title: title.id,
        company: company.id,
        location: location.id,
        type: "FT",
        source: source.id,
        status: status.id,
        dueDate: new Date(),
        jobDescription: opts.description,
        salaryRange: opts.salaryRange,
        workplaceType: opts.workplaceType,
        applied: opts.statusValue === "applied" || opts.statusValue === "interview",
      });
      if (opts.archived) {
        await appPrisma.jobOpportunity.update({
          where: { id: opp.id },
          data: { archivedAt: new Date() },
        });
      }
      return opp;
    };

    const longDesc = "Distributed systems Go Redis Kafka. ".repeat(120); // > 2400 chars
    const jobA = await makeOpp({
      company: "ByteDance",
      title: "Backend Engineer",
      statusValue: "interview",
      salaryRange: "35k-50k",
      workplaceType: "Hybrid",
      description: `JD-A ${longDesc}`,
    });
    const jobB = await makeOpp({
      company: "Alibaba",
      title: "Frontend Engineer",
      statusValue: "draft",
      salaryRange: "30k-45k",
      workplaceType: "On-site",
      description: `JD-B ${longDesc}`,
    });
    const jobC = await makeOpp({
      company: "ByteDance",
      title: "Data Engineer",
      statusValue: "applied",
      salaryRange: "28k-40k",
      workplaceType: "Remote",
      description: "Short JD-C",
    });
    const archivedJob = await makeOpp({
      company: "SecretCo",
      title: "Archived Role",
      statusValue: "draft",
      description: "Should never appear",
      archived: true,
    });
    const otherJob = await makeOpp({
      ownerId: otherUserId,
      company: "OtherCo",
      title: "Other User Role",
      description: "Private to other user",
    });

    // Attach a completed FAST_SCREENING MatchAnalysis to jobA.
    const oppRow = await appPrisma.jobOpportunity.findUniqueOrThrow({
      where: { id: jobA.id },
      select: { currentJdVersionId: true },
    });
    const jdParse = await appPrisma.jobDescriptionParse.create({
      data: {
        jobDescriptionVersionId: oppRow.currentJdVersionId!,
        parserVersion: "v1",
        schemaVersion: "1",
        parseStatus: "COMPLETED",
        inputHash: "parse-hash-a",
        structuredData: "{}",
      },
    });
    const analysis = await appPrisma.matchAnalysis.create({
      data: {
        userId,
        jobOpportunityId: jobA.id,
        jobDescriptionParseId: jdParse.id,
        analysisType: "FAST_SCREENING",
        inputHash: "hash-a",
        analysisSchemaVersion: "1",
        status: "COMPLETED",
        completedAt: new Date(),
      },
    });
    await appPrisma.fastScreeningDetail.create({
      data: {
        matchAnalysisId: analysis.id,
        verdict: "PASS",
        inputSnapshot: "{}",
        reasons: JSON.stringify(["Strong Go backend match", "Relevant distributed systems experience"]),
      },
    });

    // 1) Query filter
    const byQuery = await jobs.listJobsForAgent(userId, { query: "ByteDance" });
    expect(byQuery.status).toBe("ok");
    if (byQuery.status === "ok") {
      expect(byQuery.total).toBe(2);
      expect(byQuery.jobs.map((j) => j.id).sort()).toEqual([jobA.id, jobC.id].sort());
      const aSummary = byQuery.jobs.find((j) => j.id === jobA.id)!;
      expect(aSummary.salaryRange).toBe("35k-50k");
      expect(aSummary.workplaceType).toBe("Hybrid");
      expect(aSummary.latestMatch).toMatchObject({
        analysisType: "fast_screening",
        verdict: "PASS",
        isStale: false,
      });
      // list_jobs omits verbose summary prose to stay compact
      expect(aSummary.latestMatch?.summary).toBeUndefined();
    }

    // 2) Status filter + archived guard
    const byStatus = await jobs.listJobsForAgent(userId, { status: "interview" });
    expect(byStatus.status).toBe("ok");
    if (byStatus.status === "ok") {
      expect(byStatus.jobs.map((j) => j.id)).toEqual([jobA.id]);
    }
    const byApplied = await jobs.listJobsForAgent(userId, { status: "applied" });
    expect(byApplied.status).toBe("ok");
    if (byApplied.status === "ok") {
      expect(new Set(byApplied.jobs.map((row) => row.id))).toEqual(new Set([jobA.id, jobC.id]));
      expect(byApplied.total).toBe(2);
    }
    const archivedReq = await jobs.listJobsForAgent(userId, { status: "archived" });
    expect(archivedReq).toMatchObject({ status: "ok", jobs: [], total: 0, truncated: false, hasMore: false });

    // 3) Pagination (limit + offset)
    const page1 = await jobs.listJobsForAgent(userId, { limit: 2, offset: 0 });
    const page2 = await jobs.listJobsForAgent(userId, { limit: 2, offset: 2 });
    expect(page1.status).toBe("ok");
    expect(page2.status).toBe("ok");
    if (page1.status === "ok" && page2.status === "ok") {
      expect(page1.total).toBe(3);
      expect(page1.jobs).toHaveLength(2);
      expect(page1.hasMore).toBe(true);
      expect(page1.truncated).toBe(true);
      expect(page2.jobs).toHaveLength(1);
      expect(page2.offset).toBe(2);
      expect(page2.hasMore).toBe(false);
      expect(page2.truncated).toBe(false);
      expect(new Set([...page1.jobs.map((j) => j.id), ...page2.jobs.map((j) => j.id)])).toEqual(
        new Set([jobA.id, jobB.id, jobC.id]),
      );
    }

    // 4) Single get_job includes match summary and respects includeDescription=false
    const singleNoDesc = await jobs.getJobForAgent(userId, jobA.id, { includeDescription: false });
    expect(singleNoDesc.status).toBe("ok");
    if (singleNoDesc.status === "ok") {
      expect(singleNoDesc.job.jobDescription).toBe("");
      expect(singleNoDesc.job.descriptionChars).toBe(0);
      expect(singleNoDesc.job.descriptionTruncated).toBe(true);
      expect(singleNoDesc.job.latestMatch?.verdict).toBe("PASS");
      expect(singleNoDesc.job.latestMatch?.summary).toContain("Strong Go backend match");
    }

    // 5) Batch getJobsForAgent bounds JD per job and hides archived / other-user jobs
    const batch = await jobs.getJobsForAgent(userId, [
      jobA.id,
      jobB.id,
      archivedJob.id,
      otherJob.id,
      jobA.id, // duplicate deduped
    ]);
    expect(batch.status).toBe("ok_batch");
    if (batch.status === "ok_batch") {
      expect(batch.jobs.map((j) => j.id)).toEqual([jobA.id, jobB.id]);
      expect(batch.missingJobIds).toEqual([archivedJob.id, otherJob.id]);
      expect(batch.jobs[0].descriptionChars).toBe(jobs.AGENT_JOB_BATCH_DESCRIPTION_MAX_CHARS);
      expect(batch.jobs[0].descriptionTruncated).toBe(true);
      expect(batch.jobs[0].latestMatch?.summary).toContain("Strong Go backend match");
      expect(batch.jobs[1].salaryRange).toBe("30k-45k");
    }
  });

  it("filters and paginates legacy jobs beyond the first 40 with clamped inputs", async () => {
    const interview = await createLegacyJob(userId, "Legacy Backend", "Legacy Acme", {
      statusValue: "interview",
      applied: true,
      createdAt: new Date("2026-01-02T00:00:00Z"),
    });
    await createLegacyJob(userId, "Legacy Frontend", "Legacy Other", {
      statusValue: "draft",
      createdAt: new Date("2026-01-01T00:00:00Z"),
    });

    const byQuery = await jobs.listJobsForAgent(userId, { query: "Legacy Acme" });
    expect(byQuery.status).toBe("ok");
    if (byQuery.status === "ok") {
      expect(byQuery.total).toBe(1);
      expect(byQuery.jobs.map((row) => row.id)).toEqual([interview.id]);
    }

    const byStatus = await jobs.listJobsForAgent(userId, { status: "interview" });
    expect(byStatus.status).toBe("ok");
    if (byStatus.status === "ok") {
      expect(byStatus.jobs.map((row) => row.id)).toEqual([interview.id]);
    }

    const byApplied = await jobs.listJobsForAgent(userId, { status: "applied" });
    expect(byApplied.status).toBe("ok");
    if (byApplied.status === "ok") {
      expect(byApplied.jobs.map((row) => row.id)).toEqual([interview.id]);
      expect(byApplied.total).toBe(1);
    }

    for (const status of ["archived", "dismissed", "transferred"]) {
      const rejected = await jobs.listJobsForAgent(userId, { status });
      expect(rejected).toMatchObject({
        status: "ok",
        jobs: [],
        total: 0,
        truncated: false,
        hasMore: false,
      });
    }

    const draftStatus = await appPrisma.jobStatus.findFirstOrThrow({ where: { value: "draft" } });
    const pageTitle = await appPrisma.jobTitle.create({
      data: { label: "Paged Role", value: `paged-role-${randomUUID()}`, createdBy: userId },
    });
    const pageCompany = await appPrisma.company.create({
      data: { label: "PageCo", value: `pageco-${randomUUID()}`, createdBy: userId },
    });
    await appPrisma.job.createMany({
      data: Array.from({ length: 45 }, (_, index) => ({
        userId,
        description: `Paged Role description ${index}`,
        jobType: "FT",
        createdAt: new Date(Date.UTC(2026, 0, 10, 0, index)),
        statusId: draftStatus.id,
        jobTitleId: pageTitle.id,
        companyId: pageCompany.id,
      })),
    });

    const firstPage = await jobs.listJobsForAgent(userId, { query: "PageCo" });
    expect(firstPage.status).toBe("ok");
    if (firstPage.status !== "ok") return;
    expect(firstPage.jobs).toHaveLength(40);
    expect(firstPage).toMatchObject({
      total: 45,
      offset: 0,
      truncated: true,
      hasMore: true,
    });

    const secondPage = await jobs.listJobsForAgent(userId, {
      query: "PageCo",
      limit: 10,
      offset: 40,
    });
    expect(secondPage.status).toBe("ok");
    if (secondPage.status !== "ok") return;
    expect(secondPage.jobs).toHaveLength(5);
    expect(secondPage).toMatchObject({
      total: 45,
      offset: 40,
      truncated: false,
      hasMore: false,
    });
    const firstIds = new Set(firstPage.jobs.map((row) => row.id));
    expect(secondPage.jobs.some((row) => firstIds.has(row.id))).toBe(false);

    const clamped = await jobs.listJobsForAgent(userId, {
      query: "PageCo",
      limit: 500,
      offset: -4,
    });
    expect(clamped.status).toBe("ok");
    if (clamped.status === "ok") {
      expect(clamped.jobs).toHaveLength(40);
      expect(clamped.offset).toBe(0);
    }

    const minimumPage = await jobs.listJobsForAgent(userId, {
      query: "PageCo",
      limit: 0,
      offset: 40,
    });
    expect(minimumPage.status).toBe("ok");
    if (minimumPage.status === "ok") {
      expect(minimumPage.jobs).toHaveLength(1);
      expect(minimumPage.offset).toBe(40);
    }
  });
});

describe("agent canonical resume reads", () => {
  it("reads a legacy resume when legacy is the resume family", async () => {
    const resume = await createLegacyResume(userId, "Legacy CV");
    const loaded = await resumes.resolveCanonicalResumeForAgent(userId, {});
    expect(loaded.status).toBe("ok");
    if (loaded.status === "ok" && loaded.family !== "ab") {
      expect(loaded.resume.id).toBe(resume.id);
      expect(loaded.source).toBe("only");
    }
  });

  it("reads the current resume variant version and ignores a legacy resume", async () => {
    enable("full");
    await activateFreshAbNative(appPrisma);
    const { variant, currentVersionId } = await createVariant(
      userId,
      "Campus Resume",
      `CURRENT_VERSION_MARKER ${LONG}`,
      `NEWER_VERSION_MARKER ${LONG}`,
    );
    const loaded = await resumes.resolveCanonicalResumeForAgent(userId, {});
    expect(loaded.status).toBe("ok");
    if (loaded.status !== "ok" || loaded.family !== "ab") {
      throw new Error("expected the A+B resume projection");
    }
    expect(loaded.id).toBe(variant.id);
    expect(loaded.versionId).toBe(currentVersionId);
    expect(loaded.text).toContain("CURRENT_VERSION_MARKER");
    expect(loaded.text).not.toContain("NEWER_VERSION_MARKER");
    const pre = await preprocessText(loaded.text);
    expect(pre.success).toBe(true);
    expect(await resumes.resolveResumeForAgent(userId, {})).toEqual({ status: "no_resumes" });
    expect(await resumes.resolveCanonicalResumeForAgent(otherUserId, {
      pageResumeId: variant.id,
    })).toEqual({ status: "no_resumes" });
  });

  it("asks which variant when several are visible", async () => {
    enable("resume_v1");
    await activateFreshAbNative(appPrisma);
    await createVariant(userId, "Alpha Resume", `ALPHA ${LONG}`, `ALPHA_OLD ${LONG}`);
    await createVariant(userId, "Beta Resume", `BETA ${LONG}`, `BETA_OLD ${LONG}`);
    const loaded = await resumes.resolveCanonicalResumeForAgent(userId, {});
    expect(loaded.status).toBe("needs_selection");
    if (loaded.status === "needs_selection") {
      expect(loaded.resumes.map((resume) => resume.title).sort()).toEqual([
        "Alpha Resume",
        "Beta Resume",
      ]);
    }
    const named = await resumes.resolveCanonicalResumeForAgent(userId, {
      title: "beta resume",
    });
    expect(named.status).toBe("ok");
    if (named.status === "ok" && named.family === "ab") {
      expect(named.title).toBe("Beta Resume");
      expect(named.text).toContain("BETA");
    }
  });

  it("does not read either resume family when the runtime is blocked", async () => {
    await createLegacyResume(userId, "Blocked CV");
    await writeInstanceMigrationState(appPrisma, {
      status: AB_MIGRATION_STATUS.IN_PROGRESS,
    });
    const loaded = await resumes.resolveCanonicalResumeForAgent(userId, {});
    expect(loaded.status).toBe("unavailable");
  });
});
