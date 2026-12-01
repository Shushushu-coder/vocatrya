// @vitest-environment node
import type { UIMessage } from "ai";
import {
  materializeAddJobSpanInput,
  resolveJobDescriptionSpanFromMessages,
} from "@/lib/agent/jobDescriptionSpan";
import { executeAIConnectionText } from "@/lib/ai/execution";
import { runAccountAgentTurn } from "@/lib/agent/accountTurn";
import { buildAgentTools } from "@/lib/agent/tools";
import { AgentAddJobSchema } from "@/models/agent.schema";
import { tool } from "ai";

vi.mock("@/lib/ai/execution", () => ({
  executeAIConnectionText: vi.fn(),
}));
vi.mock("@/lib/agent/tools", () => ({
  buildAgentTools: vi.fn(),
}));

const userMsg = (text: string, id = "u-1"): UIMessage =>
  ({
    id,
    role: "user",
    parts: [{ type: "text", text }],
  }) as UIMessage;

const SAMPLE_MULTI_JOB_MSG = [
  "影石360的https://www.insta360.com/cn/jobs： AI产品经理实习生 已投递 深圳校招实习",
  "职位描述 1.AI 能力产品化：跟进大模型、Prompt 工程、RAG、Agent 等能力的评测与调优；",
  "2.数据驱动迭代：跟踪产品上线效果与用户反馈，建立产品指标与复盘机制；",
  "职位要求 基本要求：1.本科及以上学历在读，硕士研究生优先；",
  "加分项：5.英语能力好，能研读海外产品与论文。",
  "万兴科技就是AI产品实习生，邮件发送给我的「感谢您投递我公司的AI产品实习生职位」",
].join("\n");

describe("jobDescriptionSpan extraction", () => {
  it("extracts verbatim JD slice from a multi-job user message without capturing the second job", () => {
    const res = resolveJobDescriptionSpanFromMessages(
      [userMsg(SAMPLE_MULTI_JOB_MSG)],
      "职位描述 1.AI 能力产品化",
      "能研读海外产品与论文。",
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.text.startsWith("职位描述 1.AI 能力产品化")).toBe(true);
    expect(res.text.endsWith("能研读海外产品与论文。")).toBe(true);
    expect(res.text).not.toContain("万兴科技");
  });

  it("tolerates collapsed whitespace in anchors and returns original verbatim text", () => {
    const res = resolveJobDescriptionSpanFromMessages(
      [userMsg("intro\n职位描述   1.AI 能力产品化\n  第二行内容\n加分项：5.英语能力好，  能研读海外产品与论文。\n结尾")],
      "职位描述 1.AI 能力产品化",
      "加分项：5.英语能力好， 能研读海外产品与论文。",
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.text).toContain("职位描述   1.AI 能力产品化");
    expect(res.text).toContain("能研读海外产品与论文。");
  });

  it("fails closed when anchors are ambiguous", () => {
    const res = resolveJobDescriptionSpanFromMessages(
      [userMsg("岗位A：负责AI产品落地，优先录取。岗位B：负责数据产品，优先录取。")],
      "负责AI产品",
      "优先录取。",
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toMatch(/multiple locations/i);
  });

  it("requires both start and end anchors when jobDescription is omitted", () => {
    const res = materializeAddJobSpanInput(
      { company: "影石360", jobTitle: "AI产品经理实习生", jobDescriptionStart: "职位描述" },
      [userMsg(SAMPLE_MULTI_JOB_MSG)],
    );
    expect(res.ok).toBe(false);
  });

  it("keeps pastedText or explicit jobDescription precedence and strips anchor fields", () => {
    const fromPaste = materializeAddJobSpanInput(
      {
        company: "影石360",
        jobTitle: "AI产品经理实习生",
        jobDescriptionStart: "does not exist",
        jobDescriptionEnd: "missing",
      },
      [userMsg(SAMPLE_MULTI_JOB_MSG)],
      "full pasted chip text",
    );
    expect(fromPaste).toEqual({
      ok: true,
      input: { company: "影石360", jobTitle: "AI产品经理实习生" },
      resolvedFromSpan: false,
    });

    const fromExplicit = materializeAddJobSpanInput(
      {
        company: "影石360",
        jobTitle: "AI产品经理实习生",
        jobDescription: "Explicit description over 10 chars",
        jobDescriptionStart: "职位描述",
        jobDescriptionEnd: "论文。",
      },
      [userMsg(SAMPLE_MULTI_JOB_MSG)],
    );
    expect(fromExplicit).toEqual({
      ok: true,
      input: {
        company: "影石360",
        jobTitle: "AI产品经理实习生",
        jobDescription: "Explicit description over 10 chars",
      },
      resolvedFromSpan: false,
    });
  });

  it("materializes span into jobDescription before approval card and passes disableReasoning on AGENT_DECISION", async () => {
    vi.clearAllMocks();
    (executeAIConnectionText as any).mockResolvedValueOnce({
      text: JSON.stringify({
        type: "tool_call",
        tool: "add_job",
        arguments: JSON.stringify({
          company: "影石360",
          jobTitle: "AI产品经理实习生",
          jobDescriptionStart: "职位描述 1.AI 能力产品化",
          jobDescriptionEnd: "能研读海外产品与论文。",
        }),
      }),
    });
    (buildAgentTools as any).mockReturnValue({
      add_job: tool({
        description: "add job",
        inputSchema: AgentAddJobSchema,
        needsApproval: (inp) => Boolean(inp.jobDescription),
        execute: async () => ({ created: true, resolutions: [] }),
      }),
    });

    const chunks: Array<{ type: string; [k: string]: unknown }> = [];
    const writer = {
      write: (part: { type: string }) => chunks.push(part as { type: string }),
      merge: () => {},
      onError: undefined,
    } as never;

    const result = await runAccountAgentTurn({
      userId: "user-1",
      connectionId: "conn-1",
      provider: "DEVIN",
      backendKind: "DEVIN_RUNTIME",
      modelName: "swe-2-max",
      systemPrompt: "You are Pilot.",
      messages: [userMsg(SAMPLE_MULTI_JOB_MSG)],
      writer,
      signal: new AbortController().signal,
    });

    expect(result.paused).toBe(true);
    expect(executeAIConnectionText).toHaveBeenCalledWith(
      expect.objectContaining({ disableReasoning: true }),
    );
    const inputChunk = chunks.find((c) => c.type === "tool-input-available");
    expect(inputChunk).toBeDefined();
    const emittedInput = inputChunk?.input as Record<string, unknown>;
    expect(typeof emittedInput.jobDescription).toBe("string");
    expect(String(emittedInput.jobDescription)).toContain("职位描述 1.AI 能力产品化");
    expect(String(emittedInput.jobDescription)).toContain("能研读海外产品与论文。");
    expect(String(emittedInput.jobDescription)).not.toContain("万兴科技");
    expect(emittedInput.jobDescriptionStart).toBeUndefined();
    expect(emittedInput.jobDescriptionEnd).toBeUndefined();
  });
});
