// @vitest-environment node
import { randomUUID } from "node:crypto";
import { AIBusinessError } from "@/lib/ai/connections";
import {
  agentTurnCorrelationFields,
  AGENT_ERROR_CATEGORY,
  formatAgentStreamError,
} from "@/lib/agent/errors";
import {
  executeNativeBusinessToolCall,
  mintNativeBusinessTicket,
  resetNativeBusinessTickets,
} from "@/lib/agent/nativeBusinessMcp.server";
import {
  createNativeOperationProposal,
  decideOperationProposal,
  resolveProposalApprovalRole,
} from "@/lib/agent/operationProposal";
import { localProposalInputHash } from "@/lib/agent/localProposalWrite";
import { harnessRunnerTick } from "@/lib/harness/runner";
import { log } from "@/lib/telemetry";
import db from "@/lib/db";
import { seedAccount } from "../helpers/backupTestDb";

const ctx = await vi.hoisted(async () => {
  const h = await import("../helpers/backupTestDb");
  const d = h.makeTestDbUrl();
  h.pushSchema(d.url);
  return d;
});

vi.mock("@/lib/db", async () => {
  const { PrismaClient } = await import("@prisma/client");
  return { default: new PrismaClient({ datasources: { db: { url: ctx.url } } }) };
});

let userId: string;
beforeAll(async () => {
  userId = await seedAccount(db, `defect-fix-${randomUUID()}@vocatrya.test`);
}, 120_000);

afterAll(async () => {
  await db.$disconnect();
});

beforeEach(() => {
  resetNativeBusinessTickets();
});

describe("D-ABT-001: unified conversation native MCP proposal approval", () => {
  it("resolves proposal approval role strictly for legacy vs unified conversations", () => {
    // Legacy role-bound rows never widen from NULL to Pilot.
    expect(
      resolveProposalApprovalRole(
        { chatMode: "LEGACY_ROLE_BOUND", agentRole: null, activeRole: "pilot" },
        JSON.stringify({ agentRole: "pilot" }),
      ),
    ).toBeNull();
    expect(
      resolveProposalApprovalRole(
        { chatMode: "LEGACY_ROLE_BOUND", agentRole: "insight", activeRole: "pilot" },
        JSON.stringify({ agentRole: "pilot" }),
      ),
    ).toBe("insight");

    // Unified rows use stamped material.agentRole first, then activeRole fallback.
    expect(
      resolveProposalApprovalRole(
        { chatMode: "UNIFIED", agentRole: null, activeRole: "insight" },
        JSON.stringify({ agentRole: "pilot" }),
      ),
    ).toBe("pilot");
    expect(
      resolveProposalApprovalRole(
        { chatMode: "UNIFIED", agentRole: null, activeRole: "pilot" },
        JSON.stringify({}),
      ),
    ).toBe("pilot");
    expect(
      resolveProposalApprovalRole(
        { chatMode: "UNIFIED", agentRole: null, activeRole: "pilot" },
        JSON.stringify({ agentRole: "reflect" }),
      ),
    ).toBe("reflect");
  });

  it("approves and executes native MCP questions_write on a UNIFIED conversation with agentRole=NULL", async () => {
    const requestId = `req-${randomUUID()}`;
    const convo = await db.chatConversation.create({
      data: {
        userId,
        chatMode: "UNIFIED",
        agentRole: null,
        activeRole: "pilot",
        activeRequestId: requestId,
        activeRequestExpiresAt: new Date(Date.now() + 60_000),
        messages: "[]",
      },
    });
    const record = mintNativeBusinessTicket({
      userId,
      conversationId: convo.id,
      requestId,
      turnKey: `turn-${randomUUID()}`,
      agentRole: "pilot",
      unified: true,
      permissionMode: "ask",
      allowedTools: ["questions_write"],
      unlockedToolGroups: ["questions"],
      freshNativeFull: true,
      canonicalJobs: true,
    });

    const callResult = await executeNativeBusinessToolCall({
      record,
      name: "questions_write",
      args: {
        action: "create",
        items: [
          {
            question: "D-ABT-001 回归验收题",
            answer: "统一会话批准后必须成功写入题库。",
          },
        ],
      },
      db,
    });
    expect(callResult.ok).toBe(true);
    if (!callResult.ok) throw new Error(callResult.error);
    const payload = JSON.parse(callResult.content[0]?.text ?? "{}");
    expect(payload.status).toBe("approval_required");
    expect(payload.proposalId).toBeTruthy();

    // Even if activeRole later changes to insight, stamped material.agentRole='pilot' keeps approval authorized.
    await db.chatConversation.update({
      where: { id: convo.id },
      data: { activeRole: "insight" },
    });

    const decided = await decideOperationProposal(db, {
      userId,
      proposalId: payload.proposalId,
      decision: "approve",
    });
    expect(decided.state).toBe("approved");
    if (decided.state !== "approved") throw new Error(`unexpected state: ${decided.state}`);
    expect(decided.taskId).toBeTruthy();

    await harnessRunnerTick(db);
    const savedQuestion = await db.question.findFirst({
      where: { createdBy: userId, question: "D-ABT-001 回归验收题" },
    });
    expect(savedQuestion).not.toBeNull();
    expect(savedQuestion?.answer).toContain("统一会话批准后必须成功写入题库。");
  });

  it("still authorizes pre-existing UNIFIED proposals without material.agentRole via activeRole, while keeping LEGACY NULL forbidden", async () => {
    const unified = await db.chatConversation.create({
      data: {
        userId,
        chatMode: "UNIFIED",
        agentRole: null,
        activeRole: "pilot",
        messages: "[]",
      },
    });
    const validatedInput = {
      action: "create",
      items: [{ question: "存量统一会话无role印记题", answer: "通过 activeRole 兼容批准。" }],
    };
    const unifiedProposal = await createNativeOperationProposal(db, {
      userId,
      conversationId: unified.id,
      turnKey: `turn-${randomUUID()}`,
      toolName: "questions_write",
      validatedInput,
      inputHash: localProposalInputHash(validatedInput),
      material: {},
    });
    const approved = await decideOperationProposal(db, {
      userId,
      proposalId: unifiedProposal.id,
      decision: "approve",
    });
    expect(approved.state).toBe("approved");

    const legacyNull = await db.chatConversation.create({
      data: {
        userId,
        chatMode: "LEGACY_ROLE_BOUND",
        agentRole: null,
        activeRole: "pilot",
        messages: "[]",
      },
    });
    const legacyProposal = await createNativeOperationProposal(db, {
      userId,
      conversationId: legacyNull.id,
      turnKey: `turn-${randomUUID()}`,
      toolName: "questions_write",
      validatedInput,
      inputHash: localProposalInputHash(validatedInput),
      material: {},
    });
    await expect(
      decideOperationProposal(db, {
        userId,
        proposalId: legacyProposal.id,
        decision: "approve",
      }),
    ).rejects.toMatchObject({ code: "PROPOSAL_TOOL_FORBIDDEN" });
  });
});

describe("D-D10-001: USER_ABORTED error classification consistency", () => {
  it("keeps errorCategory=USER_ABORTED when aborted=true even for wrapped downstream errors", () => {
    const wrapped = new Error(
      "agent-code:AI_EXECUTION_FAILED\nSomething went wrong on that turn. Try asking again.",
    );
    const fields = agentTurnCorrelationFields({
      conversationId: "conv-abort-1",
      requestId: "req-abort-1",
      turnKey: "turn-abort-1",
      executionPath: "NATIVE_CODEX_V1",
      error: wrapped,
      aborted: true,
    });
    expect(fields).toEqual({
      conversationId: "conv-abort-1",
      requestId: "req-abort-1",
      turnKey: "turn-abort-1",
      executionPath: "NATIVE_CODEX_V1",
      errorCategory: AGENT_ERROR_CATEGORY.USER_ABORTED,
    });
  });

  it("logs USER_ABORTED once and skips duplicate downstream logging for already-mapped stream errors", () => {
    const spy = vi.spyOn(log, "error").mockImplementation(() => undefined);
    try {
      const alreadyMapped = new Set<string>();
      const handleOnError = (error: unknown, aborted: boolean) => {
        const message = error instanceof Error ? error.message : "";
        if (alreadyMapped.has(message)) return message;
        const mapped = formatAgentStreamError(error, {
          conversationId: "conv-abort-2",
          requestId: "req-abort-2",
          turnKey: "turn-abort-2",
          executionPath: "NATIVE_CODEX_V1",
          aborted,
        });
        alreadyMapped.add(mapped);
        return mapped;
      };

      const abortErr = new AIBusinessError("AI_EXECUTION_FAILED", "Execution aborted");
      const first = handleOnError(abortErr, true);
      // Simulates AI SDK runUpdateMessageJob re-throwing the mapped stream string.
      const second = handleOnError(new Error(first), true);

      expect(second).toBe(first);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]?.[1]).toMatchObject({
        conversationId: "conv-abort-2",
        requestId: "req-abort-2",
        turnKey: "turn-abort-2",
        executionPath: "NATIVE_CODEX_V1",
        errorCategory: AGENT_ERROR_CATEGORY.USER_ABORTED,
      });
    } finally {
      spy.mockRestore();
    }
  });
});
