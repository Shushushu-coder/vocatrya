// @vitest-environment node
import fs from "node:fs";
import { PrismaClient } from "@prisma/client";
import {
  AB_MIGRATION_STATUS,
  AB_RUNTIME_FEATURE_ENV,
  AB_ROLLOUT_SCOPE_ENV,
  PROCESS_STEP_CATEGORY,
  PROCESS_STEP_STATUS,
  writeInstanceMigrationState,
} from "@/lib/career";
import {
  makeTestDbUrl,
  pushSchema,
  resetDisposableDb,
  seedAccount,
} from "../helpers/backupTestDb";
import { buildInterviewWriteTool } from "@/lib/agent/tools/interviewWrite";
import { buildListInterviewsTool } from "@/lib/agent/tools/listInterviews";
import { executeInterviewWrite } from "@/lib/agent/interviewWrite.server";
import { listInterviewsForAgent } from "@/lib/agent/interviewRead";
import { AgentInterviewWriteSchema } from "@/models/agent.schema";

const FEATURE_ON = {
  ...process.env,
  [AB_RUNTIME_FEATURE_ENV]: "true",
  [AB_ROLLOUT_SCOPE_ENV]: "full",
};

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
    // Windows EPERM on temp cleanup is a known flake.
  }
});

beforeEach(async () => {
  await resetDisposableDb(prisma);
  userId = await seedAccount(prisma, `interview-${Date.now()}@example.com`);
  companyId = (
    await prisma.company.create({
      data: {
        label: "Acme",
        value: `acme-${Date.now()}`,
        createdBy: userId,
      },
    })
  ).id;
  await writeInstanceMigrationState(prisma, {
    status: AB_MIGRATION_STATUS.COMPLETED,
    completedAt: new Date(),
    verifiedAt: new Date(),
  });
});

function createOpportunity(archived = false) {
  return prisma.jobOpportunity.create({
    data: {
      userId,
      title: "Staff Engineer",
      companyId,
      archivedAt: archived ? new Date() : null,
    },
  });
}

const exec = (tool: { execute?: (i: never, o: never) => unknown }, input: unknown) =>
  tool.execute!(input as never, { toolCallId: "tc-1", messages: [] } as never);

// --- registration & approval gate -----------------------------------------

describe("interview tool registration and approval gate", () => {
  it("interview_write is approval-gated for every valid action in every mode", async () => {
    const tool = buildInterviewWriteTool(userId);
    const needsApproval = tool.needsApproval;
    if (typeof needsApproval !== "function") {
      throw new Error("interview_write needsApproval must be a function");
    }
    for (const action of ["upsert_round", "save_prep", "save_reflection"]) {
      await expect(
        needsApproval(
          { action } as never,
          { toolCallId: "tc-1", messages: [] } as never,
        ),
      ).resolves.toBe(true);
    }
    await expect(
      needsApproval(
        { action: "nope" } as never,
        { toolCallId: "tc-1", messages: [] } as never,
      ),
    ).resolves.toBe(false);
    expect(buildListInterviewsTool(userId).needsApproval).toBeUndefined();
  });
});

// --- schema ---------------------------------------------------------------

describe("AgentInterviewWriteSchema", () => {
  it("accepts the three actions and rejects invalid ones", () => {
    for (const action of ["upsert_round", "save_prep", "save_reflection"]) {
      expect(
        AgentInterviewWriteSchema.safeParse({ action }).success,
      ).toBe(true);
    }
    expect(AgentInterviewWriteSchema.safeParse({ action: "delete" }).success).toBe(
      false,
    );
    expect(
      AgentInterviewWriteSchema.safeParse({
        action: "upsert_round",
        scheduledDate: "2025-13-40",
      }).success,
    ).toBe(false);
  });
});

// --- read -----------------------------------------------------------------

describe("list_interviews", () => {
  it("lists interview rounds scoped to a job with reflection and prep", async () => {
    const opportunity = await createOpportunity();
    const created = (await executeInterviewWrite({
      userId,
      db: prisma,
      env: FEATURE_ON,
      rawInput: {
        action: "upsert_round",
        jobId: opportunity.id,
        label: "一面",
        scheduledDate: "2030-01-05",
        scheduledHour: 15,
        format: "视频",
      },
    })) as { status: string; stepId: string };
    expect(created.status).toBe("ok");
    await executeInterviewWrite({
      userId,
      db: prisma,
      env: FEATURE_ON,
      rawInput: {
        action: "save_prep",
        stepId: created.stepId,
        prepPoints: ["复习二叉树", "准备自我介绍"],
      },
    });
    await executeInterviewWrite({
      userId,
      db: prisma,
      env: FEATURE_ON,
      rawInput: {
        action: "save_reflection",
        stepId: created.stepId,
        reflectionText: "整体顺利",
        reflectionCompleted: true,
        reflectionItems: [
          { questionText: "二叉树遍历", answerNotes: "答得不错" },
        ],
      },
    });

    const result = await exec(
      buildListInterviewsTool(userId, undefined, { db: prisma }),
      { jobId: opportunity.id },
    ) as { status: string; interviews: Array<Record<string, unknown>> };
    expect(result.status).toBe("ok");
    expect(result.interviews).toHaveLength(1);
    const round = result.interviews[0];
    expect(round.label).toBe("一面");
    expect(round.format).toBe("视频");
    expect(round.prepPoints).toEqual(["复习二叉树", "准备自我介绍"]);
    expect(round.reflectionItemCount).toBe(1);
    expect(round.reflectionCompletedAt).not.toBeNull();
    expect(round.reflectionText).toBe("整体顺利");
  });

  it("falls back to the page job and hides archived jobs entirely", async () => {
    const live = await createOpportunity();
    const archived = await createOpportunity(true);
    await executeInterviewWrite({
      userId,
      db: prisma,
      env: FEATURE_ON,
      rawInput: { action: "upsert_round", jobId: live.id, label: "一面" },
    });
    const stepOnArchived = await prisma.applicationAttempt.create({
      data: {
        userId,
        jobOpportunityId: archived.id,
        channelLabel: "legacy",
        currentStageCategory: "DRAFT",
        outcome: "ACTIVE",
        createdVia: "TEST",
      },
    });
    await prisma.applicationProcessStep.create({
      data: {
        applicationAttemptId: stepOnArchived.id,
        category: PROCESS_STEP_CATEGORY.INTERVIEW,
        label: "ghost",
        sortOrder: 40,
        status: PROCESS_STEP_STATUS.PENDING,
        source: "USER",
      },
    });

    const scoped = (await listInterviewsForAgent(
      userId,
      { jobId: archived.id },
      prisma,
    )) as { status: string };
    expect(scoped.status).toBe("no_job");

    const all = (await listInterviewsForAgent(userId, {}, prisma)) as {
      status: string;
      interviews: { label: string }[];
    };
    expect(all.status).toBe("ok");
    expect(all.interviews.map((i) => i.label)).toEqual(["一面"]);

    const pageFallback = (await exec(
      buildListInterviewsTool(userId, live.id, { db: prisma }),
      {},
    )) as {
      status: string;
      interviews: { label: string }[];
    };
    expect(pageFallback.status).toBe("ok");
    expect(pageFallback.interviews).toHaveLength(1);
  });

  it("reports unavailable in a legacy runtime instead of listing nothing", async () => {
    await prisma.abMigrationState.deleteMany({});
    const featureOff = { ...process.env };
    delete featureOff[AB_RUNTIME_FEATURE_ENV];
    delete featureOff[AB_ROLLOUT_SCOPE_ENV];
    const { resolveJobsReadFamily } = await import(
      "@/lib/career/jobsReadDispatch"
    );
    const { family } = await resolveJobsReadFamily(prisma, featureOff);
    expect(family).toBe("legacy");
  });
});

// --- writes ---------------------------------------------------------------

describe("interview_write", () => {
  it("creates a round with a draft attempt, then upserts by label without duplicating", async () => {
    const opportunity = await createOpportunity();
    const first = (await executeInterviewWrite({
      userId,
      db: prisma,
      env: FEATURE_ON,
      rawInput: {
        action: "upsert_round",
        jobId: opportunity.id,
        label: "一面",
        scheduledDate: "2030-02-01",
        scheduledHour: 10,
        scheduledMinute: 30,
        status: "completed",
      },
    })) as { status: string; created: boolean; stepId: string };
    expect(first.status).toBe("ok");
    expect(first.created).toBe(true);

    const step = await prisma.applicationProcessStep.findUniqueOrThrow({
      where: { id: first.stepId },
    });
    expect(step.category).toBe(PROCESS_STEP_CATEGORY.INTERVIEW);
    expect(step.status).toBe(PROCESS_STEP_STATUS.COMPLETED);
    expect(step.completedAt).not.toBeNull();
    expect(step.scheduledAtPrecision).toBe("minute");

    const attempts = await prisma.applicationAttempt.findMany({
      where: { jobOpportunityId: opportunity.id },
    });
    expect(attempts).toHaveLength(1);

    // Replayed identical call converges on the same round.
    const second = (await executeInterviewWrite({
      userId,
      db: prisma,
      env: FEATURE_ON,
      rawInput: {
        action: "upsert_round",
        jobId: opportunity.id,
        label: "一面",
        format: "视频",
      },
    })) as { status: string; created: boolean; stepId: string };
    expect(second.status).toBe("ok");
    expect(second.created).toBe(false);
    expect(second.stepId).toBe(first.stepId);
    expect(
      await prisma.applicationProcessStep.count({
        where: { applicationAttempt: { jobOpportunityId: opportunity.id } },
      }),
    ).toBe(1);
    const detail = await prisma.applicationInterviewDetail.findUniqueOrThrow({
      where: { applicationProcessStepId: first.stepId },
    });
    expect(detail.interviewFormat).toBe("视频");
  });

  it("updates an existing round via stepId and marks it cancelled", async () => {
    const opportunity = await createOpportunity();
    const created = (await executeInterviewWrite({
      userId,
      db: prisma,
      env: FEATURE_ON,
      rawInput: {
        action: "upsert_round",
        jobId: opportunity.id,
        label: "二面",
      },
    })) as { status: string; stepId: string };
    const updated = (await executeInterviewWrite({
      userId,
      db: prisma,
      env: FEATURE_ON,
      rawInput: {
        action: "upsert_round",
        stepId: created.stepId,
        scheduledDate: "2030-03-10",
        scheduledHour: 14,
        status: "cancelled",
      },
    })) as { status: string; roundStatus: string };
    expect(updated.status).toBe("ok");
    expect(updated.roundStatus).toBe(PROCESS_STEP_STATUS.CANCELLED);
  });

  it("replaces prep points and reflection items on repeat saves", async () => {
    const opportunity = await createOpportunity();
    const created = (await executeInterviewWrite({
      userId,
      db: prisma,
      env: FEATURE_ON,
      rawInput: { action: "upsert_round", jobId: opportunity.id, label: "终面" },
    })) as { status: string; stepId: string };

    await executeInterviewWrite({
      userId,
      db: prisma,
      env: FEATURE_ON,
      rawInput: {
        action: "save_prep",
        stepId: created.stepId,
        prepPoints: ["A", "B"],
      },
    });
    await executeInterviewWrite({
      userId,
      db: prisma,
      env: FEATURE_ON,
      rawInput: {
        action: "save_prep",
        stepId: created.stepId,
        prepPoints: ["C"],
      },
    });
    const detail = await prisma.applicationInterviewDetail.findUniqueOrThrow({
      where: { applicationProcessStepId: created.stepId },
    });
    const structured = JSON.parse(detail.structuredData) as {
      prep: { points: string[] };
    };
    expect(structured.prep.points).toEqual(["C"]);
    const missingPrep = (await executeInterviewWrite({
      userId,
      db: prisma,
      env: FEATURE_ON,
      rawInput: { action: "save_prep", stepId: created.stepId },
    })) as { status: string; code?: string };
    expect(missingPrep.status).toBe("failed");
    expect(missingPrep.code).toBe("INTERVIEW_PREP_POINTS_REQUIRED");

    await executeInterviewWrite({
      userId,
      db: prisma,
      env: FEATURE_ON,
      rawInput: {
        action: "save_reflection",
        stepId: created.stepId,
        reflectionText: "v1",
        reflectionItems: [{ questionText: "Q1" }],
      },
    });
    await executeInterviewWrite({
      userId,
      db: prisma,
      env: FEATURE_ON,
      rawInput: {
        action: "save_reflection",
        stepId: created.stepId,
        reflectionText: "v2",
        reflectionCompleted: true,
        reflectionItems: [{ questionText: "Q2" }, { questionText: "Q3" }],
      },
    });
    const final = await prisma.applicationInterviewDetail.findUniqueOrThrow({
      where: { applicationProcessStepId: created.stepId },
      include: { reflectionItems: { orderBy: { sortOrder: "asc" } } },
    });
    expect(final.reflectionText).toBe("v2");
    expect(final.reflectionCompletedAt).not.toBeNull();
    expect(final.reflectionItems.map((i) => i.questionText)).toEqual([
      "Q2",
      "Q3",
    ]);

    await executeInterviewWrite({
      userId,
      db: prisma,
      env: FEATURE_ON,
      rawInput: {
        action: "save_reflection",
        stepId: created.stepId,
        reflectionCompleted: false,
      },
    });
    const afterMarkOnly = await prisma.applicationInterviewDetail.findUniqueOrThrow({
      where: { applicationProcessStepId: created.stepId },
      include: { reflectionItems: { orderBy: { sortOrder: "asc" } } },
    });
    expect(afterMarkOnly.reflectionText).toBe("v2");
    expect(afterMarkOnly.reflectionCompletedAt).toBeNull();
    expect(afterMarkOnly.reflectionItems.map((i) => i.questionText)).toEqual([
      "Q2",
      "Q3",
    ]);
  });

  it("fails honestly when the runtime is not in full-AB write mode", async () => {
    await prisma.abMigrationState.deleteMany({});
    const result = (await executeInterviewWrite({
      userId,
      db: prisma,
      env: { ...process.env },
      rawInput: { action: "upsert_round", jobId: "any", label: "一面" },
    })) as { status: string; code?: string };
    expect(result.status).toBe("failed");
    expect(result.code).toBeDefined();
  });

  it("refuses writes on an archived job and a foreign step", async () => {
    const archived = await createOpportunity(true);
    const denied = (await executeInterviewWrite({
      userId,
      db: prisma,
      env: FEATURE_ON,
      rawInput: { action: "upsert_round", jobId: archived.id, label: "一面" },
    })) as { status: string; code?: string };
    expect(denied.status).toBe("failed");
    expect(denied.code).toBe("OPPORTUNITY_ARCHIVED");

    const foreign = await seedAccount(
      prisma,
      `other-${Date.now()}@example.com`,
    );
    const otherOpp = await prisma.jobOpportunity.create({
      data: { userId: foreign, title: "X", companyId },
    });
    const otherAttempt = await prisma.applicationAttempt.create({
      data: {
        userId: foreign,
        jobOpportunityId: otherOpp.id,
        channelLabel: "x",
        currentStageCategory: "DRAFT",
        outcome: "ACTIVE",
        createdVia: "TEST",
      },
    });
    const foreignStep = await prisma.applicationProcessStep.create({
      data: {
        applicationAttemptId: otherAttempt.id,
        category: PROCESS_STEP_CATEGORY.INTERVIEW,
        label: "theirs",
        sortOrder: 40,
        status: PROCESS_STEP_STATUS.PENDING,
        source: "USER",
      },
    });
    const crossed = (await executeInterviewWrite({
      userId,
      db: prisma,
      env: FEATURE_ON,
      rawInput: {
        action: "save_prep",
        stepId: foreignStep.id,
        prepPoints: ["nope"],
      },
    })) as { status: string; code?: string };
    expect(crossed.status).toBe("failed");
    expect(crossed.code).toBe("PROCESS_STEP_NOT_FOUND");
  });

  it("standard-path tool executes through the fallback transaction", async () => {
    const opportunity = await createOpportunity();
    const tool = buildInterviewWriteTool(userId, opportunity.id, {
      db: prisma,
      env: FEATURE_ON,
    });
    const result = (await exec(tool, {
      action: "upsert_round",
      label: "一面",
    })) as { status: string; jobId: string };
    expect(result.status).toBe("ok");
    expect(result.jobId).toBe(opportunity.id);
  });
});
