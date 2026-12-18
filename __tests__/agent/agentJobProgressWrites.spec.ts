// @vitest-environment node
import fs from "node:fs";
import { PrismaClient } from "@prisma/client";
import {
  AB_ROLLOUT_SCOPE_ENV,
  AB_RUNTIME_FEATURE_ENV,
  ATTEMPT_OUTCOME,
  ATTEMPT_STAGE,
  PROCESS_STEP_STATUS,
  activateFreshAbNative,
} from "@/lib/career";
import { createOpportunityFromJobForm } from "@/lib/career/jobOpportunityAdapter";
import { updateAgentApplicationStatusInTransaction } from "@/lib/career/updateAgentApplicationStatus";
import { updateAgentOpportunityInTransaction } from "@/lib/career/updateAgentOpportunity";
import { createJobFromNames } from "@/lib/jobs/createJobFromNames";
import { updateAgentJob } from "@/lib/jobs/updateAgentJob";
import { updateAgentLegacyApplicationStatus } from "@/lib/jobs/updateAgentApplicationStatus";
import {
  makeTestDbUrl,
  pushSchema,
  resetDisposableDb,
  seedAccount,
} from "../helpers/backupTestDb";

const ctx = makeTestDbUrl();
const prisma = new PrismaClient({ datasources: { db: { url: ctx.url } } });
const FEATURE_ON = { ...process.env, [AB_RUNTIME_FEATURE_ENV]: "true", [AB_ROLLOUT_SCOPE_ENV]: "full" };

let userId: string;
let companyId: string;
let titleId: string;
let locationId: string;
let sourceId: string;
let draftStatusId: string;
let appliedStatusId: string;
let archivedStatusId: string;

beforeAll(() => pushSchema(ctx.url), 120_000);
afterAll(async () => {
  await prisma.$disconnect();
  try { fs.rmSync(ctx.dir, { recursive: true, force: true }); } catch { /* Windows temp cleanup flake */ }
});
beforeEach(async () => {
  delete process.env[AB_RUNTIME_FEATURE_ENV];
  delete process.env[AB_ROLLOUT_SCOPE_ENV];
  await resetDisposableDb(prisma);
  userId = await seedAccount(prisma, `agent-progress-${Date.now()}-${Math.random()}@example.com`);
  companyId = (await prisma.company.create({ data: { label: "Acme", value: `acme-${crypto.randomUUID()}`, createdBy: userId } })).id;
  titleId = (await prisma.jobTitle.create({ data: { label: "Engineer", value: `eng-${crypto.randomUUID()}`, createdBy: userId } })).id;
  locationId = (await prisma.location.create({ data: { label: "Shanghai", value: `sh-${crypto.randomUUID()}`, createdBy: userId } })).id;
  sourceId = (await prisma.jobSource.findFirstOrThrow({ where: { createdBy: userId } })).id;
  draftStatusId = (await prisma.jobStatus.findFirstOrThrow({ where: { value: "draft" } })).id;
  appliedStatusId = (await prisma.jobStatus.findFirstOrThrow({ where: { value: "applied" } })).id;
  archivedStatusId = (await prisma.jobStatus.findFirstOrThrow({ where: { value: "archived" } })).id;
});

function enableCanonicalEnv() {
  process.env[AB_RUNTIME_FEATURE_ENV] = "true";
  process.env[AB_ROLLOUT_SCOPE_ENV] = "full";
}

async function createCanonicalOpportunity() {
  enableCanonicalEnv();
  await activateFreshAbNative(prisma);
  return createOpportunityFromJobForm(prisma, userId, {
    title: titleId,
    company: companyId,
    location: locationId,
    type: "FT",
    source: sourceId,
    status: draftStatusId,
    dueDate: null,
    jobDescription: "Original role",
    applied: false,
  }, FEATURE_ON);
}

describe("canonical agent job and progress writes", () => {
  it("updates posting fields without creating legacy rows", async () => {
    const created = await createCanonicalOpportunity();
    const result = await prisma.$transaction((tx) => updateAgentOpportunityInTransaction(tx, created.id, {
      company: "Acme China",
      jobTitle: "Senior Engineer",
      location: "Beijing",
      source: "BOSS直聘",
      jobUrl: "https://example.com/job",
      salaryRange: "30k-50k",
      workplaceType: "HYBRID",
    }, userId));
    expect(result.kind).toBe("updated");
    if (result.kind === "updated") {
      expect(result.changedFields).toEqual(expect.arrayContaining(["company", "jobTitle", "location", "source", "jobUrl", "salaryRange", "workplaceType"]));
    }
    expect(await prisma.job.count()).toBe(0);
    const opportunity = await prisma.jobOpportunity.findUniqueOrThrow({ where: { id: created.id } });
    expect(opportunity.title).toBe("Senior Engineer");
  });

  it("advances application status and updates the same process round idempotently", async () => {
    const created = await createCanonicalOpportunity();
    const first = await prisma.$transaction((tx) => updateAgentApplicationStatusInTransaction(tx, created.id, {
      status: "interview",
      step: { category: "INTERVIEW", label: "一面", result: "passed", notes: "已通过" },
    }, userId));
    expect(first.kind).toBe("updated");
    const attempt = await prisma.applicationAttempt.findFirstOrThrow({ where: { jobOpportunityId: created.id } });
    expect(attempt.currentStageCategory).toBe(ATTEMPT_STAGE.INTERVIEW);
    expect(attempt.outcome).toBe(ATTEMPT_OUTCOME.ACTIVE);
    expect(await prisma.applicationProcessStep.count()).toBe(1);

    const second = await prisma.$transaction((tx) => updateAgentApplicationStatusInTransaction(tx, created.id, {
      step: { category: "INTERVIEW", label: " 一面 ", result: "failed" },
    }, userId));
    expect(second.kind).toBe("updated");
    expect(await prisma.applicationProcessStep.count()).toBe(1);
    const step = await prisma.applicationProcessStep.findFirstOrThrow();
    expect(step.id).toBe(first.kind === "updated" || first.kind === "unchanged" ? first.step?.id : undefined);
    expect(step.result).toBe("failed");
    expect(step.status).toBe(PROCESS_STEP_STATUS.COMPLETED);
    expect(await prisma.job.count()).toBe(0);
  });

  it("reopens expired opportunities and moves interview back to applied", async () => {
    const created = await createCanonicalOpportunity();
    const expired = await prisma.$transaction((tx) =>
      updateAgentApplicationStatusInTransaction(tx, created.id, { status: "expired" }, userId),
    );
    expect(expired).toMatchObject({ kind: "updated", status: "expired" });

    const applied = await prisma.$transaction((tx) =>
      updateAgentApplicationStatusInTransaction(tx, created.id, { status: "applied" }, userId),
    );
    expect(applied).toMatchObject({ kind: "updated", status: "applied" });
    const opp = await prisma.jobOpportunity.findUniqueOrThrow({ where: { id: created.id } });
    expect(opp.status).toBe("UNKNOWN");
    expect(opp.closedAt).toBeNull();

    await prisma.$transaction((tx) =>
      updateAgentApplicationStatusInTransaction(tx, created.id, { status: "interview" }, userId),
    );
    const backToApplied = await prisma.$transaction((tx) =>
      updateAgentApplicationStatusInTransaction(tx, created.id, { status: "applied" }, userId),
    );
    expect(backToApplied).toMatchObject({ kind: "updated", status: "applied" });
  });

  it("rejects archived canonical writes and isolates other users", async () => {
    const created = await createCanonicalOpportunity();
    await prisma.jobOpportunity.update({ where: { id: created.id }, data: { archivedAt: new Date() } });
    await expect(prisma.$transaction((tx) => updateAgentApplicationStatusInTransaction(tx, created.id, { status: "interview" }, userId))).resolves.toMatchObject({ kind: "archived" });
    await expect(prisma.$transaction((tx) => updateAgentOpportunityInTransaction(tx, created.id, { company: "Other" }, userId))).resolves.toMatchObject({ kind: "archived" });

    const otherUser = await seedAccount(prisma, `other-${Date.now()}@example.com`);
    await prisma.jobOpportunity.update({ where: { id: created.id }, data: { archivedAt: null } });
    await expect(prisma.$transaction((tx) => updateAgentApplicationStatusInTransaction(tx, created.id, { status: "interview" }, otherUser))).resolves.toMatchObject({ kind: "not_found" });
  });
});

describe("legacy agent job and progress writes", () => {
  async function createLegacyJob() {
    const created = await createJobFromNames({
      company: "LegacyCo",
      jobTitle: "Backend Engineer",
      location: "Shanghai",
      source: "BOSS直聘",
      status: "new",
      jobType: "FT",
      jobDescription: "Legacy backend role",
    }, userId, prisma);
    expect(created.created).toBe(true);
    return created.jobId!;
  }

  it("updates posting fields and preserves the first application timestamp", async () => {
    const jobId = await createLegacyJob();
    const updated = await updateAgentJob(jobId, {
      company: "LegacyCo China",
      jobTitle: "Senior Backend Engineer",
      location: "Beijing",
      source: "BOSS直聘",
      salaryRange: "20k-30k",
    }, userId, prisma);
    expect(updated.kind).toBe("updated");
    const job = await prisma.job.findUniqueOrThrow({ where: { id: jobId }, include: { JobTitle: true } });
    expect(job.JobTitle.label).toBe("Senior Backend Engineer");

    const appliedAt = new Date("2026-01-02T03:04:05.000Z");
    const applied = await updateAgentLegacyApplicationStatus(jobId, { status: "applied", appliedDate: appliedAt }, userId, prisma);
    expect(applied).toMatchObject({ kind: "updated", status: "applied", appliedDate: appliedAt.toISOString() });
    const later = new Date("2026-02-03T03:04:05.000Z");
    await updateAgentLegacyApplicationStatus(jobId, { status: "interview", appliedDate: later }, userId, prisma);
    const finalJob = await prisma.job.findUniqueOrThrow({ where: { id: jobId }, include: { Status: true } });
    expect(finalJob.applied).toBe(true);
    expect(finalJob.appliedDate?.toISOString()).toBe(appliedAt.toISOString());
    expect(finalJob.Status.value).toBe("interview");
  });

  it("refuses legacy process steps and archived jobs without partial writes", async () => {
    const jobId = await createLegacyJob();
    const unavailable = await updateAgentLegacyApplicationStatus(jobId, {
      status: "interview",
      step: { category: "INTERVIEW", label: "一面" },
    }, userId, prisma);
    expect(unavailable.kind).toBe("unavailable");
    expect((await prisma.job.findUniqueOrThrow({ where: { id: jobId } })).statusId).not.toBe(appliedStatusId);

    await prisma.job.update({ where: { id: jobId }, data: { statusId: archivedStatusId } });
    await expect(updateAgentLegacyApplicationStatus(jobId, { status: "interview" }, userId, prisma)).resolves.toMatchObject({ kind: "archived" });
    await expect(updateAgentJob(jobId, { company: "Nope" }, userId, prisma)).resolves.toMatchObject({ kind: "archived" });

    const otherUser = await seedAccount(prisma, `legacy-other-${Date.now()}@example.com`);
    await expect(updateAgentLegacyApplicationStatus(jobId, { status: "interview" }, otherUser, prisma)).resolves.toMatchObject({ kind: "not_found" });
  });
});
