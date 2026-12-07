import type { UIMessage } from "ai";
import {
  buildCareerDialogueContext,
  estimateContextTokens,
} from "@/lib/agent/contextBudget";
import {
  isCacheCold,
  MICRO_COMPACT_KEEP_RECENT_TOOLS,
  MICRO_COMPACT_TTL_MINUTES,
  microCompactToolOutputLine,
  microCompactToolOutputValue,
  summarizeToolOutputHeadline,
} from "@/lib/agent/toolMicroCompact";

function user(id: string, text: string): UIMessage {
  return { id, role: "user", parts: [{ type: "text", text }] } as UIMessage;
}

function assistantWithTool(
  id: string,
  toolName: string,
  toolCallId: string,
  output: unknown,
  reply = "收到，已处理。",
): UIMessage {
  return {
    id,
    role: "assistant",
    parts: [
      {
        type: `tool-${toolName}`,
        toolCallId,
        state: "output-available",
        input: {},
        output,
      } as never,
      { type: "text", text: reply },
    ],
  } as UIMessage;
}

function makeLargeToolMessages(count: number): UIMessage[] {
  const messages: UIMessage[] = [];
  for (let i = 0; i < count; i++) {
    const body = `BODY_${i}_` + "内容".repeat(250);
    messages.push(user(`u${i}`, `读取第 ${i} 个简历`));
    messages.push(
      assistantWithTool(`a${i}`, "get_resume", `tc-${i}`, {
        status: "ok",
        resumeId: `resume-uuid-${i}`,
        title: `Resume V${i}`,
        resumeText: body,
        chars: body.length,
      }),
    );
  }
  messages.push(user("cur", "对比一下"));
  return messages;
}

describe("TTL-aware cold-start L1 tool micro-compaction (§4.3 / D7)", () => {
  it("exports D7 default constants (60 min TTL, keepRecent = 5)", () => {
    expect(MICRO_COMPACT_TTL_MINUTES).toBe(60);
    expect(MICRO_COMPACT_KEEP_RECENT_TOOLS).toBe(5);
    const now = 10_000_000;
    expect(isCacheCold(now - 59 * 60_000, now)).toBe(false);
    expect(isCacheCold(now - 60 * 60_000, now)).toBe(true);
    expect(isCacheCold(null, now)).toBe(false);
  });

  it("skips micro-compaction during the warm cache window (< 60 min)", () => {
    const messages = makeLargeToolMessages(7);
    const now = 10_000_000;
    const warm = buildCareerDialogueContext({
      profile: "NATIVE_STREAM",
      messages,
      lastAssistantTimestampMs: now - 10 * 60_000,
      nowMs: now,
      budgets: {
        dynamicTokens: 100_000,
        assembledInputTokens: 100_000,
        historicalToolTokens: 100_000,
        historyTokens: 100_000,
      },
    });
    expect(warm.ok).toBe(true);
    if (!warm.ok) return;

    expect(warm.size.microCompactedToolCount).toBe(0);
    expect(warm.transcript).toContain("BODY_0_");
    expect(warm.transcript).toContain("BODY_6_");
  });

  it("folds outputs older than keepRecent = 5 on cold-start (>= 60 min) while preserving entity IDs", () => {
    const messages = makeLargeToolMessages(7);
    const originalSnapshot = JSON.stringify(messages);
    const now = 10_000_000;

    const cold = buildCareerDialogueContext({
      profile: "NATIVE_STREAM",
      messages,
      lastAssistantTimestampMs: now - 60 * 60_000,
      nowMs: now,
      budgets: {
        dynamicTokens: 100_000,
        assembledInputTokens: 100_000,
        historicalToolTokens: 100_000,
        historyTokens: 100_000,
      },
    });
    expect(cold.ok).toBe(true);
    if (!cold.ok) return;

    // 7 tool results - 5 recent kept = 2 folded
    expect(cold.size.microCompactedToolCount).toBe(2);
    expect(cold.transcript).not.toContain("BODY_0_");
    expect(cold.transcript).not.toContain("BODY_1_");
    expect(cold.transcript).toContain("resume-uuid-0");
    expect(cold.transcript).toContain("resume-uuid-1");
    expect(cold.transcript).toContain("[compacted earlier output]");

    // Most recent 5 tool results (indices 2..6) remain verbatim.
    for (let i = 2; i < 7; i++) {
      expect(cold.transcript).toContain(`BODY_${i}_`);
    }

    // Source messages untouched; retainedMessages holds _cleared + preserved keys.
    expect(JSON.stringify(messages)).toBe(originalSnapshot);
    const retainedA0 = cold.retainedMessages.find((m) => m.id === "a0");
    const retainedPart = retainedA0?.parts[0] as { output?: Record<string, unknown> };
    expect(retainedPart.output?._cleared).toBe(true);
    expect(retainedPart.output?._compacted).toBe(true);
    expect(retainedPart.output?.resumeId).toBe("resume-uuid-0");
  });

  it("does not drop valid summary first when context overflows; drops tools and turns first", () => {
    const messages: UIMessage[] = [
      user("u0", "第一轮目标：冲刺上海后端岗位 " + "x".repeat(200)),
      assistantWithTool("a0", "get_resume", "tc-0", {
        status: "ok",
        resumeId: "r-0",
        title: "Main Resume",
        resumeText: "TOOL_BODY_0_" + "t".repeat(1200),
      }),
      user("u1", "第二轮问题：" + "y".repeat(200)),
      assistantWithTool("a1", "get_job", "tc-1", {
        status: "ok",
        job: { id: "j-1", title: "Backend", company: "Beta", jobDescription: "TOOL_BODY_1_" + "j".repeat(1200) },
      }),
      user("cur", "给我下一步建议"),
    ];

    const summaryText = "1. 当前目标：上海后端岗位\n2. 约束：不考虑外包";
    const tightDynamicBudget = estimateContextTokens(summaryText) + 120;

    const result = buildCareerDialogueContext({
      profile: "NATIVE_STREAM",
      messages,
      summary: summaryText,
      budgets: {
        dynamicTokens: tightDynamicBudget,
        assembledInputTokens: tightDynamicBudget + 200,
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.summary).toBe(summaryText);
    expect(result.transcript).toContain("Earlier conversation summary:");
    expect(result.transcript).toContain(summaryText);
    expect(result.size.summaryDroppedForOverflow).toBe(false);
    expect(result.size.droppedTurnCount).toBeGreaterThan(0);
  });

  it("preserves primary keys in microCompactToolOutputValue and headlines", () => {
    const compacted = microCompactToolOutputValue("get_job", {
      status: "ok",
      job: {
        id: "job-uuid-42",
        title: "Staff Backend",
        company: "Acme",
        status: "applied",
        jobDescription: "x".repeat(1000),
      },
    });
    expect(compacted).toMatchObject({
      id: "job-uuid-42",
      title: "Staff Backend",
      company: "Acme",
      status: "ok",
      _cleared: true,
      _compacted: true,
      tool: "get_job",
    });

    const line = microCompactToolOutputLine("get_resume", {
      resumeId: "res-uuid-7",
      title: "Main",
      resumeText: "x".repeat(1000),
    });
    expect(line).toContain("resumeId=res-uuid-7");
    expect(line).toContain('Resume "Main"');

    expect(summarizeToolOutputHeadline("today_plan_read", {
      buckets: { today: [1, 2], tomorrow: [3], overdue: [4] },
    })).toBe("Checklist (today: 2, tomorrow: 1, overdue: 1)");
  });
});
