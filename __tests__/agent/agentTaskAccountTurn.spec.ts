// @vitest-environment node
/**
 * Task-session wiring for the native streaming turn (MHNL-S1): agentTaskId +
 * handoffLine reach the model context, the task tool extension reaches the
 * registry, and a turn without a task binding is byte-identical. Fake model
 * only.
 */
import { simulateReadableStream, type ToolSet, type UIMessage } from "ai";
import { buildAgentTools } from "@/lib/agent/tools";
import { runCareerDialogueTurn } from "@/lib/agent/careerDialogueTurn";

vi.mock("@/lib/agent/tools", () => ({ buildAgentTools: vi.fn() }));

const LINE =
  "Active task state (system-maintained, verified 2026-11-19T00:00:00.000Z):\nTask: 测试场 · milestone=PRACTICING · blocked=no\nNext: Answer mock question 1";

const userMsg = (text: string): UIMessage =>
  ({ id: `u-${text.slice(0, 6)}`, role: "user", parts: [{ type: "text", text }] }) as UIMessage;

function captureWriter() {
  return {
    write: () => {},
    merge: () => {},
    onError: undefined,
  } as never;
}

const usage = {
  inputTokens: { total: 20, noCache: 10, cacheRead: 10, cacheWrite: 0 },
  outputTokens: { total: 10, text: 8, reasoning: 2 },
};

function fakeLanguageModel() {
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
          { type: "text-delta" as const, id: "t-1", delta: "ok" },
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
}

const baseInput = {
  userId: "user-1",
  connectionId: "conn-1",
  provider: "DEEPSEEK",
  backendKind: "LOCAL_BYOK",
  modelName: "deepseek-chat",
  systemPrompt: "You are the Vocatrya assistant.",
  agentRole: "pilot",
} as const;

beforeEach(() => {
  vi.clearAllMocks();
  (buildAgentTools as any).mockReturnValue({} satisfies Partial<ToolSet>);
});

const promptJson = (lm: ReturnType<typeof fakeLanguageModel>) =>
  JSON.stringify((lm.doStream as any).mock.calls[0][0].prompt);

async function runTurn(extra: Record<string, unknown>) {
  const lm = fakeLanguageModel();
  await runCareerDialogueTurn({
    ...baseInput,
    messages: [userMsg("save this job")],
    writer: captureWriter(),
    signal: new AbortController().signal,
    deps: { languageModel: lm as never },
    ...extra,
  });
  return lm;
}

describe("task session turn", () => {
  it("carries the handoff line to the model and the tool extension to the registry", async () => {
    const lm = await runTurn({
      agentTaskId: "task-1",
      handoffLine: LINE,
      taskExtraTools: ["match_job", "get_resume"],
    });
    expect(promptJson(lm)).toContain("Active task state (system-maintained");
    expect(promptJson(lm)).toContain("Next: Answer mock question 1");
    expect((buildAgentTools as any).mock.calls[0][0]).toMatchObject({
      agentRole: "pilot",
      taskExtraTools: ["match_job", "get_resume"],
    });
  });
});

describe("ordinary turn (no task binding)", () => {
  it("never shows a handoff line, even if one is passed without a task id", async () => {
    const lm = await runTurn({ handoffLine: LINE });
    expect(promptJson(lm)).not.toContain("Active task state");
    expect((buildAgentTools as any).mock.calls[0][0].taskExtraTools).toBeUndefined();
  });

  it("is byte-identical with and without the (absent) task fields", async () => {
    const plain = promptJson(await runTurn({}));
    expect(
      promptJson(await runTurn({ agentTaskId: null, handoffLine: undefined, taskExtraTools: null })),
    ).toEqual(plain);
    expect(promptJson(await runTurn({ agentTaskId: undefined }))).toEqual(plain);
  });
});
