// @vitest-environment node
import fs from "fs";
import { PrismaClient } from "@prisma/client";
import {
  getPresentationDeck,
  savePresentationDeckSlides,
  setPresentationDeckArchived,
} from "@/lib/decks/service";
import { createDeckFromAiDraft } from "@/lib/decks/ai";
import {
  listDeckAiSourceOptions,
  resolveDeckSourceLink,
  type DeckSourceDbClient,
} from "@/lib/decks/source";
import {
  DECK_METRIC_PLACEHOLDER,
  type DeckAiDraft,
} from "@/lib/decks/aiDraft";
import { seedAccount } from "../helpers/backupTestDb";

const ctx = await vi.hoisted(async () => {
  const helpers = await import("../helpers/backupTestDb");
  const { url, dir } = helpers.makeTestDbUrl();
  helpers.pushSchema(url);
  return { url, dir };
});

vi.mock("@/lib/db", async () => {
  const { PrismaClient } = await import("@prisma/client");
  return {
    default: new PrismaClient({ datasources: { db: { url: ctx.url } } }),
  };
});

const prisma = new PrismaClient({ datasources: { db: { url: ctx.url } } });

function draft(title = "项目演说初稿"): DeckAiDraft {
  return {
    title,
    category: "PROJECT",
    themeId: "slate-navy",
    slides: [
      {
        id: "slide-1",
        layout: "star_overview",
        title: "项目总览",
        takeaway: "项目产生了可验证价值",
        speakerNotes: "先讲业务背景，再讲个人职责。",
        defenseNotes: "准备说明指标口径。",
        contextItems: ["候选覆盖不足", "上线评估口径分散"],
        solutionHighlights: ["重构召回链路", "建立上线前评估清单"],
        metrics: [
          {
            id: "metric-1",
            value: "35%",
            label: "有效点击率提升",
          },
          {
            id: "metric-2",
            value: DECK_METRIC_PLACEHOLDER,
            label: "覆盖提升",
          },
        ],
      },
      {
        id: "slide-2",
        layout: "retro_compare",
        title: "复盘与迭代",
        takeaway: "一次性优化沉淀为可复用检查单",
        speakerNotes: "说明上线前后的行为变化。",
        defenseNotes: "准备回答无效时如何回滚。",
        beforeItems: ["上线前检查靠记忆", "异常回滚路径不清晰"],
        rootCauses: ["缺少统一验收口径", "实验记录分散"],
        afterSopItems: ["核对指标口径", "保留回滚开关"],
      },
    ],
  };
}

async function seedMaterial(userId: string) {
  return prisma.careerMaterialItem.create({
    data: {
      userId,
      type: "PROJECT",
      title: "推荐系统增长项目",
      notes: "负责召回、排序与上线复盘",
      isCurrent: true,
      projectDetail: {
        create: {
          roleTitle: "后端负责人",
          organizationName: "Acme",
          projectType: "推荐系统",
          techStack: "TypeScript, SQLite",
        },
      },
      evidence: {
        create: {
          kind: "IMPACT",
          content: "优化推荐召回链路，提升有效点击率",
          metricText: "35%",
        },
      },
    },
    include: {
      projectDetail: true,
      evidence: true,
    },
  });
}

async function materialSnapshot(materialId: string) {
  return prisma.careerMaterialItem.findUniqueOrThrow({
    where: { id: materialId },
    include: {
      projectDetail: true,
      evidence: true,
    },
  });
}

async function seedCompletedInterview(userId: string) {
  const company = await prisma.company.create({
    data: {
      label: "Acme",
      value: `acme-deck-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      createdBy: userId,
    },
  });
  const opportunity = await prisma.jobOpportunity.create({
    data: {
      userId,
      companyId: company.id,
      title: "推荐算法工程师",
      status: "UNKNOWN",
    },
  });
  const attempt = await prisma.applicationAttempt.create({
    data: {
      userId,
      jobOpportunityId: opportunity.id,
      channelLabel: "BOSS直聘",
    },
  });
  const step = await prisma.applicationProcessStep.create({
    data: {
      applicationAttemptId: attempt.id,
      category: "INTERVIEW",
      label: "一面",
      status: "COMPLETED",
      sortOrder: 10,
      completedAt: new Date("2026-10-20T03:00:00.000Z"),
      interviewDetail: {
        create: {
          interviewFormat: "VIDEO",
          reflectionText: "项目价值讲得清楚，量化结果准备不足",
          reflectionCompletedAt: new Date("2026-10-20T05:00:00.000Z"),
          reflectionItems: {
            create: {
              questionText: "介绍推荐系统项目",
              answerNotes: "讲了召回链路和上线协作",
              sortOrder: 10,
            },
          },
        },
      },
    },
    include: {
      interviewDetail: {
        include: { reflectionItems: true },
      },
    },
  });
  return { opportunity, attempt, step };
}

async function interviewSnapshot(stepId: string) {
  return prisma.applicationProcessStep.findUniqueOrThrow({
    where: { id: stepId },
    include: {
      interviewDetail: {
        include: { reflectionItems: true },
      },
    },
  });
}

describe("Deck AI source persistence on isolated SQLite", () => {
  let userId = "";

  beforeEach(async () => {
    userId = await seedAccount(prisma, `deck-s2-${Date.now()}-${Math.random()}@example.com`);
  });

  afterAll(async () => {
    await prisma.$disconnect();
    try {
      fs.rmSync(ctx.dir, { recursive: true, force: true });
    } catch {
      // Windows can retain a short-lived SQLite handle after disconnect.
    }
  });

  it("persists career-material provenance, keeps the material unchanged after deck edits/archive, and degrades the badge after archival", async () => {
    const material = await seedMaterial(userId);
    const beforeMaterial = await materialSnapshot(material.id);
    const deck = await createDeckFromAiDraft(
      userId,
      {
        draft: draft(),
        sourceType: "CAREER_MATERIAL",
        sourceId: material.id,
      },
      prisma,
    );

    expect(deck.sourceType).toBe("CAREER_MATERIAL");
    expect(deck.sourceId).toBe(material.id);
    expect(deck.slides[0].speakerNotes).toBe("先讲业务背景，再讲个人职责。");
    const firstSlide = deck.slides[0];
    if (firstSlide.layout !== "star_overview") throw new Error("expected star layout");
    expect(firstSlide.metrics[1].value).toBe(DECK_METRIC_PLACEHOLDER);

    const activeLink = await resolveDeckSourceLink(
      userId,
      "CAREER_MATERIAL",
      material.id,
      prisma,
    );
    expect(activeLink).toEqual({
      sourceType: "CAREER_MATERIAL",
      sourceId: material.id,
      href: `/dashboard/profile?tab=project&materialId=${encodeURIComponent(material.id)}`,
      title: "推荐系统增长项目",
      detail: "Acme · 后端负责人",
    });

    const editedSlides = deck.slides.map((slide) => ({
      ...slide,
      speakerNotes: "用户已经自行改写快照讲稿。",
    }));
    await savePresentationDeckSlides(userId, deck.id, editedSlides, prisma);
    await setPresentationDeckArchived(userId, deck.id, true, prisma);
    const afterMaterial = await materialSnapshot(material.id);
    expect(afterMaterial).toEqual(beforeMaterial);

    await prisma.careerMaterialItem.update({
      where: { id: material.id },
      data: { archivedAt: new Date("2026-10-22T00:00:00.000Z") },
    });
    const degradedLink = await resolveDeckSourceLink(
      userId,
      "CAREER_MATERIAL",
      material.id,
      prisma,
    );
    expect(degradedLink).toBeNull();

    const reread = await getPresentationDeck(userId, deck.id, prisma);
    expect(reread.sourceType).toBe("CAREER_MATERIAL");
    expect(reread.sourceId).toBe(material.id);
    expect(JSON.stringify(reread)).not.toContain("CandidateSensitiveInfo");

    await expect(
      createDeckFromAiDraft(
        userId,
        {
          draft: draft("不应创建"),
          sourceType: "CAREER_MATERIAL",
          sourceId: material.id,
        },
        prisma,
      ),
    ).rejects.toMatchObject({ code: "DECK_SOURCE_ARCHIVED" });
  });

  it("persists interview-debrief provenance, links to the real interview reflection, and never writes back to reflection rows", async () => {
    const { opportunity, step } = await seedCompletedInterview(userId);
    const beforeInterview = await interviewSnapshot(step.id);
    const deck = await createDeckFromAiDraft(
      userId,
      {
        draft: draft("面试复盘演说"),
        sourceType: "INTERVIEW_DEBRIEF",
        sourceId: step.id,
      },
      prisma,
    );

    expect(deck.sourceType).toBe("INTERVIEW_DEBRIEF");
    expect(deck.sourceId).toBe(step.id);
    const link = await resolveDeckSourceLink(
      userId,
      "INTERVIEW_DEBRIEF",
      step.id,
      prisma,
    );
    expect(link).toEqual({
      sourceType: "INTERVIEW_DEBRIEF",
      sourceId: step.id,
      href: `/dashboard/myjobs/${encodeURIComponent(opportunity.id)}?tab=timeline&reflectionStepId=${encodeURIComponent(step.id)}`,
      title: "一面",
      detail: "Acme · 推荐算法工程师",
    });

    await savePresentationDeckSlides(userId, deck.id, deck.slides, prisma);
    await setPresentationDeckArchived(userId, deck.id, true, prisma);
    expect(await interviewSnapshot(step.id)).toEqual(beforeInterview);

    await prisma.jobOpportunity.update({
      where: { id: opportunity.id },
      data: { archivedAt: new Date("2026-10-23T00:00:00.000Z") },
    });
    await expect(
      resolveDeckSourceLink(
        userId,
        "INTERVIEW_DEBRIEF",
        step.id,
        prisma,
      ),
    ).resolves.toBeNull();
    await expect(getPresentationDeck(userId, deck.id, prisma)).resolves.toMatchObject({
      id: deck.id,
      sourceType: "INTERVIEW_DEBRIEF",
    });
  });

  it("creates free-text decks without provenance and rejects wrong or deleted source references", async () => {
    const material = await seedMaterial(userId);
    const freeDeck = await createDeckFromAiDraft(
      userId,
      {
        draft: draft("自由文本初稿"),
        sourceType: null,
        sourceId: null,
      },
      prisma,
    );
    expect(freeDeck.sourceType).toBeNull();
    expect(freeDeck.sourceId).toBeNull();
    await expect(
      resolveDeckSourceLink(
        userId,
        null,
        null,
        prisma,
      ),
    ).resolves.toBeNull();

    await expect(
      createDeckFromAiDraft(
        userId,
        {
          draft: draft("不匹配来源"),
          sourceType: "INTERVIEW_DEBRIEF",
          sourceId: material.id,
        },
        prisma,
      ),
    ).rejects.toMatchObject({ code: "DECK_SOURCE_NOT_FOUND" });
    await expect(
      createDeckFromAiDraft(
        userId,
        {
          draft: draft("不成对来源"),
          sourceType: "CAREER_MATERIAL",
          sourceId: null,
        },
        prisma,
      ),
    ).rejects.toMatchObject({ code: "DECK_SOURCE_INVALID" });

    const foreignUserId = await seedAccount(
      prisma,
      `deck-s2-foreign-${Date.now()}-${Math.random()}@example.com`,
    );
    const foreignMaterial = await seedMaterial(foreignUserId);
    await expect(
      createDeckFromAiDraft(
        userId,
        {
          draft: draft("越权来源"),
          sourceType: "CAREER_MATERIAL",
          sourceId: foreignMaterial.id,
        },
        prisma,
      ),
    ).rejects.toMatchObject({ code: "DECK_SOURCE_NOT_FOUND" });
    await expect(
      resolveDeckSourceLink(
        userId,
        "CAREER_MATERIAL",
        foreignMaterial.id,
        prisma,
      ),
    ).resolves.toBeNull();

    const deckCountBeforeInvalid = await prisma.presentationDeck.count();
    const invalidDraft = draft("无效确认稿");
    invalidDraft.slides = invalidDraft.slides.slice(0, 1);
    await expect(
      createDeckFromAiDraft(
        userId,
        { draft: invalidDraft, sourceType: null, sourceId: null },
        prisma,
      ),
    ).rejects.toMatchObject({ code: "DECK_CONTENT_INVALID" });
    expect(await prisma.presentationDeck.count()).toBe(deckCountBeforeInvalid);

    await prisma.careerEvidence.deleteMany({ where: { materialItemId: material.id } });
    await prisma.careerMaterialItem.delete({ where: { id: material.id } });
    await expect(
      resolveDeckSourceLink(
        userId,
        "CAREER_MATERIAL",
        material.id,
        prisma,
      ),
    ).resolves.toBeNull();
  });

  it("lists only active supported materials and completed reflections as wizard choices", async () => {
    const activeMaterial = await seedMaterial(userId);
    const employment = await prisma.careerMaterialItem.create({
      data: {
        userId,
        type: "EMPLOYMENT",
        title: "全职工作经历",
      },
    });
    const unsupported = await prisma.careerMaterialItem.create({
      data: {
        userId,
        type: "EDUCATION",
        title: "教育经历",
      },
    });
    const archived = await seedMaterial(userId);
    await prisma.careerMaterialItem.update({
      where: { id: archived.id },
      data: { archivedAt: new Date("2026-10-24T00:00:00.000Z") },
    });

    const completed = await seedCompletedInterview(userId);
    const incomplete = await seedCompletedInterview(userId);
    await prisma.applicationInterviewDetail.update({
      where: { id: incomplete.step.interviewDetail!.id },
      data: { reflectionCompletedAt: null },
    });
    const archivedJob = await seedCompletedInterview(userId);
    await prisma.jobOpportunity.update({
      where: { id: archivedJob.opportunity.id },
      data: { archivedAt: new Date("2026-10-24T00:00:00.000Z") },
    });

    const options = await listDeckAiSourceOptions(userId, prisma);
    expect(options.careerMaterials.map((item) => item.id).sort()).toEqual([
      activeMaterial.id,
      employment.id,
    ].sort());
    expect(options.careerMaterials.map((item) => item.id)).not.toContain(unsupported.id);
    expect(options.careerMaterials.map((item) => item.id)).not.toContain(archived.id);
    expect(options.interviewDebriefs.map((item) => item.id)).toEqual([completed.step.id]);
  });

  it("hydrates an active preselected material even when it falls outside the bounded picker window", async () => {
    const boundedRows = Array.from({ length: 50 }, (_, index) => ({
      id: `bounded-${index}`,
      type: "PROJECT",
      title: `Bounded ${index}`,
      updatedAt: new Date(`2026-10-${String((index % 20) + 1).padStart(2, "0")}T00:00:00.000Z`),
    }));
    const preferredRow = {
      id: "preferred-material",
      type: "PROJECT",
      title: "Older active project",
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    };
    const careerMaterialFindFirst = vi.fn().mockResolvedValue(preferredRow);
    const db = {
      careerMaterialItem: {
        findMany: vi.fn().mockResolvedValue(boundedRows),
        findFirst: careerMaterialFindFirst,
      },
      applicationProcessStep: {
        findMany: vi.fn().mockResolvedValue([]),
        findFirst: vi.fn(),
      },
    } as unknown as DeckSourceDbClient;

    const options = await listDeckAiSourceOptions("user-1", db, {
      type: "CAREER_MATERIAL",
      sourceId: preferredRow.id,
    });

    expect(careerMaterialFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: preferredRow.id,
          userId: "user-1",
          archivedAt: null,
        }),
      }),
    );
    expect(options.careerMaterials).toHaveLength(51);
    expect(options.careerMaterials[0]).toMatchObject({
      id: preferredRow.id,
      title: preferredRow.title,
    });
    expect(
      options.careerMaterials.filter((item) => item.id === preferredRow.id),
    ).toHaveLength(1);
  });

  it("hydrates a preselected completed interview that is inside the raw query window but outside the visible top 50", async () => {
    const baseTime = Date.UTC(2026, 2, 15);
    const interviewRow = (id: string, ageMinutes: number) => ({
      id,
      label: `Interview ${id}`,
      interviewDetail: {
        reflectionCompletedAt: new Date(baseTime - ageMinutes * 60_000),
      },
      applicationAttempt: {
        jobOpportunity: {
          title: "Algorithm Engineer",
          company: { label: "Acme" },
        },
      },
    });
    const preferredRow = interviewRow("preferred-interview", 100_000);
    const boundedRows = [
      ...Array.from({ length: 50 }, (_, index) => interviewRow(`bounded-${index}`, index)),
      preferredRow,
    ];
    const interviewFindFirst = vi.fn().mockResolvedValue(preferredRow);
    const db = {
      careerMaterialItem: {
        findMany: vi.fn().mockResolvedValue([]),
        findFirst: vi.fn(),
      },
      applicationProcessStep: {
        findMany: vi.fn().mockResolvedValue(boundedRows),
        findFirst: interviewFindFirst,
      },
    } as unknown as DeckSourceDbClient;

    const options = await listDeckAiSourceOptions("user-1", db, {
      type: "INTERVIEW_DEBRIEF",
      sourceId: preferredRow.id,
    });

    expect(interviewFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: preferredRow.id,
          category: "INTERVIEW",
        }),
      }),
    );
    expect(options.interviewDebriefs[0]?.id).toBe(preferredRow.id);
    expect(options.interviewDebriefs).toHaveLength(51);
  });
});
