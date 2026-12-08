// @vitest-environment node

vi.mock("@/lib/db", () => ({ default: {} }));
vi.mock("@/lib/ai/byok-execution", () => ({
  resolveByokLanguageModel: vi.fn(async () => ({
    model: { id: "resolved-claude" },
    provider: "anthropic",
  })),
}));

import type { UIMessage } from "ai";
import { BYOK_BACKEND_KIND } from "@/lib/ai/connections";
import { executeCacheSharingForkedSummary } from "@/lib/agent/conversationSummaryFork.server";
import {
  conversationSummaryForkSnapshot,
  conversationSummaryForkSourceHash,
  rememberConversationSummaryForkSnapshot,
  resetConversationSummaryForkSnapshotsForTests,
} from "@/lib/agent/conversationSummaryForkCache";
import {
  condenseCareerDialogueSummary,
  type SummarySchedulerDeps,
} from "@/lib/agent/conversationSummaryScheduler";
import type { SummaryRepository } from "@/lib/agent/conversationSummaryStore";
import type { SummaryAttempt } from "@/lib/agent/conversationSummaryCommit";

function msgUser(id: string, text: string): UIMessage {
  return { id, role: "user", parts: [{ type: "text", text }] };
}

function msgAssistant(id: string, text: string): UIMessage {
  return { id, role: "assistant", parts: [{ type: "text", text }] };
}

function makeTurns(count: number): UIMessage[] {
  const out: UIMessage[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push(msgUser(`u${i}`, `Goal ${i}: ${"x".repeat(80)}`));
    out.push(msgAssistant(`a${i}`, `Answer ${i}: ${"y".repeat(80)}`));
  }
  return out;
}

function repositoryFor(messages: UIMessage[], committed: SummaryAttempt[]): SummaryRepository {
  return {
    load: async () => ({
      messages,
      resolvedConnectionId: "conn-1",
      resolvedModel: "claude-test",
      provider: "anthropic",
      backendKind: BYOK_BACKEND_KIND,
      archived: false,
      summary: null,
    }),
    commit: async (_userId, _conversationId, attempt) => {
      committed.push(attempt);
      return "committed";
    },
    recordFailure: async () => 1,
  };
}

beforeEach(() => {
  resetConversationSummaryForkSnapshotsForTests();
});

describe("§4.4 cache-sharing forked summarization", () => {
  it("appends one temporary no-tools user instruction after the hot prefix and moves the Anthropic write breakpoint left", async () => {
    const generateTextImpl = vi.fn(async () => ({ text: "fork summary" }));
    const tools = {
      list_jobs: { description: "List jobs", inputSchema: { jsonSchema: { type: "object" } } },
    } as never;

    const result = await executeCacheSharingForkedSummary({
      userId: "u1",
      connectionId: "conn-1",
      provider: "anthropic",
      backendKind: BYOK_BACKEND_KIND,
      model: "claude-test",
      system: "hot system",
      messages: [{ role: "user", content: "hot transcript" }],
      tools,
      prompt: "temporary summary instruction",
      maxOutputTokens: 700,
    }, { generateTextImpl: generateTextImpl as never });

    expect(result.text).toBe("fork summary");
    const call = (generateTextImpl.mock.calls[0] as unknown[])[0] as {
      system: { content: string; providerOptions?: { anthropic?: { cacheControl?: unknown } } };
      messages: Array<{ role: string; content: unknown; providerOptions?: { anthropic?: { cacheControl?: unknown } } }>;
      tools: unknown;
      toolChoice?: string;
      maxOutputTokens?: number;
    };
    expect(call.system.content).toBe("hot system");
    expect(call.system.providerOptions?.anthropic?.cacheControl).toEqual({ type: "ephemeral" });
    expect(call.messages).toHaveLength(2);
    expect(call.messages[0]).toMatchObject({ role: "user", content: "hot transcript" });
    expect(call.messages[0].providerOptions?.anthropic?.cacheControl).toEqual({ type: "ephemeral" });
    expect(call.messages[1].role).toBe("user");
    expect(String(call.messages[1].content)).toContain("temporary summary instruction");
    expect(String(call.messages[1].content)).toContain("tools are disabled");
    expect(call.messages[1].providerOptions).toBeUndefined();
    expect(call.tools).toBe(tools);
    expect(call.toolChoice).toBe("none");
    expect(call.maxOutputTokens).toBe(700);
  });

  it("uses the forked executor when the unchanged hot-prefix snapshot is available", async () => {
    const messages = makeTurns(12);
    const sourceMessages = messages.slice(0, 22);
    rememberConversationSummaryForkSnapshot({
      conversationId: "conv-fork",
      connectionId: "conn-1",
      provider: "anthropic",
      backendKind: BYOK_BACKEND_KIND,
      modelName: "claude-test",
      system: "hot system",
      tools: {
        z_tool: {
          description: "Z",
          inputSchema: { jsonSchema: { type: "object" } },
          execute: () => undefined,
        },
      } as never,
      modelMessages: [
        { role: "user", content: "hot u" },
        { role: "assistant", content: "hot a" },
      ],
      sourceMessages,
      nowMs: 1,
    });
    expect(conversationSummaryForkSourceHash(sourceMessages)).toBeTruthy();

    const committed: SummaryAttempt[] = [];
    const executeForkedText = vi.fn(async () => ({ text: "forked six-section summary" }));
    const executeText = vi.fn(async () => ({ text: "independent summary" }));
    const deps: SummarySchedulerDeps = {
      now: () => 10_000,
      repository: repositoryFor(messages, committed),
      executeText,
      executeForkedText,
    };

    const result = await condenseCareerDialogueSummary(
      { userId: "u1", conversationId: "conv-fork", mode: "manual" },
      deps,
    );
    expect(result).toMatchObject({ status: "committed" });
    expect(executeForkedText).toHaveBeenCalledTimes(1);
    expect(executeText).not.toHaveBeenCalled();
    const forkInput = (executeForkedText.mock.calls[0] as unknown[])[0] as {
      system: string;
      prompt: string;
      messages: Array<{ role: string; content: unknown }>;
      tools: Record<string, Record<string, unknown>>;
    };
    expect(forkInput.system).toBe("hot system");
    expect(forkInput.prompt).toContain("career-dialogue-summary-v3");
    expect(forkInput.messages.slice(0, 2).map((m) => m.content)).toEqual(["hot u", "hot a"]);
    // The two post-turn transcript messages are appended after the captured
    // prefix; the temporary instruction is added only inside the executor.
    expect(forkInput.messages.slice(-2).map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(forkInput.tools.z_tool.description).toBe("Z");
    expect(forkInput.tools.z_tool.execute).toBeUndefined();
    expect(committed).toHaveLength(1);
    expect(committed[0].text).toBe("forked six-section summary");
    // A committed compaction changes the canonical prefix itself; the stale
    // pre-compaction snapshot must never be reused for a later compaction.
    expect(conversationSummaryForkSnapshot("conv-fork")).toBeNull();
  });

  it("falls back to the independent summary channel when the forked call fails", async () => {
    const messages = makeTurns(12);
    rememberConversationSummaryForkSnapshot({
      conversationId: "conv-fallback",
      connectionId: "conn-1",
      provider: "anthropic",
      backendKind: BYOK_BACKEND_KIND,
      modelName: "claude-test",
      system: "hot system",
      tools: {} as never,
      modelMessages: [{ role: "user", content: "hot transcript" }],
      sourceMessages: messages,
      nowMs: 1,
    });

    const committed: SummaryAttempt[] = [];
    const executeForkedText = vi.fn(async () => {
      throw new Error("upstream does not support toolChoice none");
    });
    const executeText = vi.fn(async () => ({ text: "independent six-section summary" }));
    const result = await condenseCareerDialogueSummary(
      { userId: "u1", conversationId: "conv-fallback", mode: "manual" },
      {
        now: () => 10_000,
        repository: repositoryFor(messages, committed),
        executeText,
        executeForkedText,
      },
    );

    expect(result).toMatchObject({ status: "committed" });
    expect(executeForkedText).toHaveBeenCalledTimes(1);
    expect(executeText).toHaveBeenCalledTimes(1);
    expect(committed[0]?.text).toBe("independent six-section summary");
  });
});
