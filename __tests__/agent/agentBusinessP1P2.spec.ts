// @vitest-environment node
import fs from "node:fs";
import { PrismaClient } from "@prisma/client";
import {
  executeAutomationWrite,
  executeJobNoteWrite,
  executeReminderWrite,
  executeResumeVariantWrite,
  executeSaveContact,
  executeTaskWrite,
  executeUpdateApplicationProfile,
  getApplicationProfileForAgent,
  listContactsForAgent,
  listJobNotesForAgent,
  listRemindersForAgent,
  listResumeVariantsForAgent,
  listTasksForAgent,
} from "@/lib/agent/businessP1P2";
import { AB_ROLLOUT_SCOPE_ENV, AB_RUNTIME_FEATURE_ENV, activateFreshAbNative } from "@/lib/career";
import { reconcileReminders } from "@/lib/reminders/reminderService";
import { REMINDER_SOURCE_TYPE, REMINDER_STATUS } from "@/lib/reminders/shared";
import { makeTestDbUrl, pushSchema, resetDisposableDb, seedAccount } from "../helpers/backupTestDb";

const ctx = makeTestDbUrl();
const prisma = new PrismaClient({ datasources: { db: { url: ctx.url } } });
let userId = "";

beforeAll(() => pushSchema(ctx.url), 120_000);
afterAll(async () => {
  await prisma.$disconnect();
  try { fs.rmSync(ctx.dir, { recursive: true, force: true }); } catch { /* Windows cleanup flake */ }
});
beforeEach(async () => {
  await resetDisposableDb(prisma);
  userId = await seedAccount(prisma, `p1p2-${Date.now()}-${Math.random()}@example.com`);
});
afterEach(() => {
  delete process.env[AB_RUNTIME_FEATURE_ENV];
  delete process.env[AB_ROLLOUT_SCOPE_ENV];
});

async function seedLegacyJob(archived = false) {
  const company = await prisma.company.create({ data: { label: "Acme", value: `acme-${crypto.randomUUID()}`, createdBy: userId } });
  const title = await prisma.jobTitle.create({ data: { label: "Engineer", value: `eng-${crypto.randomUUID()}`, createdBy: userId } });
  const status = await prisma.jobStatus.findFirstOrThrow({ where: { value: archived ? "archived" : "draft" } });
  return prisma.job.create({
    data: {
      userId,
      description: "Legacy role description",
      jobType: "FT",
      statusId: status.id,
      jobTitleId: title.id,
      companyId: company.id,
      createdAt: new Date(),
    },
  });
}

async function seedCanonicalJob() {
  const company = await prisma.company.create({ data: { label: "Canonical Co", value: `canonical-${crypto.randomUUID()}`, createdBy: userId } });
  return prisma.jobOpportunity.create({ data: { userId, companyId: company.id, title: "Canonical Engineer" } });
}

async function activateFullFresh() {
  process.env[AB_RUNTIME_FEATURE_ENV] = "true";
  process.env[AB_ROLLOUT_SCOPE_ENV] = "full";
  await activateFreshAbNative(prisma);
}

describe("P1 task tools", () => {
  it("creates, lists, updates, completes and isolates tasks", async () => {
    const created = await executeTaskWrite({ userId, db: prisma, rawInput: { action: "create", title: "Follow up HR", priority: 8, dueOn: "2999-01-02" } });
    expect(created).toMatchObject({ status: "ok", saved: true });
    const taskId = (created as { taskId: string }).taskId;

    const listed = await listTasksForAgent(userId, { query: "HR" }, prisma);
    expect(listed.status).toBe("ok");
    if (listed.status === "ok") expect(listed.tasks).toEqual([expect.objectContaining({ id: taskId, priority: 8, dueOn: "2999-01-02" })]);

    const updated = await executeTaskWrite({ userId, db: prisma, rawInput: { action: "update", taskId, percentComplete: 40, description: "Ask about next round" } });
    expect(updated).toMatchObject({ status: "ok", saved: true });
    const completed = await executeTaskWrite({ userId, db: prisma, rawInput: { action: "complete", taskId } });
    expect(completed).toMatchObject({ status: "ok", saved: true, taskStatus: "complete" });
    const row = await prisma.task.findUniqueOrThrow({ where: { id: taskId } });
    expect(row.status).toBe("complete");
    expect(row.percentComplete).toBe(100);

    const other = await seedAccount(prisma, `other-${Date.now()}@example.com`);
    const denied = await executeTaskWrite({ userId: other, db: prisma, rawInput: { action: "complete", taskId } });
    expect(denied.status).toBe("failed");
  });
});

describe("P1 notes, reminders and contacts", () => {
  it("writes and reads a legacy job note while hiding archived jobs", async () => {
    const job = await seedLegacyJob();
    const added = await executeJobNoteWrite({ userId, db: prisma, rawInput: { action: "add", jobId: job.id, content: "HR asked for availability" } });
    expect(added).toMatchObject({ status: "ok", saved: true, jobId: job.id });
    const listed = await listJobNotesForAgent(userId, { jobId: job.id }, null, prisma);
    expect(listed.status).toBe("ok");
    if (listed.status === "ok") expect(listed.notes[0]).toMatchObject({ content: "HR asked for availability" });

    await prisma.job.update({ where: { id: job.id }, data: { statusId: (await prisma.jobStatus.findFirstOrThrow({ where: { value: "archived" } })).id } });
    const hidden = await listJobNotesForAgent(userId, { jobId: job.id }, null, prisma);
    expect(hidden.status).toBe("not_found");
    const rejected = await executeJobNoteWrite({ userId, db: prisma, rawInput: { action: "add", jobId: job.id, content: "too late" } });
    expect(rejected).toMatchObject({ status: "failed", archived: true });
  });

  it("routes notes to JobOpportunityNote in fresh full mode", async () => {
    await activateFullFresh();
    const canonicalJob = await seedCanonicalJob();
    const added = await executeJobNoteWrite({ userId, db: prisma, rawInput: { action: "add", jobId: canonicalJob.id, content: "Canonical note" } });
    expect(added).toMatchObject({ status: "ok", saved: true, jobId: canonicalJob.id });
    expect(await prisma.jobOpportunityNote.count({ where: { userId, jobOpportunityId: canonicalJob.id } })).toBe(1);
    expect(await prisma.note.count({ where: { userId } })).toBe(0);

    const listed = await listJobNotesForAgent(userId, {}, null, prisma);
    expect(listed.status).toBe("ok");
    if (listed.status === "ok") {
      expect(listed.notes).toEqual([expect.objectContaining({ jobId: canonicalJob.id, content: "Canonical note" })]);
    }
  });

  it("keeps canonical note writes closed when fresh full write capability is disabled", async () => {
    await activateFreshAbNative(prisma);
    process.env[AB_RUNTIME_FEATURE_ENV] = "false";
    process.env[AB_ROLLOUT_SCOPE_ENV] = "full";
    const job = await seedCanonicalJob();
    const result = await executeJobNoteWrite({ userId, db: prisma, rawInput: { action: "add", jobId: job.id, content: "should not write" } });
    expect(result.status).toBe("failed");
    expect(await prisma.jobOpportunityNote.count({ where: { userId, jobOpportunityId: job.id } })).toBe(0);
  });

  it("does not fall back to legacy notes for a fresh resume_v1 instance", async () => {
    await activateFreshAbNative(prisma);
    process.env[AB_RUNTIME_FEATURE_ENV] = "true";
    process.env[AB_ROLLOUT_SCOPE_ENV] = "resume_v1";
    const job = await seedCanonicalJob();
    const result = await executeJobNoteWrite({ userId, db: prisma, rawInput: { action: "add", jobId: job.id, content: "should not write" } });
    expect(result.status).toBe("failed");
    expect((result as { message?: string }).message).toContain("current app state");
    const listed = await listJobNotesForAgent(userId, {}, null, prisma);
    expect(listed.status).toBe("unavailable");
    expect(await prisma.jobOpportunityNote.count({ where: { userId, jobOpportunityId: job.id } })).toBe(0);
    expect(await prisma.note.count({ where: { userId } })).toBe(0);
  });

  it("creates a user-defined reminder that survives derived-source reconciliation", async () => {
    const fireAt = new Date(Date.now() + 3600_000).toISOString();
    const created = await executeReminderWrite({ userId, db: prisma, rawInput: { action: "create", title: "Follow up HR", remindAt: fireAt } });
    expect(created).toMatchObject({ status: "ok", saved: true });
    await reconcileReminders(prisma, userId);
    const row = await prisma.reminder.findFirstOrThrow({ where: { userId, sourceType: REMINDER_SOURCE_TYPE.USER_DEFINED } });
    expect(row.status).toBe(REMINDER_STATUS.PENDING);
    const listed = await listRemindersForAgent(userId, { status: "PENDING" }, prisma);
    expect(listed.status).toBe("ok");
    if (listed.status === "ok") expect(listed.reminders).toEqual([expect.objectContaining({ id: row.id, title: "Follow up HR" })]);
    const cancelled = await executeReminderWrite({ userId, db: prisma, rawInput: { action: "cancel", reminderId: row.id } });
    expect(cancelled).toMatchObject({ status: "ok", saved: true });
  });

  it("creates and updates contacts with company resolution", async () => {
    const created = await executeSaveContact({ userId, db: prisma, rawInput: { name: "Alice HR", companyName: "Acme", email: "alice@example.com" } });
    expect(created).toMatchObject({ status: "ok", action: "create", saved: true });
    const contactId = (created as { contactId: string }).contactId;
    const updated = await executeSaveContact({ userId, db: prisma, rawInput: { contactId, title: "HR Manager", notes: "Met at interview" } });
    expect(updated).toMatchObject({ status: "ok", action: "update", saved: true });
    const listed = await listContactsForAgent(userId, { query: "Alice" }, prisma);
    expect(listed.status).toBe("ok");
    if (listed.status === "ok") expect(listed.contacts[0]).toMatchObject({ id: contactId, title: "HR Manager", company: { label: "Acme" } });
  });
});

describe("P1/P2 application profile and automation guards", () => {
  it("fails closed for application profile reads and writes in legacy mode", async () => {
    const read = await getApplicationProfileForAgent(userId, {}, prisma);
    expect(read.status).toBe("unavailable");
    const write = await executeUpdateApplicationProfile({ userId, db: prisma, rawInput: { section: "job_search_preference", targetRoles: "Backend" } });
    expect(write.status).toBe("failed");
    expect(await prisma.jobSearchPreference.count({ where: { userId } })).toBe(0);
  });

  it("sanitizes material detail and derives LANGUAGE titles like the application form", async () => {
    await activateFullFresh();
    const created = await executeUpdateApplicationProfile({
      userId,
      db: prisma,
      rawInput: {
        section: "material",
        type: "LANGUAGE",
        detailJson: JSON.stringify({ language: "English", examOrLevel: "IELTS" }),
      },
    });
    expect(created).toMatchObject({ status: "ok", saved: true, action: "create" });
    expect((created as { title?: string }).title).toContain("English");
    expect((created as { title?: string }).title).toContain("IELTS");

    const materialId = (created as { materialId: string }).materialId;
    const updated = await executeUpdateApplicationProfile({
      userId,
      db: prisma,
      rawInput: {
        section: "material",
        materialId,
        detailJson: JSON.stringify({ examOrLevel: "CET-6" }),
      },
    });
    expect(updated).toMatchObject({ status: "ok", saved: true, action: "update" });
    expect((updated as { title?: string }).title).toContain("English");
    expect((updated as { title?: string }).title).toContain("CET-6");

    const rejected = await executeUpdateApplicationProfile({
      userId,
      db: prisma,
      rawInput: {
        section: "material",
        type: "SKILL",
        title: "TypeScript",
        detailJson: JSON.stringify({ skillName: "TypeScript", tagId: "forbidden" }),
      },
    });
    expect(rejected.status).toBe("failed");
    expect(await prisma.careerMaterialItem.count({ where: { userId, type: "SKILL" } })).toBe(0);
  });

  it("explains that automation creation cannot use canonical resume variants or invent legacy resumes", async () => {
    await activateFullFresh();
    const result = await executeAutomationWrite({
      userId,
      db: prisma,
      rawInput: { action: "save", name: "Daily", jobBoard: "lagou", resumeId: "missing-resume", scheduleHour: 9 },
    });
    expect(result.status).toBe("failed");
    expect((result as { message?: string }).message).toContain("legacy Resume");
    expect((result as { message?: string }).message).toContain("Canonical resume variants");
    expect(await prisma.automation.count({ where: { userId } })).toBe(0);
  });
});

describe("P2 resume variant management", () => {
  it("creates and renames a variant shell without exposing archived rows by default", async () => {
    process.env[AB_RUNTIME_FEATURE_ENV] = "true";
    process.env[AB_ROLLOUT_SCOPE_ENV] = "full";
    await activateFreshAbNative(prisma);
    const created = await executeResumeVariantWrite({ userId, db: prisma, rawInput: { action: "create", name: "Backend variant" } });
    expect(created).toMatchObject({ status: "ok", saved: true, draftCreated: true });
    const variantId = (created as { variantId: string }).variantId;
    const renamed = await executeResumeVariantWrite({ userId, db: prisma, rawInput: { action: "rename", variantId, name: "Backend China" } });
    expect(renamed).toMatchObject({ status: "ok", saved: true, name: "Backend China" });
    const versionId = (created as { versionId: string }).versionId;
    const section = await executeResumeVariantWrite({ userId, db: prisma, rawInput: { action: "create_section", versionId, title: "Projects", systemKind: "PROJECTS" } });
    expect(section).toMatchObject({ status: "ok", saved: true });
    const sectionId = (section as { sectionId: string }).sectionId;
    const item = await executeResumeVariantWrite({ userId, db: prisma, rawInput: { action: "create_item", sectionId, itemKind: "PROJECT" } });
    const itemId = (item as { itemId: string }).itemId;
    const expression = await executeResumeVariantWrite({ userId, db: prisma, rawInput: { action: "create_expression", itemId, kind: "BULLET", content: "Built a SQLite-first job tracker" } });
    expect(expression).toMatchObject({ status: "ok", saved: true });
    const detailed = await listResumeVariantsForAgent(userId, { variantId, includeContent: true }, prisma);
    expect(detailed.status).toBe("ok");
    if (detailed.status === "ok") {
      expect(detailed.variants[0]).toMatchObject({ id: variantId, name: "Backend China", currentVersion: { versionNumber: 1, status: "DRAFT" } });
      expect(JSON.stringify(detailed.variant)).toContain("Built a SQLite-first job tracker");
    }
  });

  it("edits DRAFT expressions and header inside an outer Prisma transaction without nested $transaction failure", async () => {
    await activateFullFresh();
    // Mirror checkpointConversationTool: the write executor receives a Prisma
    // TransactionClient (which has no $transaction method) rather than the
    // top-level PrismaClient.
    const created = await prisma.$transaction(async (tx) =>
      executeResumeVariantWrite({
        userId,
        db: tx,
        rawInput: { action: "create", name: "Tx Variant" },
      }),
    );
    expect(created).toMatchObject({ status: "ok", saved: true, draftCreated: true });
    const variantId = (created as { variantId: string }).variantId;
    const versionId = (created as { versionId: string }).versionId;

    const section = await prisma.$transaction(async (tx) =>
      executeResumeVariantWrite({
        userId,
        db: tx,
        rawInput: { action: "create_section", versionId, title: "Experience", systemKind: "EXPERIENCE" },
      }),
    );
    expect(section).toMatchObject({ status: "ok", saved: true });
    const sectionId = (section as { sectionId: string }).sectionId;

    const item = await prisma.$transaction(async (tx) =>
      executeResumeVariantWrite({
        userId,
        db: tx,
        rawInput: { action: "create_item", sectionId, itemKind: "PROJECT" },
      }),
    );
    expect(item).toMatchObject({ status: "ok", saved: true });
    const itemId = (item as { itemId: string }).itemId;

    const expr = await prisma.$transaction(async (tx) =>
      executeResumeVariantWrite({
        userId,
        db: tx,
        rawInput: { action: "create_expression", itemId, kind: "BULLET", content: "Original bullet" },
      }),
    );
    expect(expr).toMatchObject({ status: "ok", saved: true });
    const expressionId = (expr as { expressionId: string }).expressionId;

    const updatedExpr = await prisma.$transaction(async (tx) =>
      executeResumeVariantWrite({
        userId,
        db: tx,
        rawInput: { action: "update_expression", expressionId, content: "Updated bullet inside tx" },
      }),
    );
    expect(updatedExpr).toMatchObject({ status: "ok", saved: true, expressionId });

    const updatedHeader = await prisma.$transaction(async (tx) =>
      executeResumeVariantWrite({
        userId,
        db: tx,
        rawInput: { action: "update_header", versionId, fullName: "Alice Lin", headline: "Backend Engineer" },
      }),
    );
    expect(updatedHeader).toMatchObject({ status: "ok", saved: true, versionId });

    const storedExpr = await prisma.resumeExpression.findUniqueOrThrow({ where: { id: expressionId } });
    expect(storedExpr.content).toBe("Updated bullet inside tx");

    // FROZEN version must still refuse expression edits inside a transaction.
    await prisma.resumeVariantVersion.update({
      where: { id: versionId },
      data: { status: "FROZEN", frozenAt: new Date() },
    });
    const frozenRefusal = await prisma.$transaction(async (tx) =>
      executeResumeVariantWrite({
        userId,
        db: tx,
        rawInput: { action: "update_expression", expressionId, content: "Should fail on frozen" },
      }),
    );
    expect(frozenRefusal).toMatchObject({ status: "failed", saved: false });
    expect((await prisma.resumeExpression.findUniqueOrThrow({ where: { id: expressionId } })).content).toBe(
      "Updated bullet inside tx",
    );
  });

  it("updates and toggles an existing automation inside an outer SQLite transaction without self-deadlocking", async () => {
    const profile = await prisma.profile.create({ data: { userId } });
    const legacyResume = await prisma.resume.create({
      data: { profileId: profile.id, title: "Legacy CV" },
    });
    const automation = await prisma.automation.create({
      data: {
        userId,
        name: "Initial Automation",
        jobBoard: "lagou",
        keywords: "backend",
        location: "Shanghai",
        resumeId: legacyResume.id,
        matchThreshold: 80,
        scheduleHour: 9,
        status: "active",
      },
    });

    // Previously this called syncSchedulerState() -> reapStaleRuns() on the
    // top-level db client while holding the SQLite tx write lock, causing a
    // self-deadlock until timeout/cancellation.
    const updated = await prisma.$transaction(async (tx) =>
      executeAutomationWrite({
        userId,
        db: tx,
        rawInput: {
          action: "save",
          automationId: automation.id,
          name: "Updated Automation",
          keywords: "backend,platform",
          location: "Suzhou",
          matchThreshold: 85,
          scheduleHour: 10,
        },
      }),
    );
    expect(updated).toMatchObject({ status: "ok", action: "update", saved: true, automationId: automation.id });

    const paused = await prisma.$transaction(async (tx) =>
      executeAutomationWrite({
        userId,
        db: tx,
        rawInput: { action: "toggle", automationId: automation.id, active: false },
      }),
    );
    expect(paused).toMatchObject({ status: "ok", action: "toggle", saved: true, automationStatus: "paused" });

    const resumed = await prisma.$transaction(async (tx) =>
      executeAutomationWrite({
        userId,
        db: tx,
        rawInput: { action: "toggle", automationId: automation.id, active: true },
      }),
    );
    expect(resumed).toMatchObject({ status: "ok", action: "toggle", saved: true, automationStatus: "active" });

    const stored = await prisma.automation.findUniqueOrThrow({ where: { id: automation.id } });
    expect(stored).toMatchObject({
      name: "Updated Automation",
      keywords: "backend,platform",
      location: "Suzhou",
      matchThreshold: 85,
      scheduleHour: 10,
      status: "active",
    });
  });
});
