// @vitest-environment node
import fs from "node:fs";
import type { PrismaClient } from "@prisma/client";
import { simulateReadableStream, type UIMessage } from "ai";
import {
  AB_ROLLOUT_SCOPE_ENV,
  AB_RUNTIME_FEATURE_ENV,
  activateFreshAbNative,
} from "@/lib/career";
import { buildAgentChatSystemPrompt } from "@/lib/agent/prompt";
import { prepareWorkspaceTruthDelta } from "@/lib/agent/nativeContextBuilder";
import {
  parseConversationContext,
  serializeConversationContext,
  type AgentConversationContextV1,
} from "@/lib/agent/conversationContext";
import { admitConversationRequest, finishConversationRequest, type ConversationRequest } from "@/lib/agent/conversationRequest";
import { buildAgentTools } from "@/lib/agent/tools";
import { renderQuestionAnswerMarkdown } from "@/lib/questions/createQuestionFromNames";
import { resetDisposableDb, seedAccount } from "../helpers/backupTestDb";

const ctx = await vi.hoisted(async () => {
  const helpers = await import("../helpers/backupTestDb");
  const created = helpers.makeTestDbUrl();
  helpers.pushSchema(created.url);
  return created;
});

vi.mock("@/lib/db", async () => {
  const { PrismaClient } = await import("@prisma/client");
  return {
    default: new PrismaClient({ datasources: { db: { url: ctx.url } } }),
  };
});

let appPrisma: PrismaClient;
let runNativeStreamingTurn: typeof import("@/lib/agent/nativeStreamingTurn").runNativeStreamingTurn;
let userId: string;

beforeAll(async () => {
  appPrisma = (await import("@/lib/db")).default;
  runNativeStreamingTurn = (await import("@/lib/agent/nativeStreamingTurn")).runNativeStreamingTurn;
}, 120_000);

afterAll(async () => {
  await appPrisma?.$disconnect();
  try {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  } catch {
    // Windows EPERM temp cleanup tolerance.
  }
});

beforeEach(async () => {
  process.env[AB_RUNTIME_FEATURE_ENV] = "true";
  process.env[AB_ROLLOUT_SCOPE_ENV] = "full";
  await resetDisposableDb(appPrisma);
  await activateFreshAbNative(appPrisma);
  userId = await seedAccount(appPrisma, `awg-approval-cas-${Date.now()}@example.com`);
});

function createSink() {
  const chunks: Array<{ type: string; [key: string]: unknown }> = [];
  return {
    chunks,
    write: (part: { type: string; [key: string]: unknown }) => {
      chunks.push(part);
    },
    merge: () => {},
    onError: undefined,
  };
}

const usage = {
  inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 8, text: 8, reasoning: 0 },
};

function toolCallLanguageModel(toolCallId: string, toolName: string, args: Record<string, unknown>) {
  return {
    specificationVersion: "v3" as const,
    provider: "deepseek",
    modelId: "deepseek-v4-flash",
    supportedUrls: {},
    doGenerate: vi.fn(),
    doStream: vi.fn(async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "stream-start" as const, warnings: [] },
          { type: "tool-call" as const, toolCallId, toolName, input: JSON.stringify(args) },
          { type: "finish" as const, finishReason: { unified: "tool-calls" as const, raw: "tool_calls" }, usage },
        ],
      }),
    })),
  };
}

function textOnlyModel(reply: string) {
  return {
    specificationVersion: "v3" as const,
    provider: "deepseek",
    modelId: "deepseek-v4-flash",
    supportedUrls: {},
    doGenerate: vi.fn(),
    doStream: vi.fn(async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "stream-start" as const, warnings: [] },
          { type: "text-start" as const, id: "t-1" },
          { type: "text-delta" as const, id: "t-1", delta: reply },
          { type: "text-end" as const, id: "t-1" },
          { type: "finish" as const, finishReason: { unified: "stop" as const, raw: "stop" }, usage },
        ],
      }),
    })),
  };
}

function userMessage(text: string, id = "u-1"): UIMessage {
  return { id, role: "user", parts: [{ type: "text", text }] } as UIMessage;
}

function approvedAssistantMessage(input: {
  toolName: string;
  toolCallId: string;
  approvalId: string;
  toolInput: Record<string, unknown>;
}): UIMessage {
  const committedInput: Record<string, unknown> = { ...input.toolInput };
  delete committedInput.fieldEvidence;
  return {
    id: `a-${input.toolCallId}`,
    role: "assistant",
    parts: [{
      type: `tool-${input.toolName}`,
      toolCallId: input.toolCallId,
      state: "approval-responded",
      input: committedInput,
      approval: { id: input.approvalId, approved: true },
    }],
  } as unknown as UIMessage;
}

async function runTurn(input: {
  messages: UIMessage[];
  permissionMode: "ask" | "rules";
  languageModel: unknown;
  request?: ConversationRequest;
  conversationId?: string;
  conversationContext?: AgentConversationContextV1;
  agentRole?: string;
}) {
  const sink = createSink();
  const result = await runNativeStreamingTurn({
    userId,
    connectionId: "conn-deepseek",
    provider: "DEEPSEEK",
    backendKind: "LOCAL_BYOK",
    modelName: "deepseek-v4-flash",
    systemPrompt: buildAgentChatSystemPrompt("zh-CN", { freshNativeFull: true, voca: true }),
    freshNativeFull: true,
    canonicalJobs: true,
    voca: true,
    unified: true,
    permissionMode: input.permissionMode,
    messages: input.messages,
    writer: sink as never,
    signal: new AbortController().signal,
    deps: { languageModel: input.languageModel as never },
    ...(input.request ? { request: input.request } : {}),
    ...(input.conversationId ? { conversationId: input.conversationId } : {}),
    ...(input.conversationContext ? { conversationContext: input.conversationContext } : {}),
    ...(input.agentRole ? { agentRole: input.agentRole } : {}),
  });
  return { result, chunks: sink.chunks };
}

async function seedCanonicalJob(input: {
  userText: string;
  jobInput: Record<string, unknown>;
}) {
  const tools = buildAgentTools({
    userId,
    permissionMode: "full",
    canonicalJobs: true,
    freshNativeFull: true,
    voca: true,
    unified: true,
    messages: [userMessage(input.userText, "u-seed")],
    model: {} as never,
    provider: "test",
    modelName: "test",
    writer: createSink() as never,
  });
  const output = await (tools.add_job as unknown as {
    execute(input: unknown, options: unknown): Promise<{ created?: boolean; jobId?: string; jobOpportunityId?: string; validationError?: string }>;
  }).execute(input.jobInput, { toolCallId: "seed-add-job", messages: [] });
  if (!output.created) throw new Error(output.validationError ?? "seed add_job failed");
  return (output.jobOpportunityId ?? output.jobId)!;
}

describe("AWG approval resume and CAS watermark closure", () => {
  it("executes an approved grounded update_job after fieldEvidence is stripped from the durable input", async () => {
    const userText = "岗位 base 深圳，截止日期 2026-12-31，帮我跟进。";
    const seedInput = {
      company: "星澜智算",
      jobTitle: "AI 产品经理",
      location: "深圳",
      fieldEvidence: { location: "base 深圳" },
    };
    const jobId = await seedCanonicalJob({ userText, jobInput: seedInput });
    const updateInput = {
      jobId,
      deadlineOn: "2026-12-31",
      fieldEvidence: { deadlineOn: "截止日期 2026-12-31" },
    };
    const userMsg = userMessage(userText);
    const conversation = await appPrisma.chatConversation.create({
      data: {
        userId,
        executionPath: "API_STREAM",
        context: serializeConversationContext({ version: 1, items: [], permissionMode: "ask" }),
        messages: "[]",
      },
    });
    const sendRequest = await admitConversationRequest({
      userId,
      conversationId: conversation.id,
      requestId: crypto.randomUUID(),
      expectedRevision: conversation.revision,
      operation: "send",
      newMessage: userMsg,
    }, appPrisma);
    sendRequest.responseMessageId = "a-update-job-proposal";

    const first = await runTurn({
      messages: sendRequest.messages,
      permissionMode: "ask",
      languageModel: toolCallLanguageModel("tc-update-job-approved", "update_job", updateInput),
      request: sendRequest,
      conversationId: conversation.id,
      conversationContext: parseConversationContext(conversation.context),
    });
    expect(first.result.paused).toBe(true);
    expect(first.chunks.some((chunk) => chunk.type === "tool-approval-request")).toBe(true);
    expect((await appPrisma.jobOpportunity.findUniqueOrThrow({ where: { id: jobId } })).deadlineOn).toBeNull();

    const committedInput: Record<string, unknown> = { ...updateInput };
    delete committedInput.fieldEvidence;
    const pendingAssistant = {
      id: sendRequest.responseMessageId,
      role: "assistant",
      parts: [{
        type: "tool-update_job",
        toolCallId: "tc-update-job-approved",
        state: "approval-requested",
        input: committedInput,
        approval: { id: "ap-update-job-approved" },
      }],
    } as unknown as UIMessage;
    await finishConversationRequest(sendRequest, [...sendRequest.messages, pendingAssistant], appPrisma);

    const pendingRow = await appPrisma.chatConversation.findUniqueOrThrow({ where: { id: conversation.id } });
    const approvalRequest = await admitConversationRequest({
      userId,
      conversationId: conversation.id,
      requestId: crypto.randomUUID(),
      expectedRevision: pendingRow.revision,
      operation: "approval",
      approvalId: "ap-update-job-approved",
      decision: true,
    }, appPrisma);
    approvalRequest.responseMessageId = approvalRequest.messages.at(-1)?.role === "assistant"
      ? approvalRequest.messages.at(-1)!.id
      : "a-update-job-approval";

    const second = await runTurn({
      messages: approvalRequest.messages,
      permissionMode: "ask",
      languageModel: textOnlyModel("已更新截止日期。"),
      request: approvalRequest,
      conversationId: conversation.id,
      conversationContext: parseConversationContext(pendingRow.context),
    });

    const outputChunk = second.chunks.find((chunk) => chunk.type === "tool-output-available") as
      | { output?: { updated?: boolean; validationError?: string } }
      | undefined;
    expect(second.chunks.some((chunk) => chunk.type === "tool-output-denied")).toBe(false);
    expect(outputChunk?.output).toMatchObject({ updated: true });
    expect((await appPrisma.jobOpportunity.findUniqueOrThrow({ where: { id: jobId } })).deadlineOn).toBe("2026-12-31");
    await finishConversationRequest(approvalRequest, approvalRequest.messages, appPrisma);
    const persisted = JSON.parse(
      (await appPrisma.chatConversation.findUniqueOrThrow({ where: { id: conversation.id } })).messages,
    ) as UIMessage[];
    const receipt = persisted.flatMap((message) => message.parts ?? []).find(
      (part) => part.type === "tool-update_job" && part.toolCallId === "tc-update-job-approved",
    );
    expect(receipt).toMatchObject({ state: "output-available", output: { updated: true } });
  });

  it("executes an edited approved questions_write exactly once against only the target row", async () => {
    const questionRow = await appPrisma.question.create({
      data: {
        createdBy: userId,
        question: "Tell me about a production incident you handled",
        answer: null,
        isActive: true,
      },
    });
    const userMsg = userMessage("帮我把这道 incident 题的答案补完整。", "u-question-approval");
    const conversation = await appPrisma.chatConversation.create({
      data: {
        userId,
        executionPath: "API_STREAM",
        context: serializeConversationContext({
          version: 1,
          items: [],
          permissionMode: "ask",
          unlockedToolGroups: ["questions"],
        }),
        messages: "[]",
      },
    });
    const sendRequest = await admitConversationRequest({
      userId,
      conversationId: conversation.id,
      requestId: crypto.randomUUID(),
      expectedRevision: conversation.revision,
      operation: "send",
      newMessage: userMsg,
    }, appPrisma);
    sendRequest.responseMessageId = "a-question-write-proposal";
    const proposedInput = {
      action: "update",
      questionId: questionRow.id,
      answer: "The model proposed this complete incident answer.",
    };

    const first = await runTurn({
      messages: sendRequest.messages,
      permissionMode: "ask",
      languageModel: toolCallLanguageModel("tc-question-write-approved", "questions_write", proposedInput),
      request: sendRequest,
      conversationId: conversation.id,
      conversationContext: parseConversationContext(conversation.context),
    });
    expect(first.result.paused).toBe(true);
    expect(first.chunks.some((chunk) => chunk.type === "tool-approval-request")).toBe(true);
    expect((await appPrisma.question.findUniqueOrThrow({ where: { id: questionRow.id } })).answer).toBeNull();
    const proposalInputChunk = first.chunks.find(
      (chunk) => chunk.type === "tool-input-available" && chunk.toolCallId === "tc-question-write-approved",
    ) as { toolMetadata?: { vocatrya?: { originalVersions?: Record<string, unknown> } } } | undefined;
    expect(proposalInputChunk?.toolMetadata?.vocatrya?.originalVersions?.question).toMatchObject({
      hash: expect.any(String),
      length: expect.any(Number),
    });
    expect(proposalInputChunk?.toolMetadata?.vocatrya?.originalVersions?.answer).toBeNull();

    const pendingAssistant = {
      id: sendRequest.responseMessageId,
      role: "assistant",
      parts: [{
        type: "tool-questions_write",
        toolCallId: "tc-question-write-approved",
        state: "approval-requested",
        input: proposedInput,
        approval: { id: "ap-question-write-approved" },
        toolMetadata: proposalInputChunk?.toolMetadata,
      }],
    } as unknown as UIMessage;
    await finishConversationRequest(sendRequest, [...sendRequest.messages, pendingAssistant], appPrisma);

    const correctedAnswer = "The user corrected this exact incident answer before approval.";
    const pendingRow = await appPrisma.chatConversation.findUniqueOrThrow({ where: { id: conversation.id } });
    const approvalRequest = await admitConversationRequest({
      userId,
      conversationId: conversation.id,
      requestId: crypto.randomUUID(),
      expectedRevision: pendingRow.revision,
      operation: "approval",
      approvalId: "ap-question-write-approved",
      decision: true,
      editedInput: { action: "update", questionId: questionRow.id, answer: correctedAnswer },
    }, appPrisma);
    approvalRequest.responseMessageId = approvalRequest.messages.at(-1)?.role === "assistant"
      ? approvalRequest.messages.at(-1)!.id
      : "a-question-write-approval";

    const second = await runTurn({
      messages: approvalRequest.messages,
      permissionMode: "ask",
      languageModel: textOnlyModel("已写入这条题库答案。"),
      request: approvalRequest,
      conversationId: conversation.id,
      conversationContext: parseConversationContext(pendingRow.context),
    });
    expect(second.chunks.some((chunk) => chunk.type === "tool-output-denied")).toBe(false);
    const outputChunk = second.chunks.find((chunk) => chunk.type === "tool-output-available") as
      | { output?: { action?: string; saved?: boolean; noChanges?: boolean; changedFields?: string[]; validationError?: string } }
      | undefined;
    expect(outputChunk?.output).toMatchObject({
      action: "update",
      saved: true,
      noChanges: false,
    });
    expect(outputChunk?.output?.validationError).toBeUndefined();
    expect(outputChunk?.output?.changedFields).toEqual(["answer"]);

    const independent = new (await import("@prisma/client")).PrismaClient({ datasources: { db: { url: ctx.url } } });
    try {
      const after = await independent.question.findUniqueOrThrow({ where: { id: questionRow.id } });
      expect(after.answer).toBe(renderQuestionAnswerMarkdown(correctedAnswer));
      expect(after.question).toBe("Tell me about a production incident you handled");
    } finally {
      await independent.$disconnect();
    }
  });

  it("keeps evidence available for an idempotent replay after the first execution consumed verification", async () => {
    const userText = "岗位 base 深圳，截止日期 2026-12-31，帮我跟进。";
    const jobId = await seedCanonicalJob({
      userText,
      jobInput: {
        company: "星澜智算",
        jobTitle: "AI 产品经理",
        location: "深圳",
        fieldEvidence: { location: "base 深圳" },
      },
    });
    const updateInput = {
      jobId,
      deadlineOn: "2026-12-31",
      fieldEvidence: { deadlineOn: "截止日期 2026-12-31" },
    };
    const tools = buildAgentTools({
      userId,
      permissionMode: "ask",
      canonicalJobs: true,
      freshNativeFull: true,
      voca: true,
      unified: true,
      messages: [userMessage(userText)],
      model: {} as never,
      provider: "test",
      modelName: "test",
      writer: createSink() as never,
    });
    const writeTool = tools.update_job as unknown as {
      needsApproval(input: unknown, options: unknown): Promise<boolean>;
      execute(input: unknown, options: unknown): Promise<{ updated?: boolean; validationError?: string }>;
    };
    const toolCallId = "tc-consumed-verification-replay";
    await expect(writeTool.needsApproval(updateInput, { toolCallId, messages: [] })).resolves.toBe(true);
    await expect(writeTool.execute(updateInput, { toolCallId, messages: [] })).resolves.toMatchObject({ updated: true });

    const committedInput: Record<string, unknown> = { ...updateInput };
    delete committedInput.fieldEvidence;
    const approvalId = "ap-consumed-verification-replay";
    const resumeOptions = {
      toolCallId,
      messages: [
        { role: "assistant", content: [{ type: "tool-approval-request", toolCallId, approvalId }] },
        { role: "tool", content: [{ type: "tool-approval-response", approvalId, approved: true }] },
      ],
    };
    await expect(writeTool.needsApproval(committedInput, resumeOptions)).resolves.toBe(true);
    const replayed = await writeTool.execute(committedInput, resumeOptions);
    expect(replayed.validationError).toBeUndefined();
    expect(replayed.updated).toBe(true);
  });

  it("downgrades relative-time evidence to approval in rules mode and persists after approval", async () => {
    const userMsg = userMessage("这个岗位下周五前截止，工作地点上海。", "u-relative");
    const addInput = {
      company: "Acme",
      jobTitle: "Engineer",
      location: "上海",
      deadlineOn: "2026-01-16",
      fieldEvidence: {
        location: "工作地点上海",
        deadlineOn: "下周五前截止",
      },
    };

    const first = await runTurn({
      messages: [userMsg],
      permissionMode: "rules",
      languageModel: toolCallLanguageModel("tc-relative-add-job", "add_job", addInput),
    });
    expect(first.result.paused).toBe(true);
    expect(first.chunks.some((chunk) => chunk.type === "tool-approval-request")).toBe(true);
    expect(await appPrisma.jobOpportunity.count({ where: { userId } })).toBe(0);

    const second = await runTurn({
      messages: [
        userMsg,
        approvedAssistantMessage({
          toolName: "add_job",
          toolCallId: "tc-relative-add-job",
          approvalId: "ap-relative-add-job",
          toolInput: addInput,
        }),
      ],
      permissionMode: "rules",
      languageModel: textOnlyModel("已加入职位。"),
    });

    expect(second.chunks.some((chunk) => chunk.type === "tool-output-denied")).toBe(false);
    const outputChunk = second.chunks.find((chunk) => chunk.type === "tool-output-available") as
      | { output?: { created?: boolean; validationError?: string } }
      | undefined;
    expect(outputChunk?.output).toMatchObject({ created: true });
    expect(await appPrisma.jobOpportunity.count({ where: { userId } })).toBe(1);
  });

  it("lets a post-truth-delta rewrite use the live USER_CONFIRMED watermark instead of reporting stale", async () => {
    const task = await appPrisma.task.create({
      data: { userId, title: "Original task title", status: "in-progress", priority: 5 },
    });
    const conversationContext: AgentConversationContextV1 = {
      version: 1,
      items: [],
      unlockedToolGroups: ["workspace_admin"],
    };
    const tools = buildAgentTools({
      userId,
      permissionMode: "ask",
      agentRole: "pilot",
      canonicalJobs: true,
      conversationContext,
      unlockedToolGroups: ["workspace_admin"],
      messages: [],
      model: {} as never,
      provider: "test",
      modelName: "test",
      writer: createSink() as never,
    });
    await (tools.list_tasks as unknown as {
      execute(input: unknown, options: unknown): Promise<unknown>;
    }).execute({}, { toolCallId: "read-live-watermark", messages: [] });
    expect(conversationContext.observedEntityState?.observedFields[`task:${task.id}`]?.title).toMatchObject({
      value: "Original task title",
      authority: "OBSERVED",
    });

    await appPrisma.task.update({ where: { id: task.id }, data: { title: "User edited title" } });
    const delta = await prepareWorkspaceTruthDelta({
      userId,
      conversationContext,
      path: "api",
      db: appPrisma,
    });
    expect(delta.block).toContain("title=User edited title");
    conversationContext.observedEntityState = delta.context?.observedEntityState;

    const writeInput = { action: "update", taskId: task.id, title: "Model rewrite after confirmation" };
    const writeTool = tools.task_write as unknown as {
      needsApproval(input: unknown, options: unknown): Promise<boolean>;
      execute(input: unknown, options: unknown): Promise<{ saved?: boolean; staleWrite?: boolean; fieldDiffs?: Array<Record<string, unknown>> }>;
    };
    await expect(writeTool.needsApproval(writeInput, { toolCallId: "write-after-truth-delta", messages: [] })).resolves.toBe(true);
    const output = await writeTool.execute(writeInput, { toolCallId: "write-after-truth-delta", messages: [] });
    expect(output).toMatchObject({ saved: true });
    expect(output.staleWrite).not.toBe(true);
    expect(output.fieldDiffs).toEqual([
      expect.objectContaining({
        field: "title",
        before: "User edited title",
        after: "Model rewrite after confirmation",
        wasUserConfirmed: true,
      }),
    ]);
    expect((await appPrisma.task.findUniqueOrThrow({ where: { id: task.id } })).title).toBe("Model rewrite after confirmation");
  });

  it("still blocks a real stale write and preserves the authoritative database value", async () => {
    const task = await appPrisma.task.create({
      data: { userId, title: "Original task title", status: "in-progress", priority: 5 },
    });
    const conversationContext: AgentConversationContextV1 = {
      version: 1,
      items: [],
      unlockedToolGroups: ["workspace_admin"],
    };
    const tools = buildAgentTools({
      userId,
      permissionMode: "ask",
      agentRole: "pilot",
      canonicalJobs: true,
      conversationContext,
      unlockedToolGroups: ["workspace_admin"],
      messages: [],
      model: {} as never,
      provider: "test",
      modelName: "test",
      writer: createSink() as never,
    });
    await (tools.list_tasks as unknown as {
      execute(input: unknown, options: unknown): Promise<unknown>;
    }).execute({}, { toolCallId: "read-stale-watermark", messages: [] });
    await appPrisma.task.update({ where: { id: task.id }, data: { title: "User edited title" } });

    const writeInput = { action: "update", taskId: task.id, title: "Stale overwrite" };
    const writeTool = tools.task_write as unknown as {
      needsApproval(input: unknown, options: unknown): Promise<boolean>;
      execute(input: unknown, options: unknown): Promise<Record<string, unknown>>;
    };
    await expect(writeTool.needsApproval(writeInput, { toolCallId: "write-real-stale", messages: [] })).resolves.toBe(false);
    const output = await writeTool.execute(writeInput, { toolCallId: "write-real-stale", messages: [] });
    expect(output).toMatchObject({
      staleWrite: true,
      conflictFields: ["title"],
      latestSnapshot: {
        title: expect.objectContaining({ value: "User edited title", authority: "OBSERVED" }),
      },
    });
    expect((await appPrisma.task.findUniqueOrThrow({ where: { id: task.id } })).title).toBe("User edited title");
  });

  it("finish persistence does not replay historical OBSERVED receipts over USER_CONFIRMED watermarks", async () => {
    const taskId = "task-watermark";
    const requestId = crypto.randomUUID();
    const context = serializeConversationContext({
      version: 1,
      items: [],
      observedEntityState: {
        version: 1,
        observedFields: {
          [`task:${taskId}`]: {
            title: {
              value: "User edited title",
              authority: "USER_CONFIRMED",
              observedAt: "2026-01-02T00:00:00.000Z",
            },
          },
        },
      },
    });
    const oldRead = {
      id: "a-old-read",
      role: "assistant",
      parts: [{
        type: "tool-list_tasks",
        toolCallId: "old-read",
        state: "output-available",
        input: {},
        output: {
          status: "ok",
          tasks: [{ id: taskId, title: "Original task title", status: "in-progress", priority: 5 }],
        },
      }],
    } as unknown as UIMessage;
    const conversation = await appPrisma.chatConversation.create({
      data: {
        userId,
        executionPath: "API_STREAM",
        activeRequestId: requestId,
        activeRequestExpiresAt: new Date(Date.now() + 60_000),
        context,
        messages: JSON.stringify([oldRead]),
      },
    });
    const newRead = {
      id: "a-new-read",
      role: "assistant",
      parts: [{
        type: "tool-list_tasks",
        toolCallId: "new-read",
        state: "output-available",
        input: {},
        output: {
          status: "ok",
          tasks: [{ id: taskId, title: "User edited title", status: "in-progress", priority: 7 }],
        },
      }],
    } as unknown as UIMessage;

    await finishConversationRequest({
      operation: "send",
      userId,
      conversationId: conversation.id,
      requestId,
      revision: conversation.revision,
      messages: [],
      responseMessageId: "a-response",
      released: false,
      wrote: false,
    }, [
      oldRead,
      newRead,
      { id: "a-response", role: "assistant", parts: [{ type: "text", text: "done" }] } as UIMessage,
    ], appPrisma);

    const persisted = parseConversationContext(
      (await appPrisma.chatConversation.findUniqueOrThrow({ where: { id: conversation.id } })).context,
    );
    expect(persisted.observedEntityState?.observedFields[`task:${taskId}`]?.title).toMatchObject({
      value: "User edited title",
      authority: "USER_CONFIRMED",
    });
    expect(persisted.observedEntityState?.observedFields[`task:${taskId}`]?.priority).toMatchObject({
      value: 7,
      authority: "OBSERVED",
    });
  });
});
