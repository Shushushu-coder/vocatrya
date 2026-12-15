import fs from "node:fs";
import { PrismaClient } from "@prisma/client";
import { buildQueryWorkspaceSqlTool } from "@/lib/agent/tools/queryWorkspaceSql";
import {
  executeWorkspaceSqlQuery,
  validateWorkspaceSql,
  WORKSPACE_SQL_MAX_BYTES,
  type WorkspaceSqlResult,
} from "@/lib/agent/workspaceSql.server";
import {
  makeTestDbUrl,
  pushSchema,
  resetDisposableDb,
  seedAccount,
} from "../helpers/backupTestDb";
import {
  AB_ROLLOUT_SCOPE_ENV,
  AB_RUNTIME_FEATURE_ENV,
} from "@/lib/career/identities";

const CANONICAL_ENV = {
  [AB_RUNTIME_FEATURE_ENV]: "true",
  [AB_ROLLOUT_SCOPE_ENV]: "full",
} as unknown as NodeJS.ProcessEnv;

function expectOk(result: WorkspaceSqlResult) {
  if (result.status !== "ok") {
    throw new Error(`Expected ok workspace SQL result, received ${JSON.stringify(result)}`);
  }
  return result;
}

async function createOwnedLookups(prisma: PrismaClient, userId: string) {
  const company = await prisma.company.create({
    data: { label: "Acme", value: "acme", createdBy: userId },
  });
  const title = await prisma.jobTitle.create({
    data: { label: "Backend Engineer", value: "backend-engineer", createdBy: userId },
  });
  const location = await prisma.location.create({
    data: { label: "Shanghai", value: "shanghai", createdBy: userId },
  });
  const source = await prisma.jobSource.create({
    data: { label: "Company site", value: "company-site", createdBy: userId },
  });
  return { company, title, location, source };
}

describe("query_workspace_sql validator", () => {
  it("accepts one SELECT over virtual views and user CTE aliases", () => {
    for (const sql of [
      "SELECT title, company FROM v_active_jobs WHERE status = 'draft'",
      "WITH mine AS (SELECT jobId FROM v_active_jobs) SELECT COUNT(*) FROM mine",
      "SELECT COUNT(*) FROM (SELECT jobId FROM v_active_jobs) nested",
    ]) {
      expect(validateWorkspaceSql(sql).ok).toBe(true);
    }
  });

  it("rejects writes, DDL, pragmas, attaches, multi-statements, comments and bind parameters", () => {
    for (const sql of [
      "DELETE FROM v_tasks",
      "SELECT * FROM v_tasks; DROP TABLE User",
      "PRAGMA table_info(User)",
      "ATTACH DATABASE 'x.db' AS x",
      "SELECT * FROM v_tasks -- hidden",
      "SELECT * FROM v_tasks /* hidden */",
      "SELECT * FROM v_tasks WHERE taskId = ?",
      "UPDATE v_tasks SET title = 'x'",
      "WITH x AS (DELETE FROM v_tasks) SELECT 1",
      "SELECT load_extension('x') FROM v_tasks",
    ]) {
      expect(validateWorkspaceSql(sql), sql).toEqual(expect.objectContaining({ ok: false }));
    }
  });

  it("rejects raw tables, sqlite schema tables, qualified names and comma-join bypasses", () => {
    for (const sql of [
      "SELECT * FROM User",
      "SELECT * FROM NotionConnection",
      "SELECT * FROM EmailConnection",
      "SELECT * FROM sqlite_master",
      "SELECT * FROM sqlite_schema",
      "SELECT * FROM main.User",
      "SELECT * FROM v_active_jobs, User",
      "SELECT * FROM (SELECT * FROM User) x",
      "WITH x AS (SELECT * FROM User) SELECT * FROM x",
    ]) {
      expect(validateWorkspaceSql(sql), sql).toEqual(expect.objectContaining({ ok: false }));
    }
  });
});

describe("query_workspace_sql legacy isolated SQLite", () => {
  const ctx = makeTestDbUrl();
  const prisma = new PrismaClient({ datasources: { db: { url: ctx.url } } });
  let userId = "";
  let otherUserId = "";
  const dbPath = ctx.url.slice("file:".length);

  async function run(user: string, sql: string, timeoutMs?: number) {
    return executeWorkspaceSqlQuery({
      userId: user,
      sql,
      db: prisma,
      databasePath: dbPath,
      env: {} as unknown as NodeJS.ProcessEnv,
      timeoutMs,
    });
  }

  beforeAll(async () => {
    pushSchema(ctx.url);
    userId = await seedAccount(prisma, "workspace-sql-legacy@example.com");
    otherUserId = await seedAccount(prisma, "workspace-sql-legacy-other@example.com");
    const lookups = await createOwnedLookups(prisma, userId);
    const otherLookups = await createOwnedLookups(prisma, otherUserId);
    const draft = await prisma.jobStatus.findUniqueOrThrow({ where: { value: "draft" } });
    const archived = await prisma.jobStatus.findUniqueOrThrow({ where: { value: "archived" } });

    const activeJob = await prisma.job.create({
      data: {
        userId,
        description: "Build TypeScript backend services",
        jobType: "Full-time",
        createdAt: new Date("2026-01-05T10:00:00.000Z"),
        statusId: draft.id,
        jobTitleId: lookups.title.id,
        companyId: lookups.company.id,
        locationId: lookups.location.id,
        jobSourceId: lookups.source.id,
        applied: true,
        salaryRange: "30k-50k",
      },
    });
    await prisma.job.create({
      data: {
        userId,
        description: "archived posting",
        jobType: "Full-time",
        createdAt: new Date("2026-01-04T10:00:00.000Z"),
        statusId: archived.id,
        jobTitleId: lookups.title.id,
        companyId: lookups.company.id,
      },
    });
    await prisma.job.create({
      data: {
        userId: otherUserId,
        description: "other user posting",
        jobType: "Full-time",
        createdAt: new Date("2026-01-03T10:00:00.000Z"),
        statusId: draft.id,
        jobTitleId: otherLookups.title.id,
        companyId: otherLookups.company.id,
      },
    });
    await prisma.interview.create({
      data: { jobId: activeJob.id, createdAt: new Date("2026-01-08T10:00:00.000Z") },
    });

    const questionFolder = await prisma.questionFolder.create({
      data: {
        userId,
        name: "青年力量1面",
        nameKey: "青年力量1面",
      },
    });
    await prisma.question.create({
      data: {
        createdBy: userId,
        question: "Tell me about a TypeScript migration",
        answer: "Use strict incremental migration",
        folderId: questionFolder.id,
        category: "engineering",
        sourceKind: "USER",
        locale: "en",
      },
    });
    await prisma.question.create({
      data: { createdBy: userId, question: "inactive", isActive: false },
    });
    await prisma.question.create({
      data: { createdBy: userId, question: "soft deleted", deletedAt: new Date() },
    });
    await prisma.question.create({
      data: { createdBy: otherUserId, question: "other user question" },
    });

    await prisma.task.create({
      data: { userId, title: "Prepare interview", status: "in-progress", priority: 1 },
    });
    await prisma.task.create({
      data: { userId: otherUserId, title: "Other user task" },
    });

    const profile = await prisma.profile.create({ data: { userId } });
    await prisma.resume.create({
      data: { profileId: profile.id, title: "Legacy backend resume" },
    });
  }, 180_000);

  afterAll(async () => {
    await resetDisposableDb(prisma).catch(() => undefined);
    await prisma.$disconnect();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  });

  it("runs cross-table joins and aggregates with zero cross-user leakage", async () => {
    const result = expectOk(await run(
      userId,
      `SELECT j.title, j.company, j.status, COUNT(i.interviewId) AS interviewCount
       FROM v_active_jobs j
       LEFT JOIN v_interviews i ON i.jobId = j.jobId
       GROUP BY j.jobId, j.title, j.company, j.status
       ORDER BY j.title`,
    ));
    expect(result.families).toEqual({ jobs: "legacy", resumes: "legacy" });
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      title: "Backend Engineer",
      company: "Acme",
      status: "draft",
      interviewCount: 1,
    });
    expect(JSON.stringify(result.rows)).not.toContain("other user");

    const aggregate = expectOk(await run(
      userId,
      `SELECT
         (SELECT COUNT(*) FROM v_tasks) AS taskCount,
         (SELECT COUNT(*) FROM v_questions) AS questionCount,
         (SELECT COUNT(*) FROM v_resumes) AS resumeCount`,
    ));
    expect(aggregate.rows[0]).toMatchObject({ taskCount: 1, questionCount: 1, resumeCount: 1 });
  });

  it("executes through the in-app tool wrapper with injected isolated dependencies", async () => {
    const definition = buildQueryWorkspaceSqlTool(userId, {
      db: prisma,
      databasePath: dbPath,
      env: {} as unknown as NodeJS.ProcessEnv,
    });
    const output = await definition.execute?.(
      { sql: "SELECT COUNT(*) AS count FROM v_active_jobs" },
      {} as never,
    );
    expect(output).toMatchObject({ status: "ok", rowCount: 1 });
    expect((output as { rows?: Array<Record<string, unknown>> }).rows?.[0]?.count).toBe(1);
  });

  it("excludes archived jobs and soft-deleted or inactive questions", async () => {
    const jobs = expectOk(await run(userId, "SELECT title, status FROM v_active_jobs"));
    expect(jobs.rows).toHaveLength(1);
    expect(JSON.stringify(jobs.rows)).not.toContain("archived posting");
    const questions = expectOk(await run(userId, "SELECT question, folderName FROM v_questions"));
    expect(questions.rows).toEqual([
      { question: "Tell me about a TypeScript migration", folderName: "青年力量1面" },
    ]);
  });

  it("returns structured invalid_sql for direct sensitive/raw table access", async () => {
    for (const table of ["User", "NotionConnection", "EmailConnection", "FeishuConnection", "sqlite_master"]) {
      const result = await run(userId, `SELECT * FROM ${table}`);
      expect(result.status).toBe("invalid_sql");
      if (result.status === "invalid_sql") expect(result.error).toContain("not exposed");
    }
  });

  it("self-heals bad column names with the real virtual-view column list", async () => {
    const result = await run(userId, "SELECT no_such_column FROM v_tasks");
    expect(result.status).toBe("sql_error");
    if (result.status === "sql_error") {
      expect(result.error).toContain("no such column");
      expect(result.message).toContain("virtual view columns");
      expect(result.availableColumns.v_tasks).toContain("dueOn");
      expect(result.availableColumns.v_active_jobs).toContain("jobId");
    }
  });

  it("enforces the 50-row cap honestly", async () => {
    await prisma.task.createMany({
      data: Array.from({ length: 55 }, (_, index) => ({
        userId,
        title: `bulk-${String(index).padStart(2, "0")}`,
      })),
    });
    const result = expectOk(await run(userId, "SELECT title FROM v_tasks ORDER BY title"));
    expect(result.rows).toHaveLength(50);
    expect(result.rowCount).toBe(50);
    expect(result.truncated).toBe(true);
  });

  it("keeps serialized rows within 16KB", async () => {
    await prisma.task.create({
      data: { userId, title: "huge", description: "x".repeat(30_000) },
    });
    const result = expectOk(await run(userId, "SELECT description FROM v_tasks WHERE title = 'huge'"));
    expect(Buffer.byteLength(JSON.stringify(result.rows), "utf8")).toBeLessThanOrEqual(WORKSPACE_SQL_MAX_BYTES);
    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(WORKSPACE_SQL_MAX_BYTES);
    expect(result.bytesTruncated).toBe(true);
  });

  it("hard-stops recursive queries at the execution timeout", async () => {
    const result = await run(
      userId,
      "WITH RECURSIVE x(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM x) SELECT COUNT(*) FROM x",
      180,
    );
    expect(result.status).toBe("timeout");
    if (result.status === "timeout") expect(result.timeoutMs).toBe(180);
  }, 10_000);
});

describe("query_workspace_sql canonical fresh-native isolated SQLite", () => {
  const ctx = makeTestDbUrl();
  const prisma = new PrismaClient({ datasources: { db: { url: ctx.url } } });
  let userId = "";
  let otherUserId = "";
  const dbPath = ctx.url.slice("file:".length);

  async function run(user: string, sql: string) {
    return executeWorkspaceSqlQuery({
      userId: user,
      sql,
      db: prisma,
      databasePath: dbPath,
      env: CANONICAL_ENV,
    });
  }

  beforeAll(async () => {
    pushSchema(ctx.url);
    userId = await seedAccount(prisma, "workspace-sql-canonical@example.com");
    otherUserId = await seedAccount(prisma, "workspace-sql-canonical-other@example.com");
    await prisma.abMigrationState.create({
      data: {
        migrationKey: "vocatrya-ab-fresh-native-v1",
        status: "FRESH_READY",
        verifiedAt: new Date(),
      },
    });

    const lookups = await createOwnedLookups(prisma, userId);
    const otherLookups = await createOwnedLookups(prisma, otherUserId);
    const active = await prisma.jobOpportunity.create({
      data: {
        userId,
        companyId: lookups.company.id,
        title: "Canonical Backend Engineer",
        status: "ACTIVE",
        locationText: "Shanghai",
        employmentType: "Full-time",
        sourceLabel: "Company site",
        salaryText: "40k-60k",
        recruitmentCohort: "2026spring",
      },
    });
    const jd = await prisma.jobDescriptionVersion.create({
      data: {
        jobOpportunityId: active.id,
        versionNumber: 1,
        rawContent: "Canonical TypeScript backend posting",
        capturedAt: new Date(),
        contentHash: "hash-canonical-active",
      },
    });
    await prisma.jobOpportunity.update({
      where: { id: active.id },
      data: { currentJdVersionId: jd.id },
    });
    await prisma.jobOpportunity.create({
      data: {
        userId,
        companyId: lookups.company.id,
        title: "Archived canonical job",
        status: "ACTIVE",
        archivedAt: new Date(),
      },
    });
    await prisma.jobOpportunity.create({
      data: {
        userId: otherUserId,
        companyId: otherLookups.company.id,
        title: "Other canonical job",
        status: "ACTIVE",
      },
    });

    const attempt = await prisma.applicationAttempt.create({
      data: {
        userId,
        jobOpportunityId: active.id,
        channelLabel: "USER",
        currentStageCategory: "INTERVIEW",
        outcome: "ACTIVE",
      },
    });
    const step = await prisma.applicationProcessStep.create({
      data: {
        applicationAttemptId: attempt.id,
        category: "INTERVIEW",
        label: "一面",
        status: "COMPLETED",
        sortOrder: 10,
        scheduledAt: new Date("2026-02-03T10:00:00.000Z"),
        completedAt: new Date("2026-02-03T11:00:00.000Z"),
      },
    });
    await prisma.applicationInterviewDetail.create({
      data: {
        applicationProcessStepId: step.id,
        interviewFormat: "视频",
        reflectionText: "Need clearer distributed-system examples",
        reflectionCompletedAt: new Date("2026-02-03T12:00:00.000Z"),
      },
    });

    const variant = await prisma.resumeVariant.create({
      data: { userId, name: "Canonical backend resume", targetJobOpportunityId: active.id },
    });
    const version = await prisma.resumeVariantVersion.create({
      data: {
        resumeVariantId: variant.id,
        versionNumber: 1,
        status: "DRAFT",
        locale: "zh",
        headerSnapshot: JSON.stringify({ name: "Test User" }),
        label: "v1",
      },
    });
    await prisma.resumeVariant.update({
      where: { id: variant.id },
      data: { currentVersionId: version.id },
    });
    const section = await prisma.resumeVariantSection.create({
      data: { resumeVariantVersionId: version.id, title: "Experience", sortOrder: 10 },
    });
    const item = await prisma.resumeVariantSectionItem.create({
      data: { resumeVariantSectionId: section.id, itemKind: "CUSTOM", sortOrder: 10 },
    });
    await prisma.resumeExpression.create({
      data: {
        resumeVariantSectionItemId: item.id,
        kind: "BULLET",
        content: "Built a local-first TypeScript job tracker",
        sortOrder: 10,
      },
    });
    await prisma.resumeVariant.create({
      data: { userId, name: "Archived canonical resume", archivedAt: new Date() },
    });
    await prisma.resumeVariant.create({
      data: { userId: otherUserId, name: "Other canonical resume" },
    });
  }, 180_000);

  afterAll(async () => {
    await resetDisposableDb(prisma).catch(() => undefined);
    await prisma.$disconnect();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  });

  it("uses canonical jobs/interviews/resumes and supports cross-view joins", async () => {
    const result = expectOk(await run(
      userId,
      `SELECT j.title, j.status, j.description, j.createdAt, i.label, i.format, i.reflectionText,
              r.title AS resumeTitle, r.contentText
       FROM v_active_jobs j
       LEFT JOIN v_interviews i ON i.jobId = j.jobId
       LEFT JOIN v_resumes r ON r.targetJobId = j.jobId
       ORDER BY j.title`,
    ));
    expect(result.families).toEqual({ jobs: "canonical", resumes: "canonical" });
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      title: "Canonical Backend Engineer",
      status: "interview",
      description: "Canonical TypeScript backend posting",
      label: "一面",
      format: "视频",
      reflectionText: "Need clearer distributed-system examples",
      resumeTitle: "Canonical backend resume",
    });
    expect(String(result.rows[0].contentText)).toContain("local-first TypeScript");
    expect(String(result.rows[0].createdAt ?? "")).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(JSON.stringify(result.rows)).not.toContain("Other canonical");
  });

  it("excludes archived canonical jobs and resume variants", async () => {
    const jobs = expectOk(await run(userId, "SELECT title FROM v_active_jobs"));
    expect(jobs.rows.map(row => row.title)).toEqual(["Canonical Backend Engineer"]);
    const resumes = expectOk(await run(userId, "SELECT title FROM v_resumes"));
    expect(resumes.rows.map(row => row.title)).toEqual(["Canonical backend resume"]);
  });

  it("fails closed instead of fabricating data when runtime state is blocked", async () => {
    await prisma.abMigrationState.updateMany({
      data: { status: "IN_PROGRESS", verifiedAt: null },
    });
    const result = await run(userId, "SELECT COUNT(*) AS count FROM v_active_jobs");
    expect(result.status).toBe("unavailable");
    if (result.status === "unavailable") expect(result.reason).toContain("blocked");
    await prisma.abMigrationState.updateMany({
      data: { status: "FRESH_READY", verifiedAt: new Date() },
    });
  });

  it("preserves millisecond timestamps and SQLite TEXT timestamps without 1970 coercion", async () => {
    const msTask = await prisma.task.create({
      data: {
        userId,
        title: "ms-precision-task",
        dueDate: new Date("2026-02-03T10:00:00.456Z"),
      },
    });
    const textTask = await prisma.task.create({
      data: { userId, title: "text-ts-task" },
    });
    await prisma.$executeRawUnsafe(
      `UPDATE "Task" SET createdAt = '2026-02-03 10:00:00' WHERE id = ?`,
      textTask.id,
    );

    const result = expectOk(
      await run(
        userId,
        `SELECT title, dueAt, createdAt FROM v_tasks WHERE title IN ('ms-precision-task', 'text-ts-task') ORDER BY title`,
      ),
    );
    expect(result.rows).toHaveLength(2);
    const msRow = result.rows.find((row) => row.title === "ms-precision-task");
    const textRow = result.rows.find((row) => row.title === "text-ts-task");
    expect(msRow?.dueAt).toBe("2026-02-03T10:00:00.456Z");
    expect(textRow?.createdAt).toBe("2026-02-03 10:00:00");
    await prisma.task.deleteMany({ where: { id: { in: [msTask.id, textTask.id] } } });
  });

  it("rejects table-valued function syntax in FROM/JOIN even if aliased as CTE", async () => {
    const result = await run(
      userId,
      "WITH pragma_table_info AS (SELECT 1) SELECT * FROM pragma_table_info('User')",
    );
    expect(result.status).toBe("invalid_sql");
  });
});
