// @vitest-environment node
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import type { UIMessage } from "ai";
import { activateFreshAbNative } from "@/lib/career";
import {
  admitConversationRequest,
  cancelConversationRequest,
  type ConversationRequest,
} from "@/lib/agent/conversationRequest";
import { buildReviewResumeTool } from "@/lib/agent/tools/reviewResume";
import { executeAIConnectionTextStream } from "@/lib/ai/streaming-execution";
import {
  executeAgentAnalysisTask,
  toAgentBackgroundTaskDTO,
} from "@/lib/harness/agentAnalysis";
import { harnessRunnerTick } from "@/lib/harness/runner";
import { claimNextHarnessTask, requestTaskCancel } from "@/lib/harness/taskService";
import { HARNESS_TASK_KIND, HARNESS_TASK_STATUS } from "@/lib/harness/types";
import {
  makeAbTestDbUrl,
  migrateDeploy,
  preparePrismaProject,
} from "../helpers/abSchemaTestDb";
import { resetDisposableDb, seedAccount } from "../helpers/backupTestDb";

vi.mock("@/lib/ai/streaming-execution", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai/streaming-execution")>();
  return {
    ...actual,
    executeAIConnectionTextStream: vi.fn(),
  };
});

const ctx = await vi.hoisted(async () => {
  const helpers = await import("../helpers/abSchemaTestDb");
  return helpers.makeAbTestDbUrl();
});

vi.mock("@/lib/db", async () => {
  const { PrismaClient } = await import("@prisma/client");
  return {
    default: new PrismaClient({ datasources: { db: { url: ctx.url } } }),
  };
});

const prisma = new PrismaClient({ datasources: { db: { url: ctx.url } } });
const streamSpy = vi.mocked(executeAIConnectionTextStream);

const VALID_REVIEW_TEXT =
  "SCORES: overall=84 impact=80 clarity=86 ats=82\n\n## Summary\n\nSolid engineering progression.";

let userId: string;

beforeAll(() => {
  migrateDeploy(ctx.url, preparePrismaProject(ctx.dir));
}, 120_000);

afterAll(async () => {
  await prisma.$disconnect();
  try {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  } catch {
    // Windows temp cleanup flake.
  }
});

beforeEach(async () => {
  vi.clearAllMocks();
  await resetDisposableDb(prisma);
  userId = await seedAccount(prisma, `agent-bg-s4-${Date.now()}@example.com`);
  await activateFreshAbNative(prisma);
  streamSpy.mockImplementation(async function* () {
    yield { type: "text-delta", delta: VALID_REVIEW_TEXT };
    yield { type: "completed", text: VALID_REVIEW_TEXT };
  });
});

const LONG_RESUME_BODY =
  "Built distributed Node.js, TypeScript, Next.js, Electron, and SQLite services across 5+ years of production engineering. Designed resilient local-first workflows, reduced API latency by 35%, authored automated integration suites, and mentored cross-functional teams delivering desktop and cloud products at scale.";

async function seedLegacyResume(title = "Backend Resume") {
  let profile = await prisma.profile.findFirst({ where: { userId } });
  if (!profile) {
    profile = await prisma.profile.create({ data: { userId } });
  }
  return prisma.resume.create({
    data: {
      profileId: profile.id,
      title,
      ResumeSections: {
        create: [
          {
            sectionTitle: "Summary",
            sectionType: "summary",
            summary: {
              create: {
                content: LONG_RESUME_BODY,
              },
            },
          },
        ],
      },
    },
  });
}

async function seedAbVariant(name = "Targeted Variant") {
  const variant = await prisma.resumeVariant.create({
    data: { userId, name },
  });
  const version = await prisma.resumeVariantVersion.create({
    data: {
      resumeVariantId: variant.id,
      versionNumber: 1,
      status: "DRAFT",
    },
  });
  await prisma.resumeVariant.update({
    where: { id: variant.id },
    data: { currentVersionId: version.id },
  });
  const section = await prisma.resumeVariantSection.create({
    data: { resumeVariantVersionId: version.id, title: "Experience", sortOrder: 0 },
  });
  const item = await prisma.resumeVariantSectionItem.create({
    data: {
      resumeVariantSectionId: section.id,
      itemKind: "MANUAL",
      materialTitleSnapshot: "Acme Backend Engineer",
      sortOrder: 0,
    },
  });
  await prisma.resumeExpression.create({
    data: {
      resumeVariantSectionItemId: item.id,
      kind: "BULLET",
      content: LONG_RESUME_BODY,
      sortOrder: 0,
    },
  });
  return { variant, version };
}

async function seedConvoAndRequest(userMsgId: string): Promise<{
  convoId: string;
  request: ConversationRequest;
}> {
  const convo = await prisma.chatConversation.create({
    data: { userId, messages: "[]" },
  });
  const request = await admitConversationRequest(
    {
      userId,
      conversationId: convo.id,
      requestId: `req-${randomUUID()}`,
      expectedRevision: convo.revision,
      operation: "send",
      newMessage: {
        id: userMsgId,
        role: "user",
        parts: [{ type: "text", text: "Review my resume" }],
      } as UIMessage,
    },
    prisma,
  );
  request.responseMessageId = `resp-${randomUUID()}`;
  return { convoId: convo.id, request };
}

function sampleProvenance() {
  return {
    schemaVersion: 1 as const,
    managedBindingId: "bind-1",
    requestedModelKey: "deepseek-chat",
    upstreamModelId: "deepseek-chat",
    mappingRevision: "rev-1",
    adapterContractRevision: "v1",
  };
}

describe("MHNL-S4 background analysis tasks", () => {
  it("enqueues review_resume immediately, scopes sequential toolCallIds without conflict, and preserves managed context", async () => {
    const ab1 = await seedAbVariant("Resume A");
    const ab2 = await seedAbVariant("Resume B");
    const c1 = await seedConvoAndRequest("user-turn-1");
    const c2 = await seedConvoAndRequest("user-turn-2");

    const managed = {
      provenance: sampleProvenance(),
      resourceKey: `conversation:${c1.convoId}`,
      operationId: `dialogue:${c1.convoId}:${c1.request.requestId}`,
    };

    const tool1 = buildReviewResumeTool({
      userId,
      model: { id: "fake" } as never,
      provider: "DEEPSEEK",
      modelName: "deepseek-chat",
      writer: { write: vi.fn(), merge: vi.fn() } as never,
      guard: { running: false },
      request: c1.request,
      backgroundTasks: {
        connectionId: "managed-conn-1",
        provider: "DEEPSEEK",
        modelName: "deepseek-chat",
        managed,
      },
    });
    const tool2 = buildReviewResumeTool({
      userId,
      model: { id: "fake" } as never,
      provider: "DEEPSEEK",
      modelName: "deepseek-chat",
      writer: { write: vi.fn(), merge: vi.fn() } as never,
      guard: { running: false },
      request: c2.request,
      backgroundTasks: {
        connectionId: "managed-conn-1",
        provider: "DEEPSEEK",
        modelName: "deepseek-chat",
      },
    });

    const r1 = (await tool1.execute!(
      { resumeTitle: ab1.variant.name },
      { toolCallId: "call_1", messages: [] },
    )) as { status: string; taskId: string; kind: string; taskStatus: string };
    const r2 = (await tool2.execute!(
      { resumeTitle: ab2.variant.name },
      { toolCallId: "call_1", messages: [] },
    )) as { status: string; taskId: string; kind: string; taskStatus: string };

    expect(r1).toMatchObject({ status: "backgrounded", kind: HARNESS_TASK_KIND.AGENT_REVIEW_RESUME });
    expect(r2).toMatchObject({ status: "backgrounded", kind: HARNESS_TASK_KIND.AGENT_REVIEW_RESUME });
    expect(r1.taskId).not.toBe(r2.taskId);

    const t1 = await prisma.harnessTask.findUniqueOrThrow({ where: { id: r1.taskId } });
    const parsed1 = JSON.parse(t1.inputJson) as { connection?: { managed?: { resourceKey: string } } };
    expect(parsed1.connection?.managed?.resourceKey).toBe(managed.resourceKey);

    await requestTaskCancel(prisma, userId, r1.taskId);
    await requestTaskCancel(prisma, userId, r2.taskId);
    await vi.waitFor(async () => {
      const rows = await prisma.harnessTask.findMany({
        where: { id: { in: [r1.taskId, r2.taskId] } },
        select: { status: true },
      });
      expect(rows.every((row) => ["SUCCEEDED", "FAILED", "CANCELLED"].includes(row.status))).toBe(true);
    }, { timeout: 5000, interval: 50 });

    await cancelConversationRequest(userId, c1.convoId, c1.request.requestId, prisma);
    await cancelConversationRequest(userId, c2.convoId, c2.request.requestId, prisma);
  });

  it("executes claimed AGENT_REVIEW_RESUME with managed invocationKey, persists DTO result, and recovers expired leases", async () => {
    const ab = await seedAbVariant("Main Backend");
    const conn = await prisma.aIConnection.create({
      data: {
        userId,
        backendKind: "MANAGED",
        provider: "HOSTED",
        displayName: "Managed Account",
        status: "CONNECTED",
      },
    });

    const { createAgentAnalysisTask } = await import("@/lib/harness/agentAnalysis");
    const { task } = await createAgentAnalysisTask(prisma, userId, {
      kind: HARNESS_TASK_KIND.AGENT_REVIEW_RESUME,
      requestKey: `review:test-${randomUUID()}`,
      review: {
        v: "1",
        target: {
          family: "ab",
          variantId: ab.variant.id,
          title: ab.variant.name,
          versionId: ab.version.id,
        },
        connection: {
          connectionId: conn.id,
          modelName: "deepseek-chat",
          provider: "DEEPSEEK",
          managed: {
            provenance: sampleProvenance(),
            resourceKey: "conversation:conv-s4",
          },
        },
      },
    });

    // Simulate a crashed process that held an expired lease in RUNNING state.
    const firstClaim = await claimNextHarnessTask(prisma, { owner: "dead-worker", leaseMs: 60_000 });
    expect(firstClaim?.taskId).toBe(task.id);
    await prisma.harnessTask.update({
      where: { id: task.id },
      data: { leaseUntil: new Date(Date.now() - 60_000) },
    });

    await harnessRunnerTick(prisma);

    const settled = await prisma.harnessTask.findUniqueOrThrow({ where: { id: task.id } });
    expect(settled.status).toBe(HARNESS_TASK_STATUS.SUCCEEDED);
    expect(settled.claimEpoch).toBe(2);
    expect(streamSpy).toHaveBeenCalledTimes(1);
    const callArg = streamSpy.mock.calls[0]?.[0];
    expect(callArg?.operationId).toMatch(/^agent-review-task:/);
    expect(callArg?.invocationKey).toBe(`${callArg?.operationId}:nested:${callArg?.operationId}:0`);
    expect(callArg?.managedResource).toEqual({
      business: "CAREER_DIALOGUE",
      resourceKey: "conversation:conv-s4",
    });

    const dto = await toAgentBackgroundTaskDTO(prisma, settled);
    expect(dto.status).toBe("SUCCEEDED");
    expect(dto.result).toMatchObject({
      status: "ok",
      resumeId: ab.variant.id,
      title: ab.variant.name,
      scores: { overall: 84, impact: 80, clarity: 86 },
    });
  });

  it("settles CANCELLING AGENT_REVIEW_RESUME tasks cleanly without persisting reviewData", async () => {
    const resume = await seedLegacyResume("Cancel Check");
    const { createAgentAnalysisTask } = await import("@/lib/harness/agentAnalysis");
    const { task } = await createAgentAnalysisTask(prisma, userId, {
      kind: HARNESS_TASK_KIND.AGENT_REVIEW_RESUME,
      requestKey: `review:cancel-${randomUUID()}`,
      review: {
        v: "1",
        target: { family: "legacy", resumeId: resume.id, title: resume.title },
        connection: { connectionId: "c1", modelName: "deepseek-chat", provider: "DEEPSEEK" },
      },
    });
    const claim = await claimNextHarnessTask(prisma, { owner: "worker-1", leaseMs: 60_000 });
    expect(claim?.taskId).toBe(task.id);
    await requestTaskCancel(prisma, userId, task.id);

    await executeAgentAnalysisTask(prisma, claim!);

    const settled = await prisma.harnessTask.findUniqueOrThrow({ where: { id: task.id } });
    expect(settled.status).toBe(HARNESS_TASK_STATUS.CANCELLED);
    const untouched = await prisma.resume.findUniqueOrThrow({ where: { id: resume.id } });
    expect(untouched.reviewData).toBeNull();
  });
});
