// @vitest-environment node
// Route-level round trip for the account-login AI import closure — the
// durable EXECUTED attempt replays the settled parse result locally, so
// preview → per-item exclusion → confirm → reopen runs through the REAL
// attempt, approval and persistence services with no model call. Only
// transport edges (auth, file extraction, preprocessing, rate limit) are
// stubbed.
import { NextRequest } from "next/server";

const ctx = await vi.hoisted(async () => {
  const { makeResumeExportTestContext } = await import("../helpers/resumeExportTestDb");
  return makeResumeExportTestContext();
});
vi.mock("@/lib/db", async () => {
  const { PrismaClient } = await import("@prisma/client");
  return { default: new PrismaClient({ datasources: { db: { url: ctx.url } } }) };
});
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/ai/import/extract-text", async (original) => ({
  ...await original<typeof import("@/lib/ai/import/extract-text")>(),
  extractText: vi.fn(async () => ({ success: true, data: { text: importRawText, truncated: false } })),
}));
vi.mock("@/lib/ai/tools/preprocessing", () => ({
  preprocessText: vi.fn(async () => ({ success: true, data: { normalizedText: importRawText } })),
}));
vi.mock("@/lib/ai/rate-limiter", () => ({ checkRateLimit: () => ({ allowed: true }) }));

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import db from "@/lib/db";
import { auth } from "@/auth";
import { POST } from "@/app/api/profile/resume-import/route";
import { extractText } from "@/lib/ai/import/extract-text";
import { activateFreshAbNative } from "@/lib/career/freshActivation";
import { ResumeVariantService } from "@/lib/career/resumeVariantService";
import { parseResumeItemMetaSnapshot } from "@/lib/career/resumeItemMeta";
import { importFixture, importItem, importRawText } from "../helpers/canonicalImportFixture";

const env: NodeJS.ProcessEnv = { NODE_ENV: "test" };
let userId: string;
let connectionId: string;
const requestSha = createHash("sha256").update(importRawText).digest("hex");

const upload = (requestId: string) => {
  const form = new FormData();
  form.set("file", new File(["%PDF-roundtrip"], "Synthetic.pdf", { type: "application/pdf" }));
  form.set("requestId", requestId);
  return new NextRequest("http://localhost/api/profile/resume-import", { method: "POST", body: form });
};
const confirm = (body: unknown) => new NextRequest("http://localhost/api/profile/resume-import", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
const seedExecutedAttempt = (requestId: string) => db.resumeImportAttempt.create({ data: {
  id: requestId, userId, requestSha, state: "EXECUTED",
  resultJson: JSON.stringify(importFixture),
  resolvedConnectionId: connectionId, resolvedModel: "test-model",
} });

beforeAll(async () => {
  await activateFreshAbNative(db);
  userId = (await db.user.create({ data: { name: "Roundtrip", email: "roundtrip@example.com", password: "test" } })).id;
  connectionId = (await db.aIConnection.create({ data: { userId, provider: "CODEX", backendKind: "CODEX_CLI", displayName: "Test" } })).id;
});
beforeEach(() => {
  vi.mocked(auth).mockResolvedValue({ user: { id: userId } } as never);
});
afterAll(async () => {
  await db.$disconnect();
  expect(path.relative(os.tmpdir(), ctx.dir)).not.toMatch(/^\.\./);
  await fs.rm(ctx.dir, { recursive: true, force: true });
});

it("upload replays the settled parse; excluded items never persist and reopen reads back the kept subset", async () => {
  const requestId = randomUUID();
  await seedExecutedAttempt(requestId);

  const previewResponse = await POST(upload(requestId));
  expect(previewResponse.status).toBe(200);
  const preview = await previewResponse.json();
  expect(preview.previewRefs).toEqual(["s0.it0", "s1.it0", "s2.it0", "s3.it0"]);
  expect(typeof preview.approval).toBe("string");
  // Preview must not persist anything.
  expect(await db.resumeVariant.count()).toBe(0);
  expect(await db.careerMaterialItem.count()).toBe(0);

  // Exclude the internship item and the profile backfill.
  const confirmResponse = await POST(confirm({
    approval: preview.approval,
    excludedItemRefs: ["s1.it0"],
    excludeProfileImport: true,
  }));
  expect(confirmResponse.status).toBe(200);
  const { variantId } = await confirmResponse.json();
  expect(variantId).toBe(requestId);

  // Excluded facts never reach the database; kept items persist intact.
  expect(await db.careerMaterialItem.count()).toBe(3);
  expect(await db.careerMaterialItem.count({ where: { type: "INTERNSHIP" } })).toBe(0);
  expect(await db.candidateProfile.findUnique({ where: { userId } })).toBeNull();
  const attempt = await db.resumeImportAttempt.findUniqueOrThrow({ where: { id: requestId } });
  expect(attempt.state).toBe("CONFIRMED");
  expect(attempt.confirmedSelectionSha).toMatch(/^[0-9a-f]{64}$/);

  // Reopen: the kept graph reads back exactly — sections, items, expressions.
  const variant = await db.resumeVariant.findUniqueOrThrow({ where: { id: variantId } });
  const version = await new ResumeVariantService(db, userId, env).getVersion(variant.currentVersionId!);
  const titles = version.sections.map((section) => section.title);
  expect(titles).toEqual(["教育经历", "项目经历", "技能"]);
  expect(titles).not.toContain("实习经历");
  const contents = version.sections.flatMap((section) => section.items)
    .flatMap((item) => item.expressions.map((expression) => expression.content)).join("\n");
  expect(contents).toContain("订单系统");
  expect(contents).not.toContain("某科技公司");

  // The same selection replays to the same variant; a changed selection is refused.
  const replay = await POST(confirm({
    approval: preview.approval,
    excludedItemRefs: ["s1.it0"],
    excludeProfileImport: true,
  }));
  expect(replay.status).toBe(200);
  expect((await replay.json()).variantId).toBe(variantId);
  expect(await db.resumeVariant.count()).toBe(1);
  const changed = await POST(confirm({ approval: preview.approval, excludedItemRefs: ["s2.it0"] }));
  expect(changed.status).toBe(409);
  expect((await changed.json()).code).toBe("IMPORT_CONFIRMATION_IMMUTABLE");
  expect(await db.resumeVariant.count()).toBe(1);
});

it("dedupes new education and project draft displays while preserving source text and evidence", async () => {
  const educationHeader = "某大学 硕士 计算机科学 2022.9-2026.6 QS前100 211工程";
  const educationSummary = "课程：数据结构、操作系统 · 雅思 7.0 · 专业排名 前 5%";
  const educationResearch = "研究方向：分布式系统";
  const educationSource = `${educationHeader}\n${educationSummary}\n${educationResearch}`;
  const projectHeader = "订单系统 后端负责人 2025.3至今 项目定位：订单中台";
  const techStack = "技术栈：TypeScript, PostgreSQL";
  const projectMetric = "负责订单查询接口，P95 从 480ms 降至 120ms";
  const projectSource = `${projectHeader}\n${techStack}\n${projectMetric}`;
  const parsed = {
    profile: { fullName: null, headline: null, email: null, phone: null, address: null, linksData: null },
    profileSourceText: null,
    sections: [
      { title: "教育经历", items: [importItem("EDUCATION", "某大学", educationSource, {
        institution: "某大学", degree: "硕士", fieldOfStudy: "计算机科学", startDate: "2022.9", endDate: "2026.6",
      })] },
      { title: "项目经历", items: [importItem("PROJECT", "订单系统", projectSource, {
        role: "后端负责人", startDate: "2025.3", endDate: "至今",
      })] },
    ],
  };
  const raw = `教育经历\n${educationSource}\n项目经历\n${projectSource}`;
  const requestId = randomUUID();
  await db.resumeImportAttempt.create({ data: {
    id: requestId,
    userId,
    requestSha: createHash("sha256").update(raw).digest("hex"),
    state: "EXECUTED",
    resultJson: JSON.stringify(parsed),
    resolvedConnectionId: connectionId,
    resolvedModel: "test-model",
  } });
  vi.mocked(extractText).mockResolvedValueOnce({ success: true, data: { text: raw, truncated: false } });

  const previewResponse = await POST(upload(requestId));
  expect(previewResponse.status).toBe(200);
  const preview = await previewResponse.json();
  const confirmResponse = await POST(confirm({ approval: preview.approval }));
  expect(confirmResponse.status).toBe(200);

  const items = await db.resumeVariantSectionItem.findMany({
    where: { section: { version: { resumeVariantId: requestId } } },
    include: {
      careerMaterialItem: true,
      expressions: { orderBy: { sortOrder: "asc" }, include: { evidenceLinks: true } },
    },
  });
  const education = items.find((item) => item.itemKind === "EDUCATION");
  const project = items.find((item) => item.itemKind === "PROJECT");
  expect(education).toBeTruthy();
  expect(project).toBeTruthy();

  expect(parseResumeItemMetaSnapshot(education!.itemMetaSnapshot)).toMatchObject({
    primaryTitle: "某大学",
    secondaryTitle: "硕士 · 计算机科学",
    dateRangeText: "2022.09 – 2026.06",
    summaryLine: educationSummary,
  });
  expect(education!.expressions.map((expression) => expression.content)).toEqual([
    "QS前100 211工程",
    educationResearch,
  ]);
  expect(education!.careerMaterialItem?.notes).toBe(educationSource);
  expect(await db.careerEvidence.count({ where: { materialItemId: education!.careerMaterialItemId! } })).toBe(2);
  expect(education!.expressions[1].evidenceLinks.map((link) => link.evidenceContentSnapshot)).toEqual([educationResearch]);

  expect(parseResumeItemMetaSnapshot(project!.itemMetaSnapshot)).toMatchObject({
    primaryTitle: "订单系统",
    secondaryTitle: "后端负责人",
    dateRangeText: "2025.03 – 至今",
    summaryLine: techStack,
  });
  expect(project!.expressions.map((expression) => expression.content)).toEqual([
    "项目定位：订单中台",
    projectMetric,
  ]);
  expect(project!.careerMaterialItem?.notes).toBe(projectSource);
  expect(await db.careerEvidence.count({ where: { materialItemId: project!.careerMaterialItemId! } })).toBe(2);
  expect(project!.expressions[1].evidenceStatus).toBe("LINKED");
  expect(project!.expressions[1].evidenceLinks.map((link) => link.evidenceContentSnapshot)).toEqual([projectMetric]);
});

it("an unsettled attempt surfaces AI_NOT_CONFIGURED with zero writes when no RESUME assignment exists", async () => {
  const requestId = randomUUID();
  const variantsBefore = await db.resumeVariant.count();
  await db.resumeImportAttempt.create({ data: { id: requestId, userId, requestSha, state: "PENDING" } });
  const response = await POST(upload(requestId));
  expect(response.status).toBe(502);
  expect((await response.json()).code).toBe("AI_NOT_CONFIGURED");
  expect(await db.resumeVariant.count()).toBe(variantsBefore);
  // NOT_CONFIGURED is not an invocation failure — the attempt stays retriable
  // so the same requestId succeeds once an assignment exists.
  expect((await db.resumeImportAttempt.findUniqueOrThrow({ where: { id: requestId } })).state).toBe("PENDING");
});
