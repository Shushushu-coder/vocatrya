import { resolveTurnExecutionPlan } from "@/lib/agent/turnExecutionPlan";
import { effectiveAgentToolNames, visibleAgentToolNames } from "@/lib/agent/toolPermissions";
import {
  AGENT_ERROR_CATEGORY,
  classifyAgentError,
  mapAgentError,
} from "@/lib/agent/errors";
import { log } from "@/lib/telemetry";
import { runNativeStreamingTurnWithFirstPacketRetry } from "@/lib/agent/careerDialogueTurn";
import type { NativeAgentTurnInput, NativeAgentTurnResult } from "@/lib/agent/managedTurnTypes";
import { AIBusinessError } from "@/lib/ai/connections";

function turnInput(writer: { write: (chunk: never) => void; merge: () => void }): NativeAgentTurnInput {
  return {
    userId: "u1",
    conversationId: "c1",
    connectionId: "conn1",
    provider: "DEEPSEEK",
    backendKind: "OPENAI_COMPATIBLE",
    modelName: "m1",
    systemPrompt: "system",
    messages: [{ id: "user-1", role: "user", parts: [{ type: "text", text: "hi" }] }] as never,
    writer: writer as never,
    signal: new AbortController().signal,
    request: { requestId: "req-1", messages: [{ id: "user-1", role: "user" }] } as never,
  } as NativeAgentTurnInput;
}

function result(): NativeAgentTurnResult {
  return { paused: false, answerChars: 1, steps: 1 } as NativeAgentTurnResult;
}

describe("resolveTurnExecutionPlan", () => {
  it("is pure, deterministic, frozen, and derives both path surfaces from one input", () => {
    const input = {
      executionPath: "APP_ORCHESTRATED",
      freshNativeFull: true,
      agentRole: "pilot",
      permissionMode: "rules" as const,
      unified: true,
      taskExtraTools: ["deep_match"],
      pastConversationsSearchEnabled: false,
      longTermMemoryEnabled: true,
    };
    const first = resolveTurnExecutionPlan(input);
    const second = resolveTurnExecutionPlan(input);
    expect(first).not.toBe(second);
    expect(first).toEqual(second);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.allowedToolNames)).toBe(true);
    expect(Object.isFrozen(first.toolApprovalMap)).toBe(true);
    // VOCA-S1 dual-layer surface: allowedToolNames is the currently visible
    // core+unlocked surface; unlockableToolNames is the pre-VOCA ceiling that
    // already-approved writes may still be validated against.
    expect(first.allowedToolNames).toEqual(visibleAgentToolNames({
      agentRole: "pilot",
      freshNativeFull: true,
      unified: true,
      taskExtraTools: ["deep_match"],
      pastConversationsSearchEnabled: false,
      longTermMemoryEnabled: true,
    }));
    expect(first.unlockableToolNames).toEqual(effectiveAgentToolNames({
      agentRole: "pilot",
      freshNativeFull: true,
      unified: true,
      taskExtraTools: ["deep_match"],
      pastConversationsSearchEnabled: false,
      longTermMemoryEnabled: true,
    }));
    expect(first.memoryFlags).toEqual({ pastConversationsSearchEnabled: false, longTermMemoryEnabled: true });
    expect(first.toolApprovalMap.questions_write).toBe("always");
    expect(first.toolApprovalMap.match_job).toBeUndefined();
  });

  it("intersects the same precomputed surface for the Codex native path", () => {
    const plan = resolveTurnExecutionPlan({
      executionPath: "NATIVE_CODEX_V1",
      agentRole: "reflect",
      permissionMode: "ask",
      unified: true,
    });
    expect(plan.executionPath).toBe("NATIVE_CODEX_V1");
    expect(plan.allowedToolNames).not.toContain("questions_write");
    expect(plan.allowedToolNames).toContain("query_workspace_sql");
    expect(plan.allowedToolNames.length).toBeLessThanOrEqual(48);
  });
});

describe("agent error taxonomy and first-packet retry", () => {
  it("classifies transient, auth/quota/config, and user-aborted failures", () => {
    expect(classifyAgentError(new Error("fetch failed"))).toBe(AGENT_ERROR_CATEGORY.TRANSIENT_UPSTREAM);
    expect(classifyAgentError(Object.assign(new Error("timeout"), { name: "TimeoutError" }))).toBe(AGENT_ERROR_CATEGORY.TRANSIENT_UPSTREAM);
    expect(classifyAgentError(new AIBusinessError("QUOTA_EXCEEDED", "quota"))).toBe(AGENT_ERROR_CATEGORY.AUTH_QUOTA_CONFIG);
    expect(classifyAgentError(Object.assign(new Error("aborted"), { name: "AbortError" }))).toBe(AGENT_ERROR_CATEGORY.USER_ABORTED);
  });

  it("retries exactly once when the transient failure precedes visible output and tools", async () => {
    const written: unknown[] = [];
    let calls = 0;
    const out = await runNativeStreamingTurnWithFirstPacketRetry(
      turnInput({ write: chunk => written.push(chunk), merge: () => undefined }),
      async (input) => {
        calls += 1;
        if (calls === 1) throw new Error("fetch failed");
        input.writer.write({ type: "start", messageId: "assistant-1" } as never);
        input.writer.write({ type: "text-delta", id: "assistant-1", delta: "x" } as never);
        return result();
      },
    );
    expect(out.answerChars).toBe(1);
    expect(calls).toBe(2);
    expect(written.filter((chunk) => (chunk as { type?: string }).type === "start")).toHaveLength(1);
    expect(written.some((chunk) => (chunk as { type?: string }).type === "text-delta")).toBe(true);
  });

  it.each([
    ["visible text", { type: "text-delta", id: "assistant-1", delta: "x" }],
    ["a tool call", { type: "tool-input-available", toolCallId: "tool-1", toolName: "list_jobs", input: {} }],
  ])("never hidden-retries after %s", async (_label, chunk) => {
    const written: unknown[] = [];
    let calls = 0;
    await expect(runNativeStreamingTurnWithFirstPacketRetry(
      turnInput({ write: value => written.push(value), merge: () => undefined }),
      async (input) => {
        calls += 1;
        input.writer.write(chunk as never);
        throw new Error("fetch failed");
      },
    )).rejects.toThrow("fetch failed");
    expect(calls).toBe(1);
    expect(written).toHaveLength(1);
  });

  it("never retries auth, quota, or configuration failures even before the first packet", async () => {
    let calls = 0;
    await expect(runNativeStreamingTurnWithFirstPacketRetry(
      turnInput({ write: () => undefined, merge: () => undefined }),
      async () => {
        calls += 1;
        throw new AIBusinessError("QUOTA_EXCEEDED", "quota exhausted");
      },
    )).rejects.toMatchObject({ code: "QUOTA_EXCEEDED" });
    expect(calls).toBe(1);
  });

  it("flushes buffered control chunks on control-only success and marks merge() committed", async () => {
    const written: unknown[] = [];
    await runNativeStreamingTurnWithFirstPacketRetry(
      turnInput({ write: (chunk) => written.push(chunk), merge: () => undefined }),
      async (input) => {
        input.writer.write({ type: "start", messageId: "assistant-1" } as never);
        input.writer.write({ type: "finish" } as never);
        return result();
      },
    );
    expect(written).toEqual([
      { type: "start", messageId: "assistant-1" },
      { type: "finish" },
    ]);

    const mergedWritten: unknown[] = [];
    let mergeCalls = 0;
    await expect(
      runNativeStreamingTurnWithFirstPacketRetry(
        turnInput({
          write: (chunk) => mergedWritten.push(chunk),
          merge: () => undefined,
        }),
        async (input) => {
          mergeCalls += 1;
          input.writer.write({ type: "start", messageId: "assistant-2" } as never);
          input.writer.merge(new ReadableStream() as never);
          throw new Error("fetch failed");
        },
      ),
    ).rejects.toThrow("fetch failed");
    expect(mergeCalls).toBe(1);
    expect(mergedWritten).toEqual([{ type: "start", messageId: "assistant-2" }]);
  });

  it("includes sanitized correlation IDs and errorCategory in mapAgentError logs", () => {
    const spy = vi.spyOn(log, "error").mockImplementation(() => undefined);
    try {
      mapAgentError(new Error("fetch failed"), {
        provider: "DEEPSEEK",
        model: "deepseek-chat",
        conversationId: "conv-123",
        requestId: "req-456",
        turnKey: "msg-789",
        executionPath: "APP_ORCHESTRATED",
      });
      expect(spy).toHaveBeenCalledWith(
        "[agent-chat] error",
        expect.objectContaining({
          conversationId: "conv-123",
          requestId: "req-456",
          turnKey: "msg-789",
          executionPath: "APP_ORCHESTRATED",
          errorCategory: AGENT_ERROR_CATEGORY.TRANSIENT_UPSTREAM,
        }),
      );
    } finally {
      spy.mockRestore();
    }
  });
});
