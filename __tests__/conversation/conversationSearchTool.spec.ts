// @vitest-environment node
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { AGENT_ROLE_TOOL_ALLOWLIST } from "@/lib/agent/agentRoles";
import {
  effectiveAgentToolNames,
  agentToolApproval,
} from "@/lib/agent/toolPermissions";
import { AGENT_TOOL_DESCRIPTIONS } from "@/lib/agent/prompt";
import {
  DEFAULT_AGENT_PREFERENCES,
  readAgentPreferences,
  validateAgentPreferences,
} from "@/lib/agent/preferences";
import { AgentSearchPastConversationsSchema } from "@/models/agent.schema";
import {
  annotationsForNativeBusinessTool,
  executeNativeBusinessToolCall,
  findNativeBusinessTool,
  mintNativeBusinessTicket,
  nativeBusinessAllowedTools,
  resetNativeBusinessTickets,
} from "@/lib/agent/nativeBusinessMcp.server";
import { applyConversationSearchSchema } from "../helpers/ftsTestDb";
import {
  makeTestDbUrl,
  pushSchema,
  seedAccount,
} from "../helpers/backupTestDb";

const ctx = await vi.hoisted(async () => {
  const helpers = await import("../helpers/backupTestDb");
  const { url, dir } = helpers.makeTestDbUrl();
  helpers.pushSchema(url);
  return { url, dir };
});

vi.mock("@/lib/db", async () => {
  const { PrismaClient } = await import("@prisma/client");
  return {
    default: new PrismaClient({ datasources: { db: { url: ctx.url } } }),
  };
});

const prisma = new PrismaClient({ datasources: { db: { url: ctx.url } } });

afterAll(async () => {
  await prisma.$disconnect();
  try {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  } catch {
    // Windows EPERM on temp cleanup is a known flake.
  }
});

describe("search_past_conversations — tool surface contract (3C)", () => {
  it("is read-only with no approval on every Agent role and off the terminal list", () => {
    for (const role of ["pilot", "insight", "reflect"]) {
      expect(AGENT_ROLE_TOOL_ALLOWLIST[role as keyof typeof AGENT_ROLE_TOOL_ALLOWLIST]).toContain(
        "search_past_conversations",
      );
      expect(
        effectiveAgentToolNames({ agentRole: role }),
      ).toContain("search_past_conversations");
    }
    expect(agentToolApproval("search_past_conversations", true, "ask")).toBe("none");
    expect(agentToolApproval("search_past_conversations", false, "rules")).toBe("none");
    expect(typeof AGENT_TOOL_DESCRIPTIONS.search_past_conversations).toBe("string");
    expect(AGENT_TOOL_DESCRIPTIONS.search_past_conversations.length).toBeGreaterThan(20);
  });

  it("the independent settings switch gates the tool on every surface", () => {
    for (const role of ["pilot", "insight", "reflect", null]) {
      expect(
        effectiveAgentToolNames({ agentRole: role, pastConversationsSearchEnabled: false }),
      ).not.toContain("search_past_conversations");
      expect(
        effectiveAgentToolNames({ agentRole: role, pastConversationsSearchEnabled: true }),
      ).toContain("search_past_conversations");
    }
    expect(
      nativeBusinessAllowedTools({ agentRole: "pilot" }),
    ).toContain("search_past_conversations");
    expect(
      nativeBusinessAllowedTools({ agentRole: "pilot", pastConversationsSearchEnabled: false }),
    ).not.toContain("search_past_conversations");
  });

  it("preference defaults on, reads back both ways, and older documents stay valid", () => {
    expect(readAgentPreferences(null).pastConversationsSearchEnabled).toBe(true);
    expect(
      readAgentPreferences({
        settings: { general: { agent: { pastConversationsSearchEnabled: false } } },
      }).pastConversationsSearchEnabled,
    ).toBe(false);
    expect(
      readAgentPreferences({
        settings: { general: { agent: { pastConversationsSearchEnabled: true } } },
      }).pastConversationsSearchEnabled,
    ).toBe(true);
    expect(validateAgentPreferences(DEFAULT_AGENT_PREFERENCES)).toBe(true);
    // Documents predating M3 omit the key entirely — still valid.
    expect(
      validateAgentPreferences({
        personalInstructions: "",
        defaultPermission: "rules",
        autoArchiveDays: 0,
        compressHistory: false,
        longTermMemoryEnabled: true,
      }),
    ).toBe(true);
    expect(
      validateAgentPreferences({
        ...DEFAULT_AGENT_PREFERENCES,
        pastConversationsSearchEnabled: "yes",
      }),
    ).toBe(false);
  });

  it("input schema enforces required query, scope enum and the limit bound", () => {
    expect(AgentSearchPastConversationsSchema.safeParse({}).success).toBe(false);
    expect(
      AgentSearchPastConversationsSchema.safeParse({ query: "复盘", limit: 9 }).success,
    ).toBe(false);
    expect(
      AgentSearchPastConversationsSchema.safeParse({ query: "复盘", scope: "everything" }).success,
    ).toBe(false);
    expect(
      AgentSearchPastConversationsSchema.safeParse({
        query: "复盘",
        scope: "interview_debriefs",
        jobId: "job-1",
        limit: 8,
      }).success,
    ).toBe(true);
  });

  it("MCP bridge exposes the tool as readOnlyHint and executes through the ticket", async () => {
    expect(annotationsForNativeBusinessTool("search_past_conversations")).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });

    const userId = await seedAccount(prisma, `m3-mcp-${randomUUID()}@example.com`);
    await applyConversationSearchSchema(prisma);
    const requestId = `req-${randomUUID()}`;
    const conversation = await prisma.chatConversation.create({
      data: {
        userId,
        messages: JSON.stringify([
          { id: "m1", role: "user", parts: [{ type: "text", text: "讨论过 MongoDB 分片键的选择" }] },
        ]),
        activeRequestId: requestId,
        activeRequestExpiresAt: new Date(Date.now() + 60_000),
      },
    });
    const otherConversation = await prisma.chatConversation.create({
      data: { userId, messages: "[]" },
    });
    await prisma.conversationSearchMirror.createMany({
      data: [
        {
          docId: `conv:${conversation.id}`,
          userId,
          kind: "conversation",
          title: "本会话",
          jobIds: "[]",
          content: "讨论过 MongoDB 分片键的选择",
        },
        {
          docId: `conv:${otherConversation.id}`,
          userId,
          kind: "conversation",
          title: "旧会话",
          jobIds: "[]",
          content: "讨论过 MongoDB 分片键的选择",
        },
      ],
    });

    resetNativeBusinessTickets();
    const record = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      allowedTools: ["search_past_conversations"],
      agentRole: "pilot",
    });
    expect(record.allowedTools).toContain("search_past_conversations");

    const listed = findNativeBusinessTool(record, "search_past_conversations");
    expect(listed).not.toBeNull();
    expect(listed!.annotations.readOnlyHint).toBe(true);
    expect(listed!.inputSchema).toBeDefined();

    const result = await executeNativeBusinessToolCall({
      record,
      name: "search_past_conversations",
      args: { query: "分片键" },
      db: prisma,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const payload = JSON.parse(
        (result.content as Array<{ type: string; text: string }>)[0].text,
      ) as { status: string; results?: Array<{ sourceId: string }> };
      // The bound conversation is excluded from its own hits; only the other
      // conversation's doc may come back.
      expect(payload.status).toBe("ok");
      expect(payload.results?.map((r) => r.sourceId)).toEqual([otherConversation.id]);
    }

    // A ticket that never carried the tool cannot execute it.
    const stripped = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      allowedTools: ["search_past_conversations", "list_jobs"],
    });
    const denied = await executeNativeBusinessToolCall({
      record: { ...stripped, allowedTools: ["list_jobs"] },
      name: "search_past_conversations",
      args: { query: "分片键" },
      db: prisma,
    });
    expect(denied.ok).toBe(false);
  });
});
