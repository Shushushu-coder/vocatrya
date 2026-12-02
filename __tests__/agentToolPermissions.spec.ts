import { effectiveAgentToolNames, agentToolApproval } from "@/lib/agent/toolPermissions";
it("intersects role, runtime and extension availability", () => {
  expect(effectiveAgentToolNames({ agentRole: "reflect", freshNativeFull: true, notionTools: ["notion_read", "notion_create_page"] })).toEqual(["list_jobs", "get_job", "read_webpage", "get_resume", "today_plan_read", "search_past_conversations", "notion_read", "suggest_role"]);
  const general = effectiveAgentToolNames({ agentRole: null, freshNativeFull: true });
  expect(general).not.toContain("generate_cover_letter");
  expect(general).not.toContain("update_job");
  expect(general).not.toContain("update_application_status");
  expect(effectiveAgentToolNames({ agentRole: "pilot", freshNativeFull: true })).toEqual(expect.arrayContaining(["update_job", "update_application_status"]));
  // A sibling handoff needs siblings: the general assistant never gets it.
  expect(general).not.toContain("suggest_role");
  expect(effectiveAgentToolNames({ agentRole: "pilot", notionTools: [] })).not.toContain("notion_read");
});
it("describes conditional local and mandatory external approvals accurately", () => {
  expect(agentToolApproval("add_job", true)).toBe("conditional");
  expect(agentToolApproval("update_job", true)).toBe("always");
  expect(agentToolApproval("update_job", false, "rules")).toBe("always");
  expect(agentToolApproval("update_application_status", true, "full")).toBe("always");
  expect(agentToolApproval("update_application_status", false, "full")).toBe("always");
  expect(agentToolApproval("match_job", true)).toBe("always");
  expect(agentToolApproval("match_job", false)).toBe("none");
  expect(agentToolApproval("notion_create_page", false)).toBe("always");
  expect(agentToolApproval("notion_update_content", false, "ask")).toBe("none");
  expect(agentToolApproval("notion_update_content", false, "full")).toBe("none");
  expect(agentToolApproval("notion_delete_pages", false, "ask")).toBe("always");
  expect(agentToolApproval("notion_delete_pages", false, "full")).toBe("always");
});
