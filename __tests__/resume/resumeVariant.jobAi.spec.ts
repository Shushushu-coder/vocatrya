// @vitest-environment node
import fs from "node:fs";
import { PrismaClient } from "@prisma/client";
import {
  AB_MIGRATION_STATUS,
  AB_ROLLOUT_SCOPE_ENV,
  AB_RUNTIME_FEATURE_ENV,
  RESUME_EXPRESSION_KIND,
  RESUME_SECTION_ITEM_KIND,
  ResumeVariantService,
  writeInstanceMigrationState,
} from "@/lib/career";
import { generateResumeExpressionPolish } from "@/lib/career/resumeExpressionPolish";
import { getResumeTargetJobCompareData } from "@/lib/career/resumeJobCompare";
import {
  makeTestDbUrl,
  pushSchema,
  resetDisposableDb,
  seedAccount,
} from "../helpers/backupTestDb";

const FEATURE_ON = { ...process.env, [AB_RUNTIME_FEATURE_ENV]: "true", [AB_ROLLOUT_SCOPE_ENV]: "full" };
const ctx = makeTestDbUrl();
const prisma = new PrismaClient({ datasources: { db: { url: ctx.url } } });

let userId: string;
let companyId: string;

beforeAll(() => {
  pushSchema(ctx.url);
}, 120_000);

afterAll(async () => {
  await prisma.$disconnect();
  try {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  } catch {
    // Windows temp cleanup can lag behind SQLite handles.
  }
});

beforeEach(async () => {
  await resetDisposableDb(prisma);
  userId = await seedAccount(prisma, `rw2-job-ai-${Date.now()}@example.com`);
  companyId = (
    await prisma.company.create({
      data: { label: "Acme", value: `acme-rw2-${Date.now()}`, createdBy: userId },
    })
  ).id;
  await writeInstanceMigrationState(prisma, {
    status: AB_MIGRATION_STATUS.COMPLETED,
    completedAt: new Date(),
    verifiedAt: new Date(),
  });
});

function variants(owner = userId) {
  return new ResumeVariantService(prisma, owner, FEATURE_ON);
}

async function seedGraph(name = "General") {
  const service = variants();
  const variant = await service.createVariant({ name });
  const section = await service.createSection({ versionId: variant.currentVersionId!, title: "Experience" });
  const item = await service.createSectionItem({
    sectionId: section.id,
    itemKind: RESUME_SECTION_ITEM_KIND.MANUAL,
  });
  const expression = await service.createExpression({
    itemId: item.id,
    content: "Shipped the project.",
    kind: RESUME_EXPRESSION_KIND.BULLET,
  });
  return { service, variant, section, item, expression };
}

async function seedJobWithAnalysis(title = "Frontend Engineer") {
  const job = await prisma.jobOpportunity.create({
    data: { userId, companyId, title },
  });
  const jd = await prisma.jobDescriptionVersion.create({
    data: {
      jobOpportunityId: job.id,
      versionNumber: 1,
      rawContent: "岗位职责\n负责前端系统建设\n任职要求\n熟悉 React 与 TypeScript\n具备性能优化经验",
      capturedAt: new Date("2026-01-01T00:00:00Z"),
      contentHash: `hash-${job.id}`,
    },
  });
  await prisma.jobOpportunity.update({
    where: { id: job.id },
    data: { currentJdVersionId: jd.id },
  });
  const parse = await prisma.jobDescriptionParse.create({
    data: {
      jobDescriptionVersionId: jd.id,
      schemaVersion: "v1",
      parserVersion: "test",
      structuredData: "{}",
      parseStatus: "COMPLETED",
      inputHash: `input-${job.id}`,
    },
  });
  const analysis = await prisma.matchAnalysis.create({
    data: {
      userId,
      jobOpportunityId: job.id,
      jobDescriptionParseId: parse.id,
      analysisType: "DEEP_MATCH",
      inputHash: `analysis-${job.id}`,
      analysisSchemaVersion: "v1",
      status: "COMPLETED",
      completedAt: new Date("2026-01-02T00:00:00Z"),
      deepMatchDetail: {
        create: {
          overallSummary: "Overall",
          overallScore: 82,
          gaps: "缺少性能优化量化结果",
          resumeOptimizationOpportunities: "补充 React 性能优化成果",
        },
      },
    },
  });
  return { job, jd, parse, analysis };
}

describe("RW2 job-targeted resume service behavior", () => {
  it("duplicates a customization with target-job provenance and validates analysis ownership", async () => {
    const { service, variant } = await seedGraph();
    const { job, jd, analysis } = await seedJobWithAnalysis();

    const copy = await service.duplicateVariant({
      sourceVariantId: variant.id,
      name: "General - Acme·Frontend Engineer",
      targetJobOpportunityId: job.id,
      sourceMatchAnalysisId: analysis.id,
    });

    expect(copy.targetJobOpportunityId).toBe(job.id);
    const copiedVersion = copy.versions.find((row) => row.id === copy.currentVersionId) ?? copy.versions[0];
    expect(copiedVersion?.targetJdVersionId).toBe(jd.id);
    expect(copiedVersion?.sourceMatchAnalysisId).toBe(analysis.id);

    const otherJob = await prisma.jobOpportunity.create({
      data: { userId, companyId, title: "Other Job" },
    });
    await expect(
      service.duplicateVariant({
        sourceVariantId: variant.id,
        name: "Mismatch",
        targetJobOpportunityId: otherJob.id,
        sourceMatchAnalysisId: analysis.id,
      }),
    ).rejects.toMatchObject({ code: "MATCH_ANALYSIS_TARGET_MISMATCH" });
  });

  it("clears inherited provenance for explicit job customization without a source analysis", async () => {
    const { service, variant } = await seedGraph();
    const first = await seedJobWithAnalysis("First Job");
    await prisma.resumeVariantVersion.update({
      where: { id: variant.currentVersionId! },
      data: { targetJdVersionId: first.jd.id, sourceMatchAnalysisId: first.analysis.id },
    });
    const secondJob = await prisma.jobOpportunity.create({
      data: { userId, companyId, title: "Second Job" },
    });

    const copy = await service.duplicateVariant({
      sourceVariantId: variant.id,
      name: "Clean customization",
      targetJobOpportunityId: secondJob.id,
      sourceMatchAnalysisId: null,
      targetJdVersionId: null,
    });
    const copiedVersion = copy.versions.find((row) => row.id === copy.currentVersionId) ?? copy.versions[0];
    expect(copiedVersion?.targetJdVersionId).toBeNull();
    expect(copiedVersion?.sourceMatchAnalysisId).toBeNull();
  });

  it("sorts submittable resumes by job customization, default resume, then recency", async () => {
    const service = variants();
    const { job } = await seedJobWithAnalysis();
    const ordinary = await service.createVariant({ name: "Ordinary" });
    const target = await service.createVariant({ name: "Targeted" });
    const fallback = await service.createVariant({ name: "Default" });
    await prisma.resumeVariant.update({ where: { id: target.id }, data: { targetJobOpportunityId: job.id, updatedAt: new Date("2026-01-01T00:00:00Z") } });
    await prisma.resumeVariant.update({ where: { id: ordinary.id }, data: { updatedAt: new Date("2026-01-03T00:00:00Z") } });
    await prisma.user.update({ where: { id: userId }, data: { defaultResumeVariantId: fallback.id } });

    const rows = await service.listSubmittableVersions({ jobOpportunityId: job.id });
    expect(rows.map((row) => row.id)).toEqual([target.id, fallback.id, ordinary.id]);
    expect(rows[0]).toMatchObject({ isDefault: false, targetJobOpportunityId: job.id });
    expect(rows[1]).toMatchObject({ isDefault: true });
    expect(rows[0]?.versions[0]).toMatchObject({ currentVersion: true, sectionCount: 0 });
  });

  it("loads JD core requirements and only the latest valid non-stale deep-match gaps", async () => {
    const { job, jd, analysis } = await seedJobWithAnalysis();
    await prisma.matchAnalysis.update({
      where: { id: analysis.id },
      data: { createdAt: new Date("2026-01-02T00:00:00Z") },
    });
    const data = await getResumeTargetJobCompareData(userId, job.id, prisma);
    expect(data.job.title).toBe("Frontend Engineer");
    expect(data.jd?.id).toBe(jd.id);
    expect(data.jd?.coreSummary).toContain("熟悉 React 与 TypeScript");
    expect(data.jd?.coreSummary).not.toContain("负责前端系统建设");
    expect(data.deepMatch).toMatchObject({
      id: analysis.id,
      gaps: "缺少性能优化量化结果",
      resumeOptimizationOpportunities: "补充 React 性能优化成果",
    });
  });
});

describe("RW2 controlled expression polish", () => {
  it("limits prompt context to the draft item, redacts sensitive data, and parses candidates", async () => {
    const { service, variant, item, expression } = await seedGraph();
    const { job } = await seedJobWithAnalysis();
    await prisma.resumeVariant.update({ where: { id: variant.id }, data: { targetJobOpportunityId: job.id } });
    const material = await prisma.careerMaterialItem.create({
      data: {
        userId,
        type: "PROJECT",
        title: "Platform Project",
        verificationStatus: "USER_CONFIRMED",
      },
    });
    await prisma.careerEvidence.createMany({
      data: [
        {
          materialItemId: material.id,
          kind: "METRIC",
          content: "Confirmed evidence with phone 13812345678",
          metricText: "提升 30%",
          verificationStatus: "USER_CONFIRMED",
        },
        {
          materialItemId: material.id,
          kind: "FACT",
          content: "UNCONFIRMED_SECRET_EVIDENCE",
          verificationStatus: "USER_AUTHORED",
        },
      ],
    });
    await prisma.resumeVariantSectionItem.update({
      where: { id: item.id },
      data: { careerMaterialItemId: material.id },
    });
    await prisma.resumeExpression.update({
      where: { id: expression.id },
      data: { content: "Led migration; contact me at person@example.com or 13812345678." },
    });

    let prompt = "";
    const outcome = await generateResumeExpressionPolish(
      { userId, expressionId: expression.id, instruction: "MATCH_JD" },
      {
        dbClient: prisma,
        resolveConfig: (async () => ({
          status: "RESOLVED",
          purpose: "RESUME",
          source: "BUSINESS_ASSIGNMENT",
          assignmentId: "assignment-1",
          connectionId: "connection-1",
          model: "test-model",
          provider: "OPENAI",
          backendKind: "API_KEY",
        })) as never,
        execText: async (input) => {
          prompt = input.prompt;
          return {
            text: JSON.stringify({
              candidates: [
                { text: "主导前端迁移并补充 React 性能优化成果 [补充具体提升比例]", changeSummary: "贴合 JD 并保留量化占位" },
              ],
            }),
          };
        },
      },
    );

    expect(service).toBeDefined();
    expect(outcome).toEqual({
      status: "OK",
      candidates: [
        { text: "主导前端迁移并补充 React 性能优化成果 [补充具体提升比例]", changeSummary: "贴合 JD 并保留量化占位" },
      ],
    });
    expect(prompt).toContain("Confirmed evidence with phone [已隐藏手机号]");
    expect(prompt).toContain("提升 30%");
    expect(prompt).not.toContain("UNCONFIRMED_SECRET_EVIDENCE");
    expect(prompt).not.toContain("person@example.com");
    expect(prompt).not.toContain("13812345678");
    expect(prompt).toContain("[已隐藏邮箱]");
    expect(prompt).toContain("熟悉 React 与 TypeScript");
    expect(prompt).toContain("严禁编造");
    expect(prompt).toContain("[补充具体提升比例]");
  });
});
