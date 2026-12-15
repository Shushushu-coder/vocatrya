// @vitest-environment node
import {
  generateDeckAiDraft,
  parseDeckAiDraft,
  type DeckAiDbClient,
  type DeckAiPromptContext,
} from "@/lib/decks/ai";
import {
  DECK_METRIC_PLACEHOLDER,
  validateDeckAiDraft,
  type DeckAiDraft,
} from "@/lib/decks/aiDraft";
import { AIBusinessError } from "@/lib/ai/connections";
import type { ExecuteAIConnectionTextInput } from "@/lib/ai/execution";

vi.mock("@/lib/db", () => ({ default: {} }));
vi.mock("@/lib/ai/execution", () => ({
  executeAIConnectionText: vi.fn(),
}));

const sensitiveReads = vi.hoisted(() => ({
  candidateSensitiveInfoFindFirst: vi.fn(),
  candidateSensitiveInfoFindMany: vi.fn(),
  candidateFamilyMemberFindFirst: vi.fn(),
  candidateFamilyMemberFindMany: vi.fn(),
  candidateRefereeFindFirst: vi.fn(),
  candidateRefereeFindMany: vi.fn(),
  candidateAttachmentFindFirst: vi.fn(),
  candidateAttachmentFindMany: vi.fn(),
}));

const sourceWrites = vi.hoisted(() => ({
  materialCreate: vi.fn(),
  materialUpdate: vi.fn(),
  stepCreate: vi.fn(),
  stepUpdate: vi.fn(),
  interviewDetailUpdate: vi.fn(),
  reflectionItemCreate: vi.fn(),
  deckCreate: vi.fn(),
  deckUpdate: vi.fn(),
}));

const BYOK_CONNECTION = {
  id: "conn-byok",
  userId: "user-1",
  provider: "DEEPSEEK",
  backendKind: "LOCAL_BYOK",
  authType: "API_KEY",
  credentialRef: "9b2d1c2a-0000-4000-8000-000000000001",
  runtimeProfileRef: null,
  accountIdentity: null,
  displayName: "DeepSeek (API key)",
  status: "CONNECTED",
  archivedAt: null,
};

const MANAGED_CONNECTION = {
  ...BYOK_CONNECTION,
  id: "conn-managed",
  provider: "VOCATRYA",
  backendKind: "MANAGED_GATEWAY",
  authType: "MANAGED",
  credentialRef: null,
  displayName: "Vocatrya Managed",
};

function assignmentRow(connection: unknown = BYOK_CONNECTION) {
  return {
    id: "assign-global",
    purpose: "GLOBAL_DEFAULT",
    connectionId: (connection as { id?: string } | null)?.id ?? "conn-gone",
    model: "deepseek-chat",
    connection,
  };
}

function careerFixture() {
  return {
    id: "mat-1",
    type: "PROJECT",
    title: "推荐系统增长项目",
    notes: "负责召回、排序与上线复盘",
    startDate: new Date("2026-01-01T00:00:00.000Z"),
    endDate: null,
    isCurrent: true,
    archivedAt: null as Date | null,
    projectDetail: {
      roleTitle: "后端负责人",
      organizationName: "Acme",
      projectType: "推荐系统",
      techStack: "TypeScript, SQLite",
      projectUrl: null,
    },
    internshipDetail: null,
    employmentDetail: null,
    researchDetail: null,
    evidence: [
      {
        kind: "IMPACT",
        content: "优化推荐召回链路，提升有效点击率",
        metricValue: null,
        metricUnit: null,
        metricText: "35%",
      },
    ],
  };
}

function interviewFixture() {
  return {
    id: "step-1",
    category: "INTERVIEW",
    label: "一面",
    status: "COMPLETED",
    scheduledAt: new Date("2026-10-20T02:00:00.000Z"),
    completedAt: new Date("2026-10-20T03:00:00.000Z"),
    result: "通过",
    notes: "重点追问项目取舍",
    interviewDetail: {
      interviewFormat: "VIDEO",
      interviewerNames: "王面试官",
      durationMinutes: 60,
      locationText: null,
      reflectionText: "项目价值讲得清楚，量化结果准备不足",
      reflectionCompletedAt: new Date("2026-10-20T05:00:00.000Z") as Date | null,
      reflectionItems: [
        {
          questionText: "介绍推荐系统项目",
          answerNotes: "讲了召回链路和上线协作",
        },
        {
          questionText: "最大的技术折中是什么",
          answerNotes: "解释了一致性与时效性的取舍",
        },
      ],
    },
    applicationAttempt: {
      channelLabel: "BOSS直聘",
      archivedAt: null as Date | null,
      jobOpportunity: {
        title: "推荐算法工程师",
        locationText: "上海",
        employmentType: "全职",
        archivedAt: null as Date | null,
        company: { label: "Acme" },
        currentJdVersion: { rawContent: "负责推荐系统策略与工程落地" },
      },
    },
  };
}

function draftObject(overrides: {
  metricValue?: string;
  speakerNotes?: string;
  title?: string;
} = {}) {
  return {
    title: overrides.title ?? "推荐系统项目讲解",
    category: "PROJECT",
    themeId: "slate-navy",
    slides: [
      {
        id: "slide-1",
        layout: "star_overview",
        title: "项目总览",
        takeaway: "召回链路优化带来了可验证的业务提升",
        speakerNotes:
          overrides.speakerNotes ??
          "先交代推荐链路的背景，再说明自己负责的召回优化。",
        defenseNotes: "准备解释为什么优先做召回而不是重排。",
        contextItems: ["推荐结果点击率不足", "召回候选覆盖不稳定"],
        solutionHighlights: ["重构召回过滤规则", "建立上线前评估清单"],
        metrics: [
          {
            id: "metric-1",
            value: overrides.metricValue ?? "35%",
            label: "有效点击率提升",
            note: "来自素材证据",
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
        takeaway: "把一次性优化沉淀为可复用检查单",
        speakerNotes: "说明当时踩过的坑，以及后续如何标准化。",
        defenseNotes: "准备回答如果没有效果会如何回滚。",
        beforeItems: ["上线前检查靠人工记忆", "异常回滚路径不清晰"],
        rootCauses: ["缺少统一验收口径", "实验记录分散"],
        afterSopItems: ["上线前核对指标口径", "保留回滚开关和责任人"],
      },
    ],
  };
}

const MODEL_OUTPUT = JSON.stringify(draftObject());

function mockExecText(text = MODEL_OUTPUT) {
  return vi.fn<(input: ExecuteAIConnectionTextInput) => Promise<{ text: string }>>(
    async () => ({ text }),
  );
}

function promptContext(quantitativeCorpus = "35%"): DeckAiPromptContext {
  return {
    sourceKind: "CAREER_MATERIAL",
    sourceLabel: "fixture",
    categoryHint: "PROJECT",
    facts: [],
    evidence: [],
    freeText: null,
    quantitativeCorpus,
    approvedNumericTokens: [],
  };
}

function fakeDb(overrides: {
  career?: unknown;
  interview?: unknown;
  assignments?: unknown[];
  careerFindFirst?: ReturnType<typeof vi.fn>;
  interviewFindFirst?: ReturnType<typeof vi.fn>;
  onAssignmentRead?: () => void;
}): DeckAiDbClient {
  return {
    careerMaterialItem: {
      findFirst:
        overrides.careerFindFirst ??
        vi.fn(async () =>
          "career" in overrides ? overrides.career : careerFixture(),
        ),
      create: sourceWrites.materialCreate,
      update: sourceWrites.materialUpdate,
    },
    applicationProcessStep: {
      findFirst:
        overrides.interviewFindFirst ??
        vi.fn(async () =>
          "interview" in overrides ? overrides.interview : interviewFixture(),
        ),
      create: sourceWrites.stepCreate,
      update: sourceWrites.stepUpdate,
    },
    applicationInterviewDetail: { update: sourceWrites.interviewDetailUpdate },
    applicationInterviewReflectionItem: { create: sourceWrites.reflectionItemCreate },
    presentationDeck: {
      create: sourceWrites.deckCreate,
      update: sourceWrites.deckUpdate,
    },
    aIBusinessAssignment: {
      findMany: vi.fn(async () => {
        overrides.onAssignmentRead?.();
        return overrides.assignments ?? [];
      }),
    },
    aIConnection: {
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(async () => null),
    },
    userSettings: { findUnique: vi.fn(async () => null) },
    candidateSensitiveInfo: {
      findFirst: sensitiveReads.candidateSensitiveInfoFindFirst,
      findMany: sensitiveReads.candidateSensitiveInfoFindMany,
    },
    candidateFamilyMember: {
      findFirst: sensitiveReads.candidateFamilyMemberFindFirst,
      findMany: sensitiveReads.candidateFamilyMemberFindMany,
    },
    candidateReferee: {
      findFirst: sensitiveReads.candidateRefereeFindFirst,
      findMany: sensitiveReads.candidateRefereeFindMany,
    },
    candidateAttachment: {
      findFirst: sensitiveReads.candidateAttachmentFindFirst,
      findMany: sensitiveReads.candidateAttachmentFindMany,
    },
  } as unknown as DeckAiDbClient;
}

function allSensitiveReads(): ReturnType<typeof vi.fn>[] {
  return Object.values(sensitiveReads);
}

function allSourceWrites(): ReturnType<typeof vi.fn>[] {
  return Object.values(sourceWrites);
}

describe("generateDeckAiDraft", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns NOT_CONFIGURED honestly and never executes when GLOBAL_DEFAULT is absent", async () => {
    const execText = mockExecText();
    const outcome = await generateDeckAiDraft(
      {
        userId: "user-1",
        source: { kind: "CAREER_MATERIAL", sourceId: "mat-1" },
      },
      { dbClient: fakeDb({ assignments: [] }), execText },
    );
    expect(outcome).toEqual({ status: "NOT_CONFIGURED" });
    expect(execText).not.toHaveBeenCalled();
  });

  it("returns INVALID_ASSIGNMENT for a broken pinned connection without falling back", async () => {
    const execText = mockExecText();
    const outcome = await generateDeckAiDraft(
      {
        userId: "user-1",
        source: { kind: "CAREER_MATERIAL", sourceId: "mat-1" },
      },
      {
        dbClient: fakeDb({ assignments: [assignmentRow(null)] }),
        execText,
      },
    );
    expect(outcome).toEqual({
      status: "INVALID_ASSIGNMENT",
      code: "ASSIGNED_CONNECTION_UNAVAILABLE",
    });
    expect(execText).not.toHaveBeenCalled();
  });

  it("generates from an active career material through exactly one TEXT_ONLY call with no sensitive reads or writes", async () => {
    const execText = mockExecText();
    const db = fakeDb({ assignments: [assignmentRow()] });
    const outcome = await generateDeckAiDraft(
      {
        userId: "user-1",
        source: { kind: "CAREER_MATERIAL", sourceId: "mat-1" },
      },
      {
        dbClient: db,
        execText,
      },
    );
    expect(outcome.status).toBe("DRAFT");
    const materialReadQueries = vi.mocked(db.careerMaterialItem.findFirst).mock.calls.map(
      ([query]) => query,
    );
    expect(materialReadQueries[0]?.select).toEqual({ type: true, archivedAt: true });
    expect(materialReadQueries[1]?.where).toMatchObject({
      id: "mat-1",
      userId: "user-1",
      archivedAt: null,
    });
    expect(execText).toHaveBeenCalledTimes(1);
    const input = execText.mock.calls[0][0];
    expect(input).toMatchObject({
      userId: "user-1",
      connectionId: "conn-byok",
      model: "deepseek-chat",
    });
    expect(input.prompt).toContain("推荐系统增长项目");
    expect(input.prompt).toContain("35%");
    expect(input.prompt).toContain(DECK_METRIC_PLACEHOLDER);
    expect(input.prompt).toContain("speakerNotes");
    expect(input.prompt).not.toContain("CandidateSensitiveInfo");
    for (const spy of allSensitiveReads()) expect(spy).not.toHaveBeenCalled();
    for (const spy of allSourceWrites()) expect(spy).not.toHaveBeenCalled();
  });

  it("generates from a completed interview reflection and includes its bounded reflection facts", async () => {
    const execText = mockExecText();
    const db = fakeDb({ assignments: [assignmentRow()] });
    const outcome = await generateDeckAiDraft(
      {
        userId: "user-1",
        source: { kind: "INTERVIEW_DEBRIEF", sourceId: "step-1" },
      },
      {
        dbClient: db,
        execText,
      },
    );
    expect(outcome.status).toBe("DRAFT");
    const interviewReadQueries = vi.mocked(db.applicationProcessStep.findFirst).mock.calls.map(
      ([query]) => query,
    );
    expect(interviewReadQueries[0]?.select).toEqual({
      category: true,
      interviewDetail: { select: { reflectionCompletedAt: true } },
      applicationAttempt: {
        select: {
          archivedAt: true,
          jobOpportunity: { select: { archivedAt: true } },
        },
      },
    });
    expect(interviewReadQueries[1]?.where).toMatchObject({
      id: "step-1",
      category: "INTERVIEW",
      applicationAttempt: {
        userId: "user-1",
        archivedAt: null,
        jobOpportunity: { archivedAt: null },
      },
    });
    expect(JSON.stringify(interviewReadQueries[1]?.select)).not.toContain("currentJdVersion");
    expect(JSON.stringify(interviewReadQueries[1]?.select)).not.toContain("interviewerNames");
    const prompt = execText.mock.calls[0][0].prompt;
    expect(prompt).toContain("一面");
    expect(prompt).toContain("推荐算法工程师");
    expect(prompt).toContain("项目价值讲得清楚");
    expect(prompt).toContain("最大的技术折中是什么");
    expect(prompt).toContain("INTERVIEW_DEBRIEF");
    expect(prompt).not.toContain("负责推荐系统策略与工程落地");
    expect(prompt).not.toContain("王面试官");
    for (const spy of allSensitiveReads()) expect(spy).not.toHaveBeenCalled();
  });

  it("generates from free text without touching either source table", async () => {
    const execText = mockExecText();
    const db = fakeDb({ assignments: [assignmentRow()] });
    const outcome = await generateDeckAiDraft(
      {
        userId: "user-1",
        source: { kind: "FREE_TEXT", text: "我做过一个内部 SOP，先把需求澄清，再分角色上线。" },
      },
      { dbClient: db, execText },
    );
    expect(outcome.status).toBe("DRAFT");
    expect(execText.mock.calls[0][0].prompt).toContain("内部 SOP");
    expect(db.careerMaterialItem.findFirst).not.toHaveBeenCalled();
    expect(db.applicationProcessStep.findFirst).not.toHaveBeenCalled();
  });

  it("uses managed execution metadata without changing the resource identity", async () => {
    const execText = mockExecText();
    const outcome = await generateDeckAiDraft(
      {
        userId: "user-1",
        source: { kind: "CAREER_MATERIAL", sourceId: "mat-1" },
      },
      {
        dbClient: fakeDb({ assignments: [assignmentRow(MANAGED_CONNECTION)] }),
        execText,
        createOperationId: () => "op-fixed",
      },
    );
    expect(outcome.status).toBe("DRAFT");
    expect(execText).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: "op-fixed",
        managedResource: {
          business: "DECK_STUDIO",
          resourceKey: "deck-ai-draft:career_material:mat-1",
        },
      }),
    );
  });

  it("derives managed free-text resource keys from an owner-salted content digest", async () => {
    const execText = mockExecText();
    const pastedText = "把发布检查拆成准备、执行、回滚三步。";
    const outcome = await generateDeckAiDraft(
      {
        userId: "user-1",
        source: { kind: "FREE_TEXT", text: pastedText },
      },
      {
        dbClient: fakeDb({ assignments: [assignmentRow(MANAGED_CONNECTION)] }),
        execText,
      },
    );
    expect(outcome.status).toBe("DRAFT");
    const resourceKey = execText.mock.calls[0][0].managedResource?.resourceKey;
    expect(resourceKey).toMatch(/^deck-ai-draft:free-text:[a-f0-9]{64}$/);
    expect(resourceKey).not.toContain("user-1");
    expect(resourceKey).not.toContain(pastedText);
  });

  it("rejects an archived career material before AI resolution or execution", async () => {
    const execText = mockExecText();
    const career = careerFixture();
    career.archivedAt = new Date("2026-10-21T00:00:00.000Z");
    const db = fakeDb({ career, assignments: [assignmentRow()] });
    await expect(
      generateDeckAiDraft(
        {
          userId: "user-1",
          source: { kind: "CAREER_MATERIAL", sourceId: "mat-1" },
        },
        { dbClient: db, execText },
      ),
    ).rejects.toMatchObject({ code: "DECK_SOURCE_ARCHIVED" });
    const materialReads = vi.mocked(db.careerMaterialItem.findFirst).mock.calls;
    expect(materialReads).toHaveLength(1);
    expect(materialReads[0]?.[0]?.select).toEqual({ type: true, archivedAt: true });
    expect(db.aIBusinessAssignment.findMany).not.toHaveBeenCalled();
    expect(execText).not.toHaveBeenCalled();
  });

  it("rejects a career material archived while assignment resolution was in flight", async () => {
    const execText = mockExecText();
    const archived = careerFixture();
    archived.archivedAt = new Date("2026-10-21T00:00:00.000Z");
    const careerFindFirst = vi.fn()
      .mockResolvedValueOnce(careerFixture())
      .mockResolvedValueOnce(careerFixture())
      .mockResolvedValueOnce(archived);
    await expect(
      generateDeckAiDraft(
        {
          userId: "user-1",
          source: { kind: "CAREER_MATERIAL", sourceId: "mat-1" },
        },
        {
          dbClient: fakeDb({
            careerFindFirst,
            assignments: [assignmentRow()],
          }),
          execText,
        },
      ),
    ).rejects.toMatchObject({ code: "DECK_SOURCE_ARCHIVED" });
    expect(execText).not.toHaveBeenCalled();
  });

  it("rejects archived interview jobs and incomplete reflections before execution", async () => {
    const execText = mockExecText();
    const archivedJob = interviewFixture();
    archivedJob.applicationAttempt.jobOpportunity.archivedAt = new Date();
    await expect(
      generateDeckAiDraft(
        {
          userId: "user-1",
          source: { kind: "INTERVIEW_DEBRIEF", sourceId: "step-1" },
        },
        {
          dbClient: fakeDb({
            interview: archivedJob,
            assignments: [assignmentRow()],
          }),
          execText,
        },
      ),
    ).rejects.toMatchObject({ code: "DECK_SOURCE_ARCHIVED" });

    const archivedAttempt = interviewFixture();
    archivedAttempt.applicationAttempt.archivedAt = new Date();
    await expect(
      generateDeckAiDraft(
        {
          userId: "user-1",
          source: { kind: "INTERVIEW_DEBRIEF", sourceId: "step-1" },
        },
        {
          dbClient: fakeDb({
            interview: archivedAttempt,
            assignments: [assignmentRow()],
          }),
          execText,
        },
      ),
    ).rejects.toMatchObject({ code: "DECK_SOURCE_ARCHIVED" });

    const incomplete = interviewFixture();
    incomplete.interviewDetail.reflectionCompletedAt = null;
    await expect(
      generateDeckAiDraft(
        {
          userId: "user-1",
          source: { kind: "INTERVIEW_DEBRIEF", sourceId: "step-1" },
        },
        {
          dbClient: fakeDb({
            interview: incomplete,
            assignments: [assignmentRow()],
          }),
          execText,
        },
      ),
    ).rejects.toMatchObject({ code: "DECK_SOURCE_NOT_COMPLETED" });
    expect(execText).not.toHaveBeenCalled();
  });

  it("rejects unsupported or foreign-looking source records fail-closed", async () => {
    const execText = mockExecText();
    const education = { ...careerFixture(), type: "EDUCATION" };
    await expect(
      generateDeckAiDraft(
        {
          userId: "user-1",
          source: { kind: "CAREER_MATERIAL", sourceId: "mat-1" },
        },
        {
          dbClient: fakeDb({ career: education, assignments: [assignmentRow()] }),
          execText,
        },
      ),
    ).rejects.toMatchObject({ code: "DECK_SOURCE_UNSUPPORTED" });
    await expect(
      generateDeckAiDraft(
        {
          userId: "user-1",
          source: { kind: "CAREER_MATERIAL", sourceId: "mat-foreign" },
        },
        {
          dbClient: fakeDb({ career: null, assignments: [assignmentRow()] }),
          execText,
        },
      ),
    ).rejects.toMatchObject({ code: "DECK_SOURCE_NOT_FOUND" });
    expect(execText).not.toHaveBeenCalled();
  });

  it("replaces unsupported invented quantitative claims while preserving source-backed numbers and placeholders", async () => {
    const output = JSON.stringify(
      draftObject({
        metricValue: "99%",
        speakerNotes: "结果提升 99%，并节省了 12 小时；已有数据是 35%。",
      }),
    );
    const outcome = await generateDeckAiDraft(
      {
        userId: "user-1",
        source: { kind: "CAREER_MATERIAL", sourceId: "mat-1" },
      },
      {
        dbClient: fakeDb({ assignments: [assignmentRow()] }),
        execText: vi.fn(async () => ({ text: output })),
      },
    );
    if (outcome.status !== "DRAFT") throw new Error("expected DRAFT");
    const first = outcome.draft.slides[0];
    if (first.layout !== "star_overview") throw new Error("expected star slide");
    expect(first.metrics[0].value).toBe(DECK_METRIC_PLACEHOLDER);
    expect(first.metrics[1].value).toBe(DECK_METRIC_PLACEHOLDER);
    expect(first.speakerNotes).not.toContain("99%");
    expect(first.speakerNotes).not.toContain("12 小时");
    expect(first.speakerNotes).toContain("35%");
    expect(first.speakerNotes).toContain(DECK_METRIC_PLACEHOLDER);
  });

  it("throws honest structured-output errors for malformed or schema-invalid model output", async () => {
    await expect(
      generateDeckAiDraft(
        {
          userId: "user-1",
          source: { kind: "FREE_TEXT", text: "项目口述" },
        },
        {
          dbClient: fakeDb({ assignments: [assignmentRow()] }),
          execText: vi.fn(async () => ({ text: "not json" })),
        },
      ),
    ).rejects.toBeInstanceOf(AIBusinessError);

    await expect(
      generateDeckAiDraft(
        {
          userId: "user-1",
          source: { kind: "FREE_TEXT", text: "项目口述" },
        },
        {
          dbClient: fakeDb({ assignments: [assignmentRow()] }),
          execText: vi.fn(async () => ({ text: "{}" })),
        },
      ),
    ).rejects.toMatchObject({ code: "STRUCTURED_OUTPUT_SCHEMA_FAILED" });
  });
});

describe("parseDeckAiDraft and validateDeckAiDraft", () => {
  it("accepts one valid slide of every frozen layout", () => {
    const star = draftObject().slides[0];
    const retro = draftObject().slides[1];
    const common = {
      takeaway: "结论",
      speakerNotes: "逐页讲稿",
      defenseNotes: "防追问备注",
    };
    const draft: DeckAiDraft = validateDeckAiDraft({
      title: "五类版式初稿",
      category: "SOP",
      themeId: "teal-ops",
      slides: [
        star,
        {
          ...common,
          id: "slide-stage",
          layout: "stage_flow",
          title: "阶段流程",
          stages: [
            { id: "stage-1", title: "澄清", summary: "确认目标" },
            { id: "stage-2", title: "执行", summary: "拆分责任" },
            { id: "stage-3", title: "验收", summary: "检查指标" },
          ],
        },
        {
          ...common,
          id: "slide-swimlane",
          layout: "swimlane_sop",
          title: "协作泳道",
          lanes: [
            { id: "lane-1", title: "负责人" },
            { id: "lane-2", title: "协作方" },
          ],
          columns: [
            { id: "col-1", title: "准备" },
            { id: "col-2", title: "执行" },
            { id: "col-3", title: "验收" },
          ],
          nodes: [
            { id: "node-1", laneId: "lane-1", colIndex: 0, title: "确认范围", nextIds: ["node-2"] },
            { id: "node-2", laneId: "lane-2", colIndex: 1, title: "执行支持", nextIds: [] },
          ],
        },
        {
          ...common,
          id: "slide-decision",
          layout: "decision_tree",
          title: "异常分支",
          trigger: "上线指标异常",
          condition: "是否达到回滚阈值",
          branches: [
            { id: "branch-1", conditionLabel: "是", actionTitle: "立即回滚", steps: ["关闭开关", "通知干系人"] },
            { id: "branch-2", conditionLabel: "否", actionTitle: "继续观察", steps: ["记录原因"] },
          ],
        },
        retro,
      ],
    });
    expect(draft.slides.map((slide) => slide.layout)).toEqual([
      "star_overview",
      "stage_flow",
      "swimlane_sop",
      "decision_tree",
      "retro_compare",
    ]);
  });

  it("does not let date fragments authorize invented percentage claims", () => {
    const output = draftObject({
      speakerNotes: "面试发生在 2026-10-20，结果提升 20%。",
    });
    const draft = parseDeckAiDraft(
      JSON.stringify(output),
      promptContext("面试发生在 2026-10-20"),
    );
    expect(draft.slides[0].speakerNotes).toContain("2026-10-20");
    expect(draft.slides[0].speakerNotes).not.toContain("20%");
    expect(draft.slides[0].speakerNotes).toContain(DECK_METRIC_PLACEHOLDER);
  });

  it("turns vague metric values into the exact missing-quantitative placeholder", () => {
    const output = draftObject({ metricValue: "显著提升" });
    const parsed = parseDeckAiDraft(JSON.stringify(output), promptContext("35%"));
    const first = parsed.slides[0];
    if (first.layout !== "star_overview") throw new Error("expected star slide");
    expect(first.metrics[0].value).toBe(DECK_METRIC_PLACEHOLDER);
  });

  it("sanitizes visible copy without rewriting numeric structural ids", () => {
    const output = draftObject();
    const swimlane = {
      id: "slide-swimlane-12",
      layout: "swimlane_sop",
      title: "协作泳道",
      takeaway: "责任边界清楚",
      speakerNotes: "讲稿",
      defenseNotes: "备注",
      lanes: [
        { id: "lane-1", title: "负责人" },
        { id: "lane-2", title: "协作方" },
      ],
      columns: [
        { id: "col-1", title: "准备" },
        { id: "col-2", title: "执行" },
        { id: "col-3", title: "验收" },
      ],
      nodes: [
        { id: "node-1", laneId: "lane-1", colIndex: 0, title: "确认范围", nextIds: ["node-12"] },
        { id: "node-12", laneId: "lane-2", colIndex: 1, title: "执行 99 步", nextIds: [] },
      ],
    };
    output.slides = [output.slides[0], swimlane] as never;
    const parsed = parseDeckAiDraft(JSON.stringify(output), promptContext());
    const parsedSwimlane = parsed.slides[1];
    if (parsedSwimlane.layout !== "swimlane_sop") throw new Error("expected swimlane slide");
    expect(parsedSwimlane.nodes.map((node) => node.id)).toEqual(["node-1", "node-12"]);
    expect(parsedSwimlane.nodes[0]?.nextIds).toEqual(["node-12"]);
    expect(parsedSwimlane.nodes[1]?.title).toContain(DECK_METRIC_PLACEHOLDER);
    expect(parsedSwimlane.nodes[1]?.title).not.toContain("99");
  });

  it("rejects malformed swimlane references as schema failures", () => {
    const output = draftObject();
    const swimlane = {
      id: "slide-bad",
      layout: "swimlane_sop",
      title: "错误泳道",
      takeaway: "结论",
      speakerNotes: "讲稿",
      defenseNotes: "",
      lanes: [
        { id: "lane-1", title: "负责人" },
        { id: "lane-2", title: "协作方" },
      ],
      columns: [
        { id: "col-1", title: "准备" },
        { id: "col-2", title: "执行" },
        { id: "col-3", title: "验收" },
      ],
      nodes: [
        { id: "node-1", laneId: "missing-lane", colIndex: 0, title: "错误节点", nextIds: [] },
      ],
    };
    output.slides = [output.slides[0], swimlane] as never;
    expect(() => parseDeckAiDraft(JSON.stringify(output), promptContext())).toThrow(
      AIBusinessError,
    );
  });
});
