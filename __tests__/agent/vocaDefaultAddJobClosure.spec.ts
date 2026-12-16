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
import { AgentLoadSkillSchema } from "@/lib/agent/skills/registry";
import { CORE_RESIDENT_TOOL_NAMES } from "@/lib/agent/toolGroups";
import { resolveTurnExecutionPlan } from "@/lib/agent/turnExecutionPlan";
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

delete process.env[AB_RUNTIME_FEATURE_ENV];
delete process.env[AB_ROLLOUT_SCOPE_ENV];

let appPrisma: PrismaClient;
let runNativeStreamingTurn: typeof import("@/lib/agent/nativeStreamingTurn").runNativeStreamingTurn;
let getJobForAgent: typeof import("@/lib/agent/canonicalJobRead").getJobForAgent;
let userId: string;

beforeAll(async () => {
  appPrisma = (await import("@/lib/db")).default;
  runNativeStreamingTurn = (await import("@/lib/agent/nativeStreamingTurn"))
    .runNativeStreamingTurn;
  getJobForAgent = (await import("@/lib/agent/canonicalJobRead"))
    .getJobForAgent;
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
  vi.clearAllMocks();
  process.env[AB_RUNTIME_FEATURE_ENV] = "true";
  process.env[AB_ROLLOUT_SCOPE_ENV] = "full";
  await resetDisposableDb(appPrisma);
  await activateFreshAbNative(appPrisma);
  userId = await seedAccount(
    appPrisma,
    `voca-default-add-job-${Date.now()}@example.com`,
  );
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

function toolCallLanguageModel(
  toolCallId: string,
  toolName: string,
  args: Record<string, unknown>,
  followUpReply = "已帮你加入职位列表。",
) {
  let step = 0;
  return {
    specificationVersion: "v3" as const,
    provider: "deepseek",
    modelId: "deepseek-v4-flash",
    supportedUrls: {},
    doGenerate: vi.fn(),
    doStream: vi.fn(async () => {
      step += 1;
      if (step === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "stream-start" as const, warnings: [] },
              {
                type: "tool-call" as const,
                toolCallId,
                toolName,
                input: JSON.stringify(args),
              },
              {
                type: "finish" as const,
                finishReason: {
                  unified: "tool-calls" as const,
                  raw: "tool_calls",
                },
                usage: {
                  inputTokens: {
                    total: 120,
                    noCache: 120,
                    cacheRead: 0,
                    cacheWrite: 0,
                  },
                  outputTokens: { total: 40, text: 40, reasoning: 0 },
                },
              },
            ],
          }),
        };
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start" as const, warnings: [] },
            { type: "text-start" as const, id: "t-done" },
            { type: "text-delta" as const, id: "t-done", delta: followUpReply },
            { type: "text-end" as const, id: "t-done" },
            {
              type: "finish" as const,
              finishReason: { unified: "stop" as const, raw: "stop" },
              usage: {
                inputTokens: {
                  total: 160,
                  noCache: 40,
                  cacheRead: 120,
                  cacheWrite: 0,
                },
                outputTokens: { total: 16, text: 16, reasoning: 0 },
              },
            },
          ],
        }),
      };
    }),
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
          {
            type: "finish" as const,
            finishReason: { unified: "stop" as const, raw: "stop" },
            usage: {
              inputTokens: { total: 80, noCache: 80, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 12, text: 12, reasoning: 0 },
            },
          },
        ],
      }),
    })),
  };
}

describe("Voca 1.5.0 default execution add_job orchestration & SQLite closure", () => {
  it("exposes all 18 resident tools with default execution prompt and without action-pilot skill", () => {
    const plan = resolveTurnExecutionPlan({
      executionPath: "APP_ORCHESTRATED",
      voca: true,
      unified: true,
      freshNativeFull: true,
      permissionMode: "ask",
    });
    expect(plan.allowedToolNames).toEqual([...CORE_RESIDENT_TOOL_NAMES]);
    expect(plan.allowedToolNames).toHaveLength(18);
    expect(plan.allowedToolNames).toContain("add_job");
    expect(AgentLoadSkillSchema.safeParse({ skillId: "action-pilot" }).success).toBe(false);

    const systemPrompt = buildAgentChatSystemPrompt("zh-CN", {
      freshNativeFull: true,
      voca: true,
    });
    expect(systemPrompt).toContain("Execution capability is active by default");
    expect(systemPrompt).toContain("Default execution discipline");
    expect(systemPrompt).not.toContain("action-pilot");
  });

  it("completes the ask-mode approval gate + AWG fieldEvidence check + SQLite persistence loop", async () => {
    const systemPrompt = buildAgentChatSystemPrompt("zh-CN", {
      freshNativeFull: true,
      voca: true,
    });
    const plan = resolveTurnExecutionPlan({
      executionPath: "APP_ORCHESTRATED",
      voca: true,
      unified: true,
      freshNativeFull: true,
      permissionMode: "ask",
    });

    const userMsg: UIMessage = {
      id: "u-ask-1",
      role: "user",
      parts: [
        {
          type: "text",
          text: "刚在 Boss直聘 刷到星澜智算招 AI 产品经理，base 深圳，薪资 25-40K·15薪，截止日期 2026-12-31，负责企业级智能体工作台与知识库检索产品规划，帮我记一下。",
        },
      ],
    };

    const proposedInput = {
      company: "星澜智算",
      jobTitle: "AI 产品经理",
      location: "深圳",
      source: "Boss直聘",
      salaryRange: "25-40K·15薪",
      deadlineOn: "2026-12-31",
      jobDescription: "负责企业级智能体工作台与知识库检索产品规划",
      fieldEvidence: {
        salaryRange: "薪资 25-40K·15薪",
        deadlineOn: "截止日期 2026-12-31",
        location: "base 深圳",
        source: "Boss直聘",
      },
    };

    // Turn 1: Voca proposes add_job -> pauses at approval card, 0 DB rows written.
    const sink1 = createSink();
    const step1 = await runNativeStreamingTurn({
      userId,
      connectionId: "conn-deepseek",
      provider: "DEEPSEEK",
      backendKind: "LOCAL_BYOK",
      modelName: "deepseek-v4-flash",
      systemPrompt,
      freshNativeFull: true,
      canonicalJobs: true,
      voca: true,
      unified: true,
      permissionMode: "ask",
      executionPlan: plan,
      messages: [userMsg],
      writer: sink1 as never,
      signal: new AbortController().signal,
      deps: {
        languageModel: toolCallLanguageModel(
          "tc-voca-ask-1",
          "add_job",
          proposedInput,
        ) as never,
      },
    });
    expect(step1.paused).toBe(true);
    expect(sink1.chunks.map((c) => c.type)).toContain("tool-approval-request");
    expect(await appPrisma.jobOpportunity.count()).toBe(0);

    // Turn 2: User confirms the approval card -> commits to SQLite and reads back cleanly.
    const committedInput: Record<string, unknown> = { ...proposedInput };
    delete committedInput.fieldEvidence;
    const approvedAssistantMsg = {
      id: "a-ask-1",
      role: "assistant",
      parts: [
        {
          type: "tool-add_job",
          toolCallId: "tc-voca-ask-1",
          state: "approval-responded",
          input: committedInput,
          approval: { id: "ap-voca-1", approved: true },
        },
      ],
    } as unknown as UIMessage;

    const sink2 = createSink();
    await runNativeStreamingTurn({
      userId,
      connectionId: "conn-deepseek",
      provider: "DEEPSEEK",
      backendKind: "LOCAL_BYOK",
      modelName: "deepseek-v4-flash",
      systemPrompt,
      freshNativeFull: true,
      canonicalJobs: true,
      voca: true,
      unified: true,
      permissionMode: "ask",
      executionPlan: plan,
      messages: [userMsg, approvedAssistantMsg],
      writer: sink2 as never,
      signal: new AbortController().signal,
      deps: { languageModel: textOnlyModel("已将星澜智算 AI 产品经理加入职位列表。") as never },
    });

    expect(await appPrisma.jobOpportunity.count()).toBe(1);
    const outputChunk = sink2.chunks.find(
      (c) => c.type === "tool-output-available",
    ) as { output?: { created?: boolean; jobOpportunityId?: string; company?: string; title?: string } } | undefined;
    expect(outputChunk?.output).toMatchObject({
      created: true,
      company: "星澜智算",
      title: "AI 产品经理",
    });

    const saved = await getJobForAgent(userId, outputChunk!.output!.jobOpportunityId!);
    expect(saved).toMatchObject({
      status: "ok",
      job: {
        company: "星澜智算",
        title: "AI 产品经理",
        location: "深圳",
        source: "Boss直聘",
        salaryRange: "25-40K·15薪",
        deadlineOn: "2026-12-31",
      },
    });
  });

  it("executes single-turn optimistic write with verbatim span materialization and undo receipt in rules mode", async () => {
    const systemPrompt = buildAgentChatSystemPrompt("zh-CN", {
      freshNativeFull: true,
      voca: true,
    });
    const plan = resolveTurnExecutionPlan({
      executionPath: "APP_ORCHESTRATED",
      voca: true,
      unified: true,
      freshNativeFull: true,
      permissionMode: "rules",
    });

    const inlineJd =
      "岗位职责：负责核心实时计费与高并发 API 网关服务的架构设计与 Go 微服务研发，保障日均十亿级请求的低延迟与高可用；任职要求：精通 Golang 并发模型与分布式系统。";
    const userMsg: UIMessage = {
      id: "u-rules-1",
      role: "user",
      parts: [
        {
          type: "text",
          text: `朋友内推了云脉数科的 Go 后端开发工程师（上海），帮我收进列表：\n${inlineJd}`,
        },
      ],
    };

    const sink = createSink();
    const turn = await runNativeStreamingTurn({
      userId,
      connectionId: "conn-deepseek",
      provider: "DEEPSEEK",
      backendKind: "LOCAL_BYOK",
      modelName: "deepseek-v4-flash",
      systemPrompt,
      freshNativeFull: true,
      canonicalJobs: true,
      voca: true,
      unified: true,
      permissionMode: "rules",
      executionPlan: plan,
      messages: [userMsg],
      writer: sink as never,
      signal: new AbortController().signal,
      deps: {
        languageModel: toolCallLanguageModel("tc-rules-1", "add_job", {
          company: "云脉数科",
          jobTitle: "Go 后端开发工程师",
          location: "上海",
          jobDescriptionStart: "岗位职责：负责核心实时计费",
          jobDescriptionEnd: "Golang 并发模型与分布式系统。",
          fieldEvidence: { location: "（上海）" },
        }) as never,
      },
    });

    expect(turn.paused).toBe(false);
    expect(await appPrisma.jobOpportunity.count()).toBe(1);
    const outputChunk = sink.chunks.find(
      (c) => c.type === "tool-output-available",
    ) as { output?: { created?: boolean; jobOpportunityId?: string; undo?: { kind?: string } } } | undefined;
    expect(outputChunk?.output?.created).toBe(true);
    expect(outputChunk?.output?.undo).toBeDefined();

    const saved = await getJobForAgent(userId, outputChunk!.output!.jobOpportunityId!);
    expect(saved.status).toBe("ok");
    if (saved.status === "ok") {
      expect(saved.job.jobDescription).toContain("保障日均十亿级请求的低延迟与高可用");
    }
  });

  it("blocks ungrounded optional facts via AWG beforeWriteVerify before minting any approval card", async () => {
    const systemPrompt = buildAgentChatSystemPrompt("zh-CN", {
      freshNativeFull: true,
      voca: true,
    });
    const plan = resolveTurnExecutionPlan({
      executionPath: "APP_ORCHESTRATED",
      voca: true,
      unified: true,
      freshNativeFull: true,
      permissionMode: "ask",
    });

    const userMsg: UIMessage = {
      id: "u-hallucinated-1",
      role: "user",
      parts: [{ type: "text", text: "把华为的昇腾推理引擎工程师加进职位列表" }],
    };

    const sink = createSink();
    const turn = await runNativeStreamingTurn({
      userId,
      connectionId: "conn-deepseek",
      provider: "DEEPSEEK",
      backendKind: "LOCAL_BYOK",
      modelName: "deepseek-v4-flash",
      systemPrompt,
      freshNativeFull: true,
      canonicalJobs: true,
      voca: true,
      unified: true,
      permissionMode: "ask",
      executionPlan: plan,
      messages: [userMsg],
      writer: sink as never,
      signal: new AbortController().signal,
      deps: {
        languageModel: toolCallLanguageModel(
          "tc-ungrounded-1",
          "add_job",
          {
            company: "华为",
            jobTitle: "昇腾推理引擎工程师",
            deadlineOn: "2026-12-31", // fabricated deadline with no evidence
          },
          "已核对后仅缺少截止日期说明。",
        ) as never,
      },
    });

    expect(turn.paused).toBe(false);
    expect(sink.chunks.map((c) => c.type)).not.toContain("tool-approval-request");
    expect(await appPrisma.jobOpportunity.count()).toBe(0);
  });
});
