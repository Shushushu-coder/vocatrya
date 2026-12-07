import { readUIMessageStream, simulateReadableStream, tool, type ToolSet, type UIMessage, type UIMessageChunk } from "ai";
import { z } from "zod";
import { AIBusinessError } from "@/lib/ai/connections";
import { executeAIConnectionTextStream } from "@/lib/ai/streaming-execution";
import { buildAgentTools } from "@/lib/agent/tools";
import {
  resetPagePointerCacheForTests,
  runNativeStreamingTurn,
} from "@/lib/agent/nativeStreamingTurn";
import { rememberWriteDiffPreview } from "@/lib/agent/writeDiffPreview.server";

vi.mock("@/lib/agent/tools", () => ({
  buildAgentTools: vi.fn(),
}));

vi.mock("@/lib/ai/streaming-execution", () => ({
  executeAIConnectionTextStream: vi.fn(),
}));

const userMsg = (text: string, id = "u-1"): UIMessage =>
  ({
    id,
    role: "user",
    parts: [{ type: "text", text }],
  }) as UIMessage;

function captureWriter() {
  const chunks: Array<{ type: string; [k: string]: unknown }> = [];
  return {
    chunks,
    writer: {
      write: (part: { type: string }) => {
        chunks.push(part as { type: string });
      },
      merge: () => {},
      onError: undefined,
    } as never,
  };
}

const usage = {
  inputTokens: { total: 20, noCache: 10, cacheRead: 10, cacheWrite: 0 },
  outputTokens: { total: 10, text: 8, reasoning: 2 },
};

describe("runNativeStreamingTurn (MHNL-S1)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPagePointerCacheForTests();
    (buildAgentTools as any).mockReturnValue({} satisfies Partial<ToolSet>);
  });

  it("handles plain chat in a single streamText call without JSON decision round-trips", async () => {
    const lm = {
      specificationVersion: "v3" as const,
      provider: "deepseek",
      modelId: "deepseek-chat",
      supportedUrls: {},
      doGenerate: vi.fn(),
      doStream: vi.fn(async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start" as const, warnings: [] },
            { type: "text-start" as const, id: "t-1" },
            { type: "text-delta" as const, id: "t-1", delta: "Direct " },
            { type: "text-delta" as const, id: "t-1", delta: "answer." },
            { type: "text-end" as const, id: "t-1" },
            {
              type: "finish" as const,
              finishReason: { unified: "stop" as const, raw: "stop" },
              usage,
            },
          ],
        }),
      })),
    };

    const { writer, chunks } = captureWriter();
    const result = await runNativeStreamingTurn({
      userId: "u1",
      conversationId: "conv-plain",
      connectionId: "conn-1",
      provider: "DEEPSEEK",
      backendKind: "LOCAL_BYOK",
      modelName: "deepseek-chat",
      systemPrompt: "You are helpful.",
      messages: [userMsg("hello")],
      writer,
      signal: new AbortController().signal,
      deps: { languageModel: lm as never },
    });

    expect(result.paused).toBe(false);
    expect(result.steps).toBe(1);
    expect(result.answerChars).toBe("Direct answer.".length);
    expect(lm.doStream).toHaveBeenCalledTimes(1);
    expect(chunks.filter((c) => c.type === "text-delta").map((c) => c.delta)).toEqual([
      "Direct ",
      "answer.",
    ]);
  });

  it("executes multiple read-only tools concurrently in one step, isolates errors, and preserves toolCallId order", async () => {
    const events: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    (buildAgentTools as any).mockReturnValue({
      get_resume: tool({
        description: "read resume",
        inputSchema: z.object({}),
        execute: async () => {
          events.push("start:get_resume");
          await firstGate;
          events.push("end:get_resume");
          return { status: "ok", resumeId: "res-1", title: "Main" };
        },
      }),
      list_jobs: tool({
        description: "list jobs",
        inputSchema: z.object({}),
        execute: async () => {
          events.push("start:list_jobs");
          // Verify get_resume already started before list_jobs resolves, proving concurrency.
          releaseFirst();
          events.push("end:list_jobs");
          return { status: "ok", jobs: [{ id: "job-1", title: "SWE" }] };
        },
      }),
      list_interviews: tool({
        description: "list interviews",
        inputSchema: z.object({}),
        execute: async (): Promise<{ status: string }> => {
          events.push("start:list_interviews");
          throw new Error("DB locked momentarily");
        },
      }),
    } satisfies Partial<ToolSet>);

    let stepNum = 0;
    const lm = {
      specificationVersion: "v3" as const,
      provider: "deepseek",
      modelId: "deepseek-chat",
      supportedUrls: {},
      doGenerate: vi.fn(),
      doStream: vi.fn(async () => {
        stepNum += 1;
        if (stepNum === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: "stream-start" as const, warnings: [] },
                { type: "tool-call" as const, toolCallId: "tc-1", toolName: "get_resume", input: "{}" },
                { type: "tool-call" as const, toolCallId: "tc-2", toolName: "list_jobs", input: "{}" },
                { type: "tool-call" as const, toolCallId: "tc-3", toolName: "list_interviews", input: "{}" },
                {
                  type: "finish" as const,
                  finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
                  usage,
                },
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "stream-start" as const, warnings: [] },
              { type: "text-start" as const, id: "t-final" },
              { type: "text-delta" as const, id: "t-final", delta: "Summary ready." },
              { type: "text-end" as const, id: "t-final" },
              {
                type: "finish" as const,
                finishReason: { unified: "stop" as const, raw: "stop" },
                usage,
              },
            ],
          }),
        };
      }),
    };

    const { writer, chunks } = captureWriter();
    const result = await runNativeStreamingTurn({
      userId: "u1",
      conversationId: "conv-parallel",
      connectionId: "conn-1",
      provider: "DEEPSEEK",
      backendKind: "LOCAL_BYOK",
      modelName: "deepseek-chat",
      systemPrompt: "You are Insight.",
      messages: [userMsg("Summarize my resume, jobs, and interviews")],
      writer,
      signal: new AbortController().signal,
      deps: { languageModel: lm as never },
    });

    expect(result.steps).toBe(2);
    expect(result.paused).toBe(false);
    expect(events.slice(0, 3)).toEqual([
      "start:get_resume",
      "start:list_jobs",
      "end:list_jobs",
    ]);

    const toolOutputs = chunks.filter((c) => c.type === "tool-output-available");
    expect(toolOutputs.map((c) => c.toolCallId)).toEqual(["tc-1", "tc-2", "tc-3"]);
    expect(toolOutputs[2]?.output).toMatchObject({
      status: "tool_error",
      tool: "list_interviews",
      error: "DB locked momentarily",
    });
    // Concurrent outputs cross the ordering buffer; timing must be stamped at
    // arrival, not at flush, or the wait for earlier siblings inflates it.
    for (const output of toolOutputs) {
      const meta = (output.toolMetadata as { vocatrya?: Record<string, number> } | undefined)?.vocatrya;
      expect(typeof meta?.inputAvailableAtMs).toBe("number");
      expect(typeof meta?.outputAtMs).toBe("number");
      expect(typeof meta?.durationMs).toBe("number");
      expect(meta!.durationMs!).toBeGreaterThanOrEqual(0);
      expect(meta!.durationMs!).toBeLessThan(5000);
    }
  });

  it("preserves reasoning blocks across multi-step tool calls (deepseek-reasoner)", async () => {
    (buildAgentTools as any).mockReturnValue({
      list_jobs: tool({
        description: "list jobs",
        inputSchema: z.object({}),
        execute: async () => ({ jobs: [{ id: "j1", title: "Backend" }] }),
      }),
    } satisfies Partial<ToolSet>);

    const seenPrompts: unknown[] = [];
    let step = 0;
    const lm = {
      specificationVersion: "v3" as const,
      provider: "deepseek",
      modelId: "deepseek-reasoner",
      supportedUrls: {},
      doGenerate: vi.fn(),
      doStream: vi.fn(async (opts: { prompt: unknown }) => {
        seenPrompts.push(opts.prompt);
        step += 1;
        if (step === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: "stream-start" as const, warnings: [] },
                { type: "reasoning-start" as const, id: "r-1" },
                { type: "reasoning-delta" as const, id: "r-1", delta: "First I should list saved jobs." },
                { type: "reasoning-end" as const, id: "r-1" },
                { type: "tool-call" as const, toolCallId: "tc-r1", toolName: "list_jobs", input: "{}" },
                {
                  type: "finish" as const,
                  finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
                  usage,
                },
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "stream-start" as const, warnings: [] },
              { type: "reasoning-start" as const, id: "r-2" },
              { type: "reasoning-delta" as const, id: "r-2", delta: "Now summarize." },
              { type: "reasoning-end" as const, id: "r-2" },
              { type: "text-start" as const, id: "t-1" },
              { type: "text-delta" as const, id: "t-1", delta: "You have 1 job." },
              { type: "text-end" as const, id: "t-1" },
              {
                type: "finish" as const,
                finishReason: { unified: "stop" as const, raw: "stop" },
                usage,
              },
            ],
          }),
        };
      }),
    };

    const { writer, chunks } = captureWriter();
    await runNativeStreamingTurn({
      userId: "u1",
      conversationId: "conv-reasoner",
      connectionId: "conn-1",
      provider: "DEEPSEEK",
      backendKind: "LOCAL_BYOK",
      modelName: "deepseek-reasoner",
      systemPrompt: "System",
      messages: [userMsg("check my jobs")],
      writer,
      signal: new AbortController().signal,
      deps: { languageModel: lm as never },
    });

    expect(chunks.some((c) => c.type === "reasoning-delta")).toBe(true);
    expect(seenPrompts).toHaveLength(2);
    expect(JSON.stringify(seenPrompts[1])).toContain("First I should list saved jobs.");
    // Reasoning blocks carry the capsule's elapsed-time metadata end to end.
    const reasoningEnds = chunks.filter((c) => c.type === "reasoning-end");
    expect(reasoningEnds).toHaveLength(2);
    for (const end of reasoningEnds) {
      const meta = (end.providerMetadata as { vocatrya?: Record<string, number> } | undefined)?.vocatrya;
      expect(typeof meta?.startedAtMs).toBe("number");
      expect(typeof meta?.endedAtMs).toBe("number");
      expect(typeof meta?.durationMs).toBe("number");
    }
  });

  it("fails fast with TOOLS_NOT_SUPPORTED when upstream rejects tools (no JSON fallback)", async () => {
    const lm = {
      specificationVersion: "v3" as const,
      provider: "openrouter",
      modelId: "some/no-tools-model",
      supportedUrls: {},
      doGenerate: vi.fn(),
      doStream: vi.fn(async () => {
        throw new Error("No endpoints found that support tool use");
      }),
    };

    const { writer } = captureWriter();
    await expect(
      runNativeStreamingTurn({
        userId: "u1",
        conversationId: "conv-no-tools",
        connectionId: "conn-1",
        provider: "OPENROUTER",
        backendKind: "LOCAL_BYOK",
        modelName: "some/no-tools-model",
        systemPrompt: "System",
        messages: [userMsg("hi")],
        writer,
        signal: new AbortController().signal,
        deps: { languageModel: lm as never },
      }),
    ).rejects.toMatchObject({
      name: "AIBusinessError",
      code: "TOOLS_NOT_SUPPORTED",
    });
    expect(lm.doStream).toHaveBeenCalledTimes(1);
  });

  it("repairs malformed tool JSON / feeds validation error back in-loop for self-healing", async () => {
    const executedInputs: unknown[] = [];
    (buildAgentTools as any).mockReturnValue({
      get_job: tool({
        description: "get job",
        inputSchema: z.object({ jobId: z.string().min(1) }),
        execute: async (inp) => {
          executedInputs.push(inp);
          return { status: "ok", job: { id: inp.jobId, title: "Backend" } };
        },
      }),
    } satisfies Partial<ToolSet>);

    let step = 0;
    const lm = {
      specificationVersion: "v3" as const,
      provider: "deepseek",
      modelId: "deepseek-chat",
      supportedUrls: {},
      doGenerate: vi.fn(),
      doStream: vi.fn(async () => {
        step += 1;
        if (step === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: "stream-start" as const, warnings: [] },
                // Missing required jobId -> triggers repairToolCall + tool-error feedback to step 2
                { type: "tool-call" as const, toolCallId: "tc-bad", toolName: "get_job", input: "{}" },
                {
                  type: "finish" as const,
                  finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
                  usage,
                },
              ],
            }),
          };
        }
        if (step === 2) {
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: "stream-start" as const, warnings: [] },
                // Self-healed with fenced JSON that deterministic cleaner also repairs
                {
                  type: "tool-call" as const,
                  toolCallId: "tc-good",
                  toolName: "get_job",
                  input: '```json\n{"jobId":"job-42",}\n```',
                },
                {
                  type: "finish" as const,
                  finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
                  usage,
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
              { type: "text-delta" as const, id: "t-done", delta: "Found Backend job." },
              { type: "text-end" as const, id: "t-done" },
              {
                type: "finish" as const,
                finishReason: { unified: "stop" as const, raw: "stop" },
                usage,
              },
            ],
          }),
        };
      }),
    };

    const { writer } = captureWriter();
    const result = await runNativeStreamingTurn({
      userId: "u1",
      conversationId: "conv-repair",
      connectionId: "conn-1",
      provider: "DEEPSEEK",
      backendKind: "LOCAL_BYOK",
      modelName: "deepseek-chat",
      systemPrompt: "System",
      messages: [userMsg("read job 42")],
      writer,
      signal: new AbortController().signal,
      deps: { languageModel: lm as never },
    });

    expect(result.steps).toBe(3);
    expect(executedInputs).toEqual([{ jobId: "job-42" }]);
  });

  it("runs non-MCP ACCOUNT_LOGIN runtimes as honest text-only stream without pretending tool capabilities", async () => {
    (executeAIConnectionTextStream as any).mockImplementation(async function* () {
      yield { type: "text-delta", delta: "Text-only reply." };
      yield { type: "completed", text: "Text-only reply." };
    });

    const { writer, chunks } = captureWriter();
    const result = await runNativeStreamingTurn({
      userId: "u1",
      conversationId: "conv-text-only",
      connectionId: "conn-devin",
      provider: "DEVIN",
      backendKind: "DEVIN_RUNTIME",
      modelName: "swe-2",
      systemPrompt: "System",
      messages: [userMsg("How can I use Feishu?")],
      feishuTools: ["feishu_read_doc"],
      writer,
      signal: new AbortController().signal,
    });

    expect(result.paused).toBe(false);
    expect(result.answerChars).toBe("Text-only reply.".length);
    expect(buildAgentTools).not.toHaveBeenCalled();
    expect(chunks.some((c) => c.type === "text-delta")).toBe(true);
    const callArg = (executeAIConnectionTextStream as any).mock.calls[0][0] as {
      prompt: string;
    };
    expect(callArg.prompt).toContain("text-only mode with no Vocatrya business tools");
    expect(callArg.prompt).toContain("Feishu passed capability checks in Extensions");
    expect(callArg.prompt).toContain("the AI connection used for this turn cannot call Feishu tools");
  });

  it("splits mixed read and approval-gated write calls: reads finish, write pauses without execution", async () => {
    const events: string[] = [];
    (buildAgentTools as any).mockReturnValue({
      list_jobs: tool({
        description: "list jobs",
        inputSchema: z.object({}),
        execute: async () => {
          events.push("execute:list_jobs");
          return { status: "ok", jobs: [{ id: "job-1", title: "SWE" }] };
        },
      }),
      task_write: tool({
        description: "write task",
        inputSchema: z.object({ action: z.string(), title: z.string().optional(), status: z.string().optional() }),
        needsApproval: async (input, approval) => {
          // The production preview performs SQLite reads. AI SDK v6 has
          // already emitted tool-input-available while this asynchronous
          // approval hook is still settling; the stream adapter must hold and
          // enrich the input chunk instead of losing the authoritative diff.
          await new Promise((resolve) => setTimeout(resolve, 10));
          const stripped = { ...(input as Record<string, unknown>) };
          delete stripped.status;
          rememberWriteDiffPreview(approval.toolCallId, input, {
            input: stripped,
            changedFields: ["title"],
            fieldDiffs: [{ field: "title", before: "Old", after: "Prepare" }],
            noChanges: false,
          });
          return true;
        },
        execute: async () => {
          events.push("execute:task_write");
          return { status: "ok", saved: true };
        },
      }),
    } satisfies Partial<ToolSet>);

    const lm = {
      specificationVersion: "v3" as const,
      provider: "deepseek",
      modelId: "deepseek-chat",
      supportedUrls: {},
      doGenerate: vi.fn(),
      doStream: vi.fn(async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start" as const, warnings: [] },
            { type: "tool-call" as const, toolCallId: "read-1", toolName: "list_jobs", input: "{}" },
            { type: "tool-call" as const, toolCallId: "write-1", toolName: "task_write", input: '{"action":"create","title":"Prepare","status":"in-progress"}' },
            { type: "finish" as const, finishReason: { unified: "tool-calls" as const, raw: "tool_calls" }, usage },
          ],
        }),
      })),
    };

    const { writer, chunks } = captureWriter();
    const result = await runNativeStreamingTurn({
      userId: "u1",
      conversationId: "conv-mixed-approval",
      connectionId: "conn-1",
      provider: "DEEPSEEK",
      backendKind: "LOCAL_BYOK",
      modelName: "deepseek-chat",
      systemPrompt: "System",
      messages: [userMsg("list jobs and create a task")],
      writer,
      signal: new AbortController().signal,
      // VOCA-S1: task_write lives in the deferred workspace_admin group and is
      // pilot-only in the permission ceiling; this test exercises approval
      // splitting, so the role is pilot and the group starts unlocked.
      agentRole: "pilot",
      conversationContext: { version: 1, items: [], unlockedToolGroups: ["workspace_admin"] },
      deps: { languageModel: lm as never },
    });

    expect(result.paused).toBe(true);
    expect(events).toEqual(["execute:list_jobs"]);
    expect(lm.doStream).toHaveBeenCalledTimes(1);
    expect(chunks.some((c) => c.type === "tool-output-available" && c.toolCallId === "read-1")).toBe(true);
    expect(chunks.some((c) => c.type === "tool-approval-request" && c.toolCallId === "write-1")).toBe(true);
    const writeInput = chunks.find((c) => c.type === "tool-input-available" && c.toolCallId === "write-1");
    expect(writeInput?.input).toEqual({ action: "create", title: "Prepare" });
    expect((writeInput?.toolMetadata as any)?.vocatrya?.fieldDiffs).toEqual([
      { field: "title", before: "Old", after: "Prepare" },
    ]);
    const inputIndex = chunks.findIndex((c) => c.type === "tool-input-available" && c.toolCallId === "write-1");
    const approvalIndex = chunks.findIndex((c) => c.type === "tool-approval-request" && c.toolCallId === "write-1");
    expect(inputIndex).toBeGreaterThanOrEqual(0);
    expect(approvalIndex).toBeGreaterThan(inputIndex);
    expect(chunks.some((c) => c.type === "tool-output-available" && c.toolCallId === "write-1")).toBe(false);

    // End-to-end UI-stream deserialization: the approval state transition
    // must preserve the enriched input metadata exactly as the client reducer
    // will persist and later reload it.
    const stream = new ReadableStream<UIMessageChunk>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk as UIMessageChunk);
        controller.close();
      },
    });
    let deserialized: UIMessage | undefined;
    for await (const message of readUIMessageStream({ stream })) {
      deserialized = message as UIMessage;
    }
    const deserializedPart = deserialized?.parts.find(
      (part) => part.type === "tool-task_write",
    ) as { state?: string; toolMetadata?: Record<string, unknown> } | undefined;
    expect(deserializedPart?.state).toBe("approval-requested");
    expect((deserializedPart?.toolMetadata as any)?.vocatrya?.fieldDiffs).toEqual([
      { field: "title", before: "Old", after: "Prepare" },
    ]);
  });

  it("VOCA-S1: hides deferred tools initially and exposes them to later steps in the same turn after load_tool_group", async () => {
    let capturedUnlockState: { unlockedToolGroups: string[] } | undefined;
    (buildAgentTools as any).mockImplementation((ctx: {
      toolGroupUnlockState?: { unlockedToolGroups: string[] };
    }) => {
      capturedUnlockState = ctx.toolGroupUnlockState;
      return {
        list_jobs: tool({
          description: "list jobs",
          inputSchema: z.object({}),
          execute: async () => ({ status: "ok", jobs: [] }),
        }),
        task_write: tool({
          description: "write task",
          inputSchema: z.object({ action: z.string(), title: z.string().optional() }),
          execute: async () => ({ status: "ok", saved: true }),
        }),
        load_tool_group: tool({
          description: "unlock a deferred group",
          inputSchema: z.object({ group: z.string() }),
          execute: async (input) => {
            const state = ctx.toolGroupUnlockState;
            if (state && !state.unlockedToolGroups.includes(input.group)) {
              state.unlockedToolGroups = [...state.unlockedToolGroups, input.group];
            }
            return { status: "unlocked", group: input.group };
          },
        }),
      } satisfies Partial<ToolSet>;
    });

    const advertisedToolNames: string[][] = [];
    let stepNum = 0;
    const lm = {
      specificationVersion: "v3" as const,
      provider: "deepseek",
      modelId: "deepseek-chat",
      supportedUrls: {},
      doGenerate: vi.fn(),
      doStream: vi.fn(async (options: { tools?: Array<{ name: string }> }) => {
        stepNum += 1;
        advertisedToolNames.push((options.tools ?? []).map((advertised) => advertised.name));
        if (stepNum === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: "stream-start" as const, warnings: [] },
                {
                  type: "tool-call" as const,
                  toolCallId: "tc-load",
                  toolName: "load_tool_group",
                  input: '{"group":"workspace_admin"}',
                },
                {
                  type: "finish" as const,
                  finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
                  usage,
                },
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "stream-start" as const, warnings: [] },
              { type: "text-start" as const, id: "t-final" },
              { type: "text-delta" as const, id: "t-final", delta: "Group unlocked." },
              { type: "text-end" as const, id: "t-final" },
              {
                type: "finish" as const,
                finishReason: { unified: "stop" as const, raw: "stop" },
                usage,
              },
            ],
          }),
        };
      }),
    };

    const { writer, chunks } = captureWriter();
    const result = await runNativeStreamingTurn({
      userId: "u1",
      conversationId: "conv-voca-s1-unlock",
      connectionId: "conn-1",
      provider: "DEEPSEEK",
      backendKind: "LOCAL_BYOK",
      modelName: "deepseek-chat",
      systemPrompt: "System",
      messages: [userMsg("create a task for me")],
      writer,
      signal: new AbortController().signal,
      agentRole: "pilot",
      deps: { languageModel: lm as never },
    });

    expect(result.paused).toBe(false);
    expect(result.steps).toBe(2);
    // Step 1 advertises only core-resident tools; the deferred workspace_admin
    // write is invisible to the model until the unlock lands.
    expect(advertisedToolNames[0]).toEqual(
      expect.arrayContaining(["list_jobs", "load_tool_group"]),
    );
    expect(advertisedToolNames[0]).not.toContain("task_write");
    // The unlock executes inside step 1, so step 2 of the SAME turn already
    // carries the newly visible group schema — no new turn required.
    expect(advertisedToolNames[1]).toEqual(
      expect.arrayContaining(["list_jobs", "load_tool_group", "task_write"]),
    );
    expect(capturedUnlockState?.unlockedToolGroups).toEqual(["workspace_admin"]);
    const unlockOutput = chunks.find(
      (c) => c.type === "tool-output-available" && c.toolCallId === "tc-load",
    );
    expect(unlockOutput?.output).toMatchObject({ status: "unlocked", group: "workspace_admin" });
  });

});
