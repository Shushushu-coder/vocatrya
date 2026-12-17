import { buildAgentTools } from "@/lib/agent/tools";
import {
  contextWithUnlockedToolGroups,
  parseConversationContext,
  serializeConversationContext,
} from "@/lib/agent/conversationContext";
import { nativeBusinessAllowedTools } from "@/lib/agent/nativeBusinessMcp.server";
import { resolveTurnExecutionPlan } from "@/lib/agent/turnExecutionPlan";
import {
  agentToolApproval,
  visibleAgentToolNames,
} from "@/lib/agent/toolPermissions";
import {
  CORE_RESIDENT_TOOL_NAMES,
  TOOL_GROUP_DEFINITIONS,
  TOOL_GROUP_IDS,
  toolGroupForToolName,
  toolGroupUnlockState,
} from "@/lib/agent/toolGroups";
import {
  FEISHU_ALL_TOOL_NAMES,
} from "@/lib/extensions/feishu/constants";
import {
  NOTION_ALL_TOOL_NAMES,
} from "@/lib/extensions/notion/constants";

const fullSurfaceInput = {
  agentRole: "pilot",
  freshNativeFull: true,
  notionTools: [...NOTION_ALL_TOOL_NAMES],
  feishuTools: [...FEISHU_ALL_TOOL_NAMES],
  unified: true,
  pastConversationsSearchEnabled: true,
  longTermMemoryEnabled: true,
} as const;

describe("VOCA-S1 tool groups", () => {
  it("locks the frozen core and deferred-group partition", () => {
    expect(CORE_RESIDENT_TOOL_NAMES.length).toBe(18);
    expect(CORE_RESIDENT_TOOL_NAMES.length).toBeLessThanOrEqual(18);
    expect([...CORE_RESIDENT_TOOL_NAMES]).toEqual(
      [...CORE_RESIDENT_TOOL_NAMES].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    );
    expect(CORE_RESIDENT_TOOL_NAMES).toContain("load_tool_group");
    expect(CORE_RESIDENT_TOOL_NAMES).toContain("load_skill");
    expect(TOOL_GROUP_IDS).toEqual([
      "questions",
      "workspace_admin",
      "resume_profile",
      "notion",
      "feishu",
      "decks",
    ]);
    expect(TOOL_GROUP_DEFINITIONS.decks.toolNames).toEqual([
      "deck_write",
      "get_deck",
      "list_decks",
    ]);
    const grouped = Object.values(TOOL_GROUP_DEFINITIONS).flatMap((group) => group.toolNames);
    expect(new Set(grouped).size).toBe(grouped.length);
    for (const name of grouped) {
      expect(CORE_RESIDENT_TOOL_NAMES).not.toContain(name);
      expect(toolGroupForToolName(name)).not.toBeNull();
    }
  });

  it("keeps a new-session visible surface under twenty tools, deterministic and deferred-free", () => {
    const visible = visibleAgentToolNames({ ...fullSurfaceInput, unlockedToolGroups: [] });
    expect(visible.length).toBeLessThanOrEqual(20);
    expect(visible).toEqual([...visible].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    expect(visible).toContain("load_tool_group");
    expect(visible).toContain("load_skill");
    for (const deferred of [
      "list_questions",
      "list_tasks",
      "get_application_profile",
      "notion_read",
      "feishu_read_doc",
      "list_decks",
      "get_deck",
      "deck_write",
    ]) {
      expect(visible).not.toContain(deferred);
    }
  });

  it("uses the same monotonic surface on API and native execution plans", () => {
    const input = {
      ...fullSurfaceInput,
      permissionMode: "ask" as const,
      canonicalJobs: true,
      unlockedToolGroups: ["questions", "workspace_admin"] as const,
    };
    const api = resolveTurnExecutionPlan({ ...input, executionPath: "APP_ORCHESTRATED" });
    const native = resolveTurnExecutionPlan({ ...input, executionPath: "NATIVE_CODEX_V1" });
    expect(api.allowedToolNames).toContain("list_questions");
    expect(api.allowedToolNames).toContain("list_tasks");
    expect(api.allowedToolNames).not.toContain("get_application_profile");
    expect(api.unlockableToolNames).toContain("get_application_profile");
    expect(native.allowedToolNames).toEqual(
      nativeBusinessAllowedTools({ ...fullSurfaceInput, unlockedToolGroups: input.unlockedToolGroups }),
    );
    for (const name of native.allowedToolNames) {
      expect(api.allowedToolNames.includes(name) || name === "query_workspace_sql").toBe(true);
    }
    expect(native.unlockableToolNames).toContain("task_write");
    expect(native.unlockedToolGroups).toEqual(["questions", "workspace_admin"]);
  });

  it("persists unlocked groups compatibly, canonically, and monotonically", () => {
    const context = parseConversationContext(JSON.stringify({
      version: 1,
      items: [],
      permissionMode: "ask",
      unlockedToolGroups: ["feishu", "unknown_future", "questions", "questions"],
    }));
    expect(context.unlockedToolGroups).toEqual(["questions", "feishu"]);
    expect(parseConversationContext(serializeConversationContext(context)).unlockedToolGroups).toEqual([
      "questions",
      "feishu",
    ]);
    const merged = contextWithUnlockedToolGroups(context, ["workspace_admin", "questions"]);
    expect(merged.addedGroups).toEqual(["workspace_admin"]);
    expect(merged.unlockedToolGroups).toEqual(["questions", "workspace_admin", "feishu"]);
    expect(serializeConversationContext(merged.context)).toContain("unlockedToolGroups");
    expect(serializeConversationContext(merged.context)).not.toContain("unknown_future");
  });

  it("keeps deferred write approval classes unchanged after unlocking", () => {
    for (const name of [
      "questions_write",
      "task_write",
      "job_note_write",
      "reminder_write",
      "save_contact",
      "update_application_profile",
      "resume_variant_write",
      "automation_write",
      "notion_create_page",
      "feishu_create_doc",
      "deck_write",
    ]) {
      for (const mode of ["ask", "rules", "full"] as const) {
        expect(agentToolApproval(name, true, mode)).toBe("always");
      }
    }
    expect(agentToolApproval("load_tool_group", true, "full")).toBe("none");
    expect(agentToolApproval("load_skill", true, "full")).toBe("none");
  });

  it("load_tool_group unlocks local groups in memory and reports disconnected integrations honestly", async () => {
    const unlockState = toolGroupUnlockState([]);
    const tools = buildAgentTools({
      userId: "tool-group-user",
      messages: [],
      model: {} as never,
      provider: "TEST",
      modelName: "test-model",
      writer: { write: () => undefined, merge: () => undefined } as never,
      freshNativeFull: true,
      canonicalJobs: true,
      agentRole: "pilot",
      unified: true,
      notionTools: [],
      feishuTools: [],
      toolGroupUnlockState: unlockState,
    });
    expect(tools.load_tool_group).toBeDefined();
    // Registration keeps the full permission ceiling; activeTools on the
    // streaming loop (or the bridge ticket) decides what the model sees.
    expect(tools.task_write).toBeDefined();
    const execute = tools.load_tool_group.execute as unknown as (
      input: unknown,
      options: { toolCallId: string; messages: []; abortSignal: undefined },
    ) => Promise<Record<string, unknown>>;
    const unlocked = await execute(
      { group: "workspace_admin" },
      { toolCallId: "load-workspace", messages: [], abortSignal: undefined },
    );
    expect(unlocked).toMatchObject({
      status: "unlocked",
      group: "workspace_admin",
      persisted: false,
    });
    expect(unlockState.unlockedToolGroups).toEqual(["workspace_admin"]);
    expect((unlocked.tools as Array<{ name: string }>).map((tool) => tool.name)).toContain("task_write");

    const notConnected = await execute(
      { group: "notion" },
      { toolCallId: "load-notion", messages: [], abortSignal: undefined },
    );
    expect(notConnected).toEqual({ status: "not_connected", group: "notion" });
    expect(unlockState.unlockedToolGroups).toEqual(["workspace_admin"]);
  });
});
