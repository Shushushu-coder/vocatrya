import { effectiveAgentToolNames, agentToolApproval } from "@/lib/agent/toolPermissions";
it("intersects role, runtime and extension availability", () => {
  expect(effectiveAgentToolNames({ agentRole: "reflect", freshNativeFull: true, notionTools: ["notion_read", "notion_create_page"] })).toEqual(["list_jobs", "list_questions", "get_job", "read_webpage", "get_resume", "today_plan_read", "search_past_conversations", "notion_read", "suggest_role"]);
  const general = effectiveAgentToolNames({ agentRole: null, freshNativeFull: true });
  expect(general).not.toContain("generate_cover_letter");
  // A sibling handoff needs siblings: the general assistant never gets it.
  expect(general).not.toContain("suggest_role");
  // The legacy NULL surface reads the shared bank but must not inherit the
  // Pilot-only write merely because it skips role filtering.
  expect(general).toContain("list_questions");
  expect(general).not.toContain("questions_write");
  const pilot = effectiveAgentToolNames({ agentRole: "pilot", freshNativeFull: true });
  expect(pilot).toContain("list_questions");
  expect(pilot).toContain("questions_write");
  expect(effectiveAgentToolNames({ agentRole: "insight", freshNativeFull: true })).toContain("list_questions");
  expect(effectiveAgentToolNames({ agentRole: "insight", freshNativeFull: true })).not.toContain("questions_write");
  expect(effectiveAgentToolNames({ agentRole: "pilot", notionTools: [] })).not.toContain("notion_read");
});
it("describes conditional local and mandatory external approvals accurately", () => {
  expect(agentToolApproval("add_job", true)).toBe("conditional");
  expect(agentToolApproval("questions_write", true, "ask")).toBe("always");
  expect(agentToolApproval("questions_write", true, "rules")).toBe("always");
  expect(agentToolApproval("questions_write", true, "full")).toBe("always");
  expect(agentToolApproval("questions_write", false, "full")).toBe("always");
  expect(agentToolApproval("match_job", true)).toBe("always");
  expect(agentToolApproval("match_job", false)).toBe("none");
  expect(agentToolApproval("notion_create_page", false)).toBe("always");
  expect(agentToolApproval("notion_update_content", false, "ask")).toBe("none");
  expect(agentToolApproval("notion_update_content", false, "full")).toBe("none");
  expect(agentToolApproval("notion_delete_pages", false, "ask")).toBe("always");
  expect(agentToolApproval("notion_delete_pages", false, "full")).toBe("always");
});
