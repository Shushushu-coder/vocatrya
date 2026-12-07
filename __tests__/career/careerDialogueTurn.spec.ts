import { buildAgentTools } from "@/lib/agent/tools";
import {
  prepareCareerDialogueTurn,
  runCareerDialogueTurn,
} from "@/lib/agent/careerDialogueTurn";
import { simulateReadableStream, tool, type ToolSet, type UIMessage } from "ai";
import { z } from "zod";

vi.mock("@/lib/agent/tools", () => ({
  buildAgentTools: vi.fn(),
}));

const userMsg = (text: string): UIMessage =>
  ({
    id: `u-${text.slice(0, 8)}`,
    role: "user",
    parts: [{ type: "text", text }],
  }) as UIMessage;

function captureWriter() {
  const chunks: { type: string; [k: string]: unknown }[] = [];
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

function singleResponseModel(text: string) {
  return {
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
          { type: "text-delta" as const, id: "t-1", delta: text },
          { type: "text-end" as const, id: "t-1" },
          {
            type: "finish" as const,
            finishReason: { unified: "stop" as const, raw: "stop" },
            usage: {
              inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 5, text: 5, reasoning: 0 },
            },
          },
        ],
      }),
    })),
  };
}

const baseInput = {
  userId: "user-1",
  connectionId: "conn-1",
  provider: "DEEPSEEK",
  backendKind: "LOCAL_BYOK",
  modelName: "deepseek-chat",
  systemPrompt: "You are the Vocatrya assistant.",
  pageContext: undefined,
} as const;

describe("Career Dialogue native streaming turn delegation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (buildAgentTools as any).mockReturnValue({} satisfies Partial<ToolSet>);
  });

  it("bypasses FAST_CHAT heuristic routing and structured-output desktop probes", async () => {
    const prepared = await prepareCareerDialogueTurn({
      messages: [userMsg("hi")],
      connection: { backendKind: "LOCAL_BYOK", provider: "DEEPSEEK" },
    });
    expect(prepared).toEqual({
      ok: true,
      decision: { route: "AGENT", reason: "NATIVE_STREAM" },
      routerDurationMs: 0,
    });
  });

  it("answers a greeting in one single streamText call without JSON decision round-trips", async () => {
    const lm = singleResponseModel("你好，有什么我可以帮你的？");
    const { writer, chunks } = captureWriter();

    const result = await runCareerDialogueTurn({
      ...baseInput,
      messages: [userMsg("hi")],
      writer,
      signal: new AbortController().signal,
      deps: { languageModel: lm as never },
    });

    expect(result.paused).toBe(false);
    expect(result.steps).toBe(1);
    expect(result.answerChars).toBe("你好，有什么我可以帮你的？".length);
    expect(result.decision).toEqual({ route: "AGENT", reason: "NATIVE_STREAM" });
    expect(lm.doStream).toHaveBeenCalledTimes(1);
    expect(buildAgentTools).toHaveBeenCalledTimes(1);
    expect(chunks.some((c) => c.type === "text-delta")).toBe(true);
    expect(chunks.some((c) => c.type === "finish")).toBe(true);
  });

  it("keeps approval gating on write tools in native streaming loop", async () => {
    const executed: unknown[] = [];
    (buildAgentTools as any).mockReturnValue({
      add_job: tool({
        description: "add",
        inputSchema: z.object({ company: z.string() }),
        needsApproval: () => true,
        execute: async (input) => {
          executed.push(input);
          return { created: true };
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
            {
              type: "tool-call" as const,
              toolCallId: "tc-1",
              toolName: "add_job",
              input: '{"company":"Acme"}',
            },
            {
              type: "finish" as const,
              finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
              usage: {
                inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 5, text: 5, reasoning: 0 },
              },
            },
          ],
        }),
      })),
    };

    const { writer, chunks } = captureWriter();
    const result = await runCareerDialogueTurn({
      ...baseInput,
      messages: [userMsg("保存这个岗位")],
      writer,
      signal: new AbortController().signal,
      deps: { languageModel: lm as never },
    });

    expect(result.paused).toBe(true);
    expect(executed).toEqual([]);
    expect(chunks.map((c) => c.type)).toContain("tool-approval-request");
  });

  it("stops immediately when signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const lm = singleResponseModel("never");
    const { writer } = captureWriter();

    await expect(
      runCareerDialogueTurn({
        ...baseInput,
        messages: [userMsg("hi")],
        writer,
        signal: controller.signal,
        deps: { languageModel: lm as never },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(lm.doStream).not.toHaveBeenCalled();
  });
});
