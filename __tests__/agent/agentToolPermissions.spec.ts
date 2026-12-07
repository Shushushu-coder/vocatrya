import { effectiveAgentToolNames, agentToolApproval } from "@/lib/agent/toolPermissions";
it("intersects role, runtime and extension availability", () => {
  expect(effectiveAgentToolNames({ agentRole: "reflect", freshNativeFull: true, notionTools: ["notion_read", "notion_create_page"] })).toEqual(["list_jobs", "list_questions", "load_tool_group", "query_workspace_sql", "get_job", "list_interviews", "read_webpage", "get_resume", "today_plan_read", "user_memory", "list_tasks", "list_job_notes", "list_reminders", "list_contacts", "get_application_profile", "list_resume_variants", "get_job_search_metrics", "list_automations", "search_past_conversations", "notion_read", "suggest_role"]);
  // Master long-term memory switch off keeps user_memory out of every surface.
  expect(effectiveAgentToolNames({ agentRole: "reflect", freshNativeFull: true, longTermMemoryEnabled: false })).not.toContain("user_memory");
  expect(effectiveAgentToolNames({ agentRole: "pilot", freshNativeFull: true, longTermMemoryEnabled: false })).not.toContain("user_memory");
  expect(effectiveAgentToolNames({ agentRole: null, freshNativeFull: true, longTermMemoryEnabled: false })).not.toContain("user_memory");
  // interview_write is pilot-only; the read is on every role's surface.
  expect(effectiveAgentToolNames({ agentRole: "reflect" })).not.toContain("interview_write");
  expect(effectiveAgentToolNames({ agentRole: "insight" })).not.toContain("interview_write");
  expect(effectiveAgentToolNames({ agentRole: "insight" })).toContain("list_interviews");
  expect(effectiveAgentToolNames({ agentRole: "pilot" })).toContain("interview_write");
  const general = effectiveAgentToolNames({ agentRole: null, freshNativeFull: true });
  expect(general).not.toContain("generate_cover_letter");
  expect(general).not.toContain("update_job");
  expect(general).not.toContain("update_application_status");
  expect(effectiveAgentToolNames({ agentRole: "pilot", freshNativeFull: true })).toEqual(expect.arrayContaining(["update_job", "update_application_status"]));
  // A sibling handoff needs siblings: the general assistant never gets it.
  expect(general).not.toContain("suggest_role");
  // The legacy NULL surface reads the shared bank but must not inherit the
  // Pilot-only write merely because it skips role filtering.
  expect(general).toContain("list_questions");
  expect(general).not.toContain("query_workspace_sql");
  expect(general).not.toContain("questions_write");
  const pilot = effectiveAgentToolNames({ agentRole: "pilot", freshNativeFull: true });
  expect(pilot).toContain("list_questions");
  expect(pilot).toContain("questions_write");
  expect(effectiveAgentToolNames({ agentRole: "insight", freshNativeFull: true })).toContain("list_questions");
  expect(effectiveAgentToolNames({ agentRole: "insight", freshNativeFull: true })).not.toContain("questions_write");
  for (const write of ["task_write", "job_note_write", "reminder_write", "save_contact", "update_application_profile", "resume_variant_write", "automation_write"]) {
    expect(general).not.toContain(write);
    expect(pilot).toContain(write);
    expect(agentToolApproval(write, true, "full")).toBe("always");
  }
  expect(pilot).toEqual(expect.arrayContaining(["list_tasks", "list_job_notes", "list_reminders", "list_contacts", "get_application_profile", "list_resume_variants", "get_job_search_metrics", "list_automations"]));
  expect(effectiveAgentToolNames({ agentRole: "pilot", notionTools: [] })).not.toContain("notion_read");
});
it("describes conditional local and mandatory external approvals accurately", () => {
  expect(agentToolApproval("add_job", true)).toBe("conditional");
  expect(agentToolApproval("questions_write", true, "ask")).toBe("always");
  expect(agentToolApproval("questions_write", true, "rules")).toBe("always");
  expect(agentToolApproval("questions_write", true, "full")).toBe("always");
  expect(agentToolApproval("questions_write", false, "full")).toBe("always");
  expect(agentToolApproval("update_job", true)).toBe("always");
  expect(agentToolApproval("update_job", false, "rules")).toBe("always");
  expect(agentToolApproval("update_application_status", true, "full")).toBe("always");
  expect(agentToolApproval("update_application_status", false, "full")).toBe("always");
  expect(agentToolApproval("match_job", true)).toBe("always");
  expect(agentToolApproval("match_job", false)).toBe("none");
  expect(agentToolApproval("query_workspace_sql", true, "full")).toBe("none");
  expect(agentToolApproval("notion_create_page", false)).toBe("always");
  expect(agentToolApproval("notion_create_page", false, "full")).toBe("always");
  expect(agentToolApproval("notion_append_content", false, "full")).toBe("always");
  expect(agentToolApproval("notion_update_record", false, "full")).toBe("always");
  expect(agentToolApproval("notion_update_content", false, "ask")).toBe("always");
  expect(agentToolApproval("notion_update_content", false, "full")).toBe("always");
  expect(agentToolApproval("notion_delete_pages", false, "ask")).toBe("always");
  expect(agentToolApproval("notion_delete_pages", false, "full")).toBe("always");
  // Interview writes keep the card in every mode — no lift under rules/full.
  expect(agentToolApproval("interview_write", false, "ask")).toBe("always");
  expect(agentToolApproval("interview_write", false, "rules")).toBe("always");
  expect(agentToolApproval("interview_write", true, "full")).toBe("always");
});
