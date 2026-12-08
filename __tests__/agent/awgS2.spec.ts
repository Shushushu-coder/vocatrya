// @vitest-environment node
import type { UIMessage } from "ai";
import { beforeWriteVerify } from "@/lib/agent/beforeWriteVerify";
import { buildAgentTools } from "@/lib/agent/tools";
import {
  executeNativeBusinessToolCall,
  mintNativeBusinessTicket,
  resetNativeBusinessTickets,
} from "@/lib/agent/nativeBusinessMcp.server";

const emptyDb = {} as never;

function userMessage(text: string): UIMessage {
  return {
    id: `u-${text.length}`,
    role: "user",
    parts: [{ type: "text", text }],
  } as UIMessage;
}

const verifyAddJob = (input: Record<string, unknown>, messages: UIMessage[] = []) =>
  beforeWriteVerify({
    toolName: "add_job",
    input,
    userId: "user-1",
    messages,
    db: emptyDb,
  });

describe("AWG-S2 beforeWriteVerify scoped corpus", () => {
  it("rejects a strong fact with no accompanying evidence before any write", async () => {
    const result = await verifyAddJob(
      { company: "Acme", jobTitle: "Engineer", deadlineOn: "2026-01-10" },
      [userMessage("请看这个岗位。")],
    );
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) {
      expect(result.validationError).toContain("deadlineOn");
      expect(result.validationError).toContain("fieldEvidence.deadlineOn");
    }
  });

  it("rejects fabricated evidence that is not a verbatim scoped substring", async () => {
    const result = await verifyAddJob(
      {
        company: "Acme",
        jobTitle: "Engineer",
        deadlineOn: "2026-01-10",
        fieldEvidence: { deadlineOn: "申请截止：2026-01-11" },
      },
      [userMessage("申请截止：2026-01-10")],
    );
    expect(result.ok).toBe(false);
  });

  it("accepts exact whitespace/fullwidth-normalized literal evidence and strips fieldEvidence", async () => {
    const result = await verifyAddJob(
      {
        company: "Acme",
        jobTitle: "Engineer",
        deadlineOn: "2026-01-10",
        salaryRange: "25k-30k",
        location: "上海",
        fieldEvidence: {
          deadlineOn: "申请截止：２０２６－０１－１０",
          salaryRange: "薪资 25k-30k，14薪",
          location: "工作地点：上海",
        },
      },
      [userMessage("申请截止：２０２６－０１－１０\n薪资   25k-30k，14薪\n工作地点：上海")],
    );
    expect(result).toMatchObject({ ok: true, derivedEvidence: {}, groundedFields: ["deadlineOn", "salaryRange", "location"] });
    if (result.ok) expect(result.input).not.toHaveProperty("fieldEvidence");
  });

  it("marks relative-time evidence as derived instead of rejecting it", async () => {
    const result = await verifyAddJob(
      {
        company: "Acme",
        jobTitle: "Engineer",
        deadlineOn: "2026-01-16",
        fieldEvidence: { deadlineOn: "下周五前截止" },
      },
      [userMessage("这个岗位下周五前截止")],
    );
    expect(result).toMatchObject({ ok: true, derivedEvidence: { deadlineOn: "下周五前截止" } });
  });

  it("does not let another job's historical readback leak into the target entity corpus", async () => {
    const otherJobReadback = {
      id: "a1",
      role: "assistant",
      parts: [{
        type: "tool-get_job",
        toolCallId: "read-b",
        state: "output-available",
        input: { jobId: "job-b" },
        output: {
          status: "ok",
          job: { id: "job-b", jobDescription: "岗位B截止：2026-02-01" },
        },
      }],
    } as unknown as UIMessage;
    const result = await beforeWriteVerify({
      toolName: "update_job",
      input: {
        jobId: "job-a",
        deadlineOn: "2026-02-01",
        fieldEvidence: { deadlineOn: "岗位B截止：2026-02-01" },
      },
      userId: "user-1",
      messages: [otherJobReadback],
      db: emptyDb,
    });
    expect(result.ok).toBe(false);
  });

  it("uses the latest readback for the same target job but ignores other entities", async () => {
    const readback = {
      id: "a1",
      role: "assistant",
      parts: [{
        type: "tool-get_job",
        toolCallId: "read-a",
        state: "output-available",
        input: { jobId: "job-a" },
        output: {
          status: "ok",
          job: { id: "job-a", jobDescription: "岗位A截止：2026-02-01" },
        },
      }],
    } as unknown as UIMessage;
    const result = await beforeWriteVerify({
      toolName: "update_job",
      input: {
        jobId: "job-a",
        deadlineOn: "2026-02-01",
        fieldEvidence: { deadlineOn: "岗位A截止：2026-02-01" },
      },
      userId: "user-1",
      messages: [readback],
      db: emptyDb,
    });
    expect(result).toMatchObject({ ok: true, derivedEvidence: {} });
  });

  it("accepts the frozen dueAt alias for the task_write dueOn carrier", async () => {
    const result = await beforeWriteVerify({
      toolName: "task_write",
      input: {
        action: "create",
        title: "Follow up",
        dueOn: "2026-01-10",
        fieldEvidence: { dueAt: "1月10日前跟进" },
      },
      userId: "user-1",
      messages: [userMessage("1月10日前跟进")],
      db: emptyDb,
    });
    expect(result).toMatchObject({ ok: true, groundedFields: ["dueOn"] });
  });
});

describe("AWG-S2 API rules-mode downgrade gate", () => {
  const toolCtx = (text: string, permissionMode: "rules" | "full" = "rules") => ({
    userId: "user-1",
    permissionMode,
    canonicalJobs: true,
    messages: [userMessage(text)],
    model: {} as never,
    provider: "test",
    modelName: "test",
    writer: { write: () => undefined, merge: () => undefined, onError: undefined } as never,
  });
  const approvalInput = (deadlineOn: string, quote?: string) => ({
    company: "Acme",
    jobTitle: "Engineer",
    deadlineOn,
    ...(quote ? { fieldEvidence: { deadlineOn: quote } } : {}),
  });
  const callApproval = (tool: unknown, input: unknown, toolCallId = "awg-call") =>
    (tool as { needsApproval: (input: unknown, options: unknown) => Promise<boolean> })
      .needsApproval(input, { toolCallId, messages: [] });

  it("keeps literal grounded add_job writes optimistic in rules mode", async () => {
    const tools = buildAgentTools(toolCtx("申请截止：2026-01-10"));
    await expect(callApproval(tools.add_job, approvalInput("2026-01-10", "申请截止：2026-01-10"))).resolves.toBe(false);
  });

  it("downgrades relative-time grounded add_job writes to blocking approval", async () => {
    const tools = buildAgentTools(toolCtx("这个岗位下周五前截止"));
    await expect(callApproval(tools.add_job, approvalInput("2026-01-16", "下周五前截止"))).resolves.toBe(true);
  });

  it("does not invent a new approval gate in full mode", async () => {
    const tools = buildAgentTools(toolCtx("这个岗位下周五前截止", "full"));
    await expect(callApproval(tools.add_job, approvalInput("2026-01-16", "下周五前截止"))).resolves.toBe(false);
  });

  it("returns a model-readable validation receipt without an approval card when evidence is missing", async () => {
    const tools = buildAgentTools(toolCtx("请看这个岗位"));
    const input = approvalInput("2026-01-10");
    await expect(callApproval(tools.add_job, input)).resolves.toBe(false);
    const output = await (tools.add_job as unknown as {
      execute: (input: unknown, options: unknown) => Promise<Record<string, unknown>>;
    }).execute(input, { toolCallId: "awg-call", messages: [] });
    expect(output).toMatchObject({ created: false });
    expect(String(output.validationError)).toContain("fieldEvidence.deadlineOn");
  });
});

describe("AWG-S2 Codex native MCP bridge", () => {
  beforeEach(() => resetNativeBusinessTickets());

  it("rejects missing evidence before creating a proposal or write", async () => {
    const userId = "user-mcp";
    const conversationId = "conv-awg";
    const requestId = "req-awg";
    const messages = JSON.stringify([userMessage("请看这个岗位")]);
    const scopedDb = {
      chatConversation: {
        findFirst: async ({ where, select }: { where: Record<string, unknown>; select?: Record<string, unknown> }) =>
          where.userId === userId && where.id === conversationId
            ? { id: conversationId, ...(select?.messages ? { messages } : {}) }
            : null,
      },
    };
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId,
      requestId,
      allowedTools: ["add_job"],
      permissionMode: "rules",
      canonicalJobs: true,
    });
    const result = await executeNativeBusinessToolCall({
      record: ticket,
      name: "add_job",
      args: { company: "Acme", jobTitle: "Engineer", deadlineOn: "2026-01-10" },
      db: scopedDb as never,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("fieldEvidence.deadlineOn");
  });
});
