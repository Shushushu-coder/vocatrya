// @vitest-environment node
import fs from "node:fs";
import { PrismaClient } from "@prisma/client";
import {
  AB_MIGRATION_STATUS,
  AB_ROLLOUT_SCOPE_ENV,
  AB_RUNTIME_FEATURE_ENV,
  CareerMaterialService,
  EVIDENCE_STATUS,
  ResumeVariantService,
  parseResumeItemMetaSnapshot,
  parseResumeLayoutConfig,
  parseResumeHeaderSnapshot,
  writeInstanceMigrationState,
} from "@/lib/career";
import { makeTestDbUrl, pushSchema, resetDisposableDb, seedAccount } from "../helpers/backupTestDb";

const FEATURE_ON = { ...process.env, [AB_RUNTIME_FEATURE_ENV]: "true", [AB_ROLLOUT_SCOPE_ENV]: "full" };
const ctx = makeTestDbUrl();
const prisma = new PrismaClient({ datasources: { db: { url: ctx.url } } });
let userId: string;

beforeAll(() => {
  pushSchema(ctx.url);
}, 120_000);

afterAll(async () => {
  await prisma.$disconnect();
  try { fs.rmSync(ctx.dir, { recursive: true, force: true }); } catch {}
});

beforeEach(async () => {
  await resetDisposableDb(prisma);
  userId = await seedAccount(prisma, `rw2-${Date.now()}@example.com`);
  await writeInstanceMigrationState(prisma, {
    status: AB_MIGRATION_STATUS.COMPLETED,
    completedAt: new Date(),
    verifiedAt: new Date(),
  });
});

const variants = () => new ResumeVariantService(prisma, userId, FEATURE_ON);
const materials = () => new CareerMaterialService(prisma, userId, FEATURE_ON);

it("presets unarchived education materials as editable five-tuples in a new default-section resume", async () => {
  const education = await materials().create({
    type: "EDUCATION",
    title: "某大学",
    startDate: new Date(Date.UTC(2022, 8, 1)),
    endDate: new Date(Date.UTC(2026, 5, 1)),
    detail: {
      institution: "某大学",
      degree: "本科",
      fieldOfStudy: "计算机科学",
      locationText: "上海",
      gpaValue: 3.92,
      gpaScale: 4,
      rankText: "专业前 5%",
    },
  });
  const archived = await materials().create({ type: "EDUCATION", title: "已归档学校", detail: { institution: "已归档学校" } });
  await materials().archive(archived.id);

  const variant = await variants().createVariant({ name: " campus ", seedDefaultSections: true });
  const graph = await variants().getVersion(variant.currentVersionId!);
  const section = graph.sections.find((row) => row.systemKind === "EDUCATION");
  expect(section?.items).toHaveLength(1);
  expect(section?.items[0].careerMaterialItemId).toBe(education.id);
  expect(parseResumeItemMetaSnapshot(section?.items[0].itemMetaSnapshot)).toEqual({
    primaryTitle: "某大学",
    secondaryTitle: "本科 · 计算机科学",
    dateRangeText: "2022.09 – 2026.06",
    locationText: "上海",
    summaryLine: "GPA 3.92/4 · 专业前 5%",
  });
  expect(section?.items[0].materialTitleSnapshot).toBe("某大学 · 本科 · 计算机科学");
  expect(parseResumeLayoutConfig(graph.layoutConfig)).toMatchObject({
    template: "compact-cn",
    density: "compact",
    marginMm: 12,
    pageTarget: 1,
  });
});

it("maps attached materials, seeds notes only without evidence, and refreshes meta without touching bullets or the library", async () => {
  const service = variants();
  const material = await materials().create({
    type: "PROJECT",
    title: "订单系统",
    startDate: new Date(Date.UTC(2025, 2, 1)),
    endDate: new Date(Date.UTC(2025, 5, 1)),
    notes: "- 负责订单查询接口\n实现事务处理\n\n• 编写联调文档",
    detail: { roleTitle: "后端负责人", techStack: "TypeScript, PostgreSQL" },
  });
  const variant = await service.createVariant({ name: "General" });
  const section = await service.createSection({ versionId: variant.currentVersionId!, title: "项目经历", systemKind: "PROJECTS" });
  const item = await service.attachMaterialToSection(section.id, material.id);

  expect(parseResumeItemMetaSnapshot(item.itemMetaSnapshot)).toMatchObject({
    primaryTitle: "订单系统",
    secondaryTitle: "后端负责人",
    dateRangeText: "2025.03 – 2025.06",
    summaryLine: "技术栈：TypeScript, PostgreSQL",
  });
  let expressions = await prisma.resumeExpression.findMany({ where: { resumeVariantSectionItemId: item.id }, orderBy: { sortOrder: "asc" } });
  expect(expressions.map((row) => row.content)).toEqual(["负责订单查询接口", "实现事务处理", "编写联调文档"]);
  expect(expressions.every((row) => row.kind === "BULLET" && row.evidenceStatus === EVIDENCE_STATUS.UNLINKED)).toBe(true);

  await materials().update({ id: material.id, title: "订单系统素材新名", detail: { roleTitle: "核心开发者", techStack: "TypeScript, SQLite" } });
  await service.syncMaterialTitle(item.id);
  const synced = await prisma.resumeVariantSectionItem.findUniqueOrThrow({ where: { id: item.id } });
  expect(parseResumeItemMetaSnapshot(synced.itemMetaSnapshot)).toMatchObject({ secondaryTitle: "核心开发者", summaryLine: "技术栈：TypeScript, SQLite" });
  expect((await prisma.resumeExpression.findFirstOrThrow({ where: { resumeVariantSectionItemId: item.id, sortOrder: 0 } })).content).toBe("负责订单查询接口");

  await service.updateSectionItemMeta(item.id, {
    primaryTitle: "版本内项目名",
    secondaryTitle: "版本内角色",
    dateRangeText: "2025.03 – 2025.06",
    locationText: null,
    summaryLine: null,
  });
  const local = await prisma.resumeVariantSectionItem.findUniqueOrThrow({ where: { id: item.id } });
  expect(local.materialTitleSnapshot).toBe("版本内项目名 · 版本内角色");
  expect((await prisma.careerMaterialItem.findUniqueOrThrow({ where: { id: material.id } })).title).toBe("订单系统素材新名");

  const evidenceMaterial = await materials().create({ type: "SKILL", title: "TypeScript", notes: "notes 不应播种", detail: { skillName: "TypeScript" } });
  await prisma.careerEvidence.create({ data: { materialItemId: evidenceMaterial.id, kind: "SKILL_USAGE", content: "使用 TypeScript 交付项目" } });
  const skillItem = await service.attachMaterialToSection(section.id, evidenceMaterial.id);
  expressions = await prisma.resumeExpression.findMany({ where: { resumeVariantSectionItemId: skillItem.id } });
  expect(expressions.map((row) => row.content)).toEqual(["使用 TypeScript 交付项目"]);
  expect(expressions[0].evidenceStatus).toBe(EVIDENCE_STATUS.LINKED);
});

it("manually syncs education by material id, appends new entries and preserves handwritten content", async () => {
  const service = variants();
  const first = await materials().create({
    type: "EDUCATION",
    title: "第一大学",
    detail: { institution: "第一大学", degree: "本科", fieldOfStudy: "软件工程" },
  });
  const variant = await service.createVariant({ name: "General" });
  const section = await service.createSection({ versionId: variant.currentVersionId!, title: "教育经历", systemKind: "EDUCATION" });
  const linked = await service.attachMaterialToSection(section.id, first.id);
  const manual = await service.createSectionItem({ sectionId: section.id, itemKind: "EDUCATION" });
  await service.updateSectionItemMeta(manual.id, {
    primaryTitle: "手写学校",
    secondaryTitle: "手写专业",
    dateRangeText: "2020 – 2024",
    locationText: null,
    summaryLine: null,
  });
  await materials().update({ id: first.id, detail: { degree: "硕士", rankText: "前 10%" } });
  const second = await materials().create({
    type: "EDUCATION",
    title: "第二大学",
    detail: { institution: "第二大学", degree: "博士", fieldOfStudy: "数据库" },
  });

  const rows = await service.syncEducationSection(section.id);
  expect(rows).toHaveLength(3);
  const syncedLinked = rows.find((row) => row.id === linked.id);
  expect(parseResumeItemMetaSnapshot(syncedLinked?.itemMetaSnapshot)).toMatchObject({ primaryTitle: "第一大学", secondaryTitle: "硕士 · 软件工程", summaryLine: "前 10%" });
  const syncedManual = rows.find((row) => row.id === manual.id);
  expect(parseResumeItemMetaSnapshot(syncedManual?.itemMetaSnapshot)).toMatchObject({ primaryTitle: "手写学校", secondaryTitle: "手写专业" });
  expect(rows.some((row) => row.careerMaterialItemId === second.id)).toBe(true);
});

it("syncs only whitelisted non-sensitive profile header fields and never serializes sensitive identity data", async () => {
  await prisma.candidateProfile.create({ data: {
    userId,
    fullName: "陈启明",
    headline: "后端工程师",
    email: "chen@example.com",
    phone: "13900000000",
    address: "上海市",
    linksData: JSON.stringify(["https://example.com"]),
    wechatId: "wechat-chen",
    currentCity: "上海",
    graduationCohort: "2026届",
  } });
  await prisma.candidateSensitiveInfo.create({ data: { userId, idNumber: "SECRET-ID-NUMBER" } });
  await prisma.jobSearchPreference.create({ data: { userId, targetRoles: "后端开发工程师" } });
  const variant = await variants().createVariant({ name: "General" });

  const version = await variants().syncHeaderSnapshotFromProfile(variant.currentVersionId!);
  const header = parseResumeHeaderSnapshot(version.headerSnapshot);
  expect(header).toMatchObject({
    fullName: "陈启明",
    targetRole: "后端开发工程师",
    wechatId: "wechat-chen",
    currentCity: "上海",
    graduationCohort: "2026届",
  });
  expect(version.headerSnapshot).not.toContain("SECRET-ID-NUMBER");
  expect(version.headerSnapshot).not.toContain("idNumber");
});

it("merges layout controls partially while preserving legacy provenance", async () => {
  const service = variants();
  const variant = await service.createVariant({ name: "General" });
  await prisma.resumeVariantVersion.update({
    where: { id: variant.currentVersionId! },
    data: { layoutConfig: JSON.stringify({ migratedFrom: "legacy-test", builder: { template: "standard", pageTarget: 2 } }) },
  });
  await service.updateLayout(variant.currentVersionId!, { density: "comfortable" });
  let version = await prisma.resumeVariantVersion.findUniqueOrThrow({ where: { id: variant.currentVersionId! } });
  expect(JSON.parse(version.layoutConfig!)).toMatchObject({ migratedFrom: "legacy-test" });
  expect(parseResumeLayoutConfig(version.layoutConfig)).toMatchObject({ template: "standard", pageTarget: 2, density: "comfortable", marginMm: 15 });
  await service.updateLayout(variant.currentVersionId!, { template: "compact-cn", marginMm: 10, exportFileNamePattern: "{fullName}-{targetRoleOrVariant}" });
  version = await prisma.resumeVariantVersion.findUniqueOrThrow({ where: { id: variant.currentVersionId! } });
  expect(parseResumeLayoutConfig(version.layoutConfig)).toMatchObject({ template: "compact-cn", density: "comfortable", marginMm: 10, exportFileNamePattern: "{fullName}-{targetRoleOrVariant}" });
});
