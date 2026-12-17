import { buildAgentTools } from "@/lib/agent/tools";
import { buildGetJobTool } from "@/lib/agent/tools/getJob";
import { buildListJobsTool } from "@/lib/agent/tools/listJobs";
import {
  getJobForAgent,
  getJobsForAgent,
  listJobsForAgent,
} from "@/lib/agent/canonicalJobRead";
import { AgentListJobsSchema } from "@/models/agent.schema";

vi.mock("@/lib/agent/canonicalJobRead", () => ({
  listJobsForAgent: vi.fn(),
  getJobForAgent: vi.fn(),
  getJobsForAgent: vi.fn(),
}));

// The approval-gate probes in this file assert mode mediation only. The
// question-write preview performs SQLite reads in production; here it is
// stubbed to a never-a-no-op result so the gate decision reflects the wiring
// under test rather than a database this suite intentionally does not own.
vi.mock("@/lib/agent/writeDiffPreview.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agent/writeDiffPreview.server")>();
  return {
    ...actual,
    previewQuestionsWrite: vi.fn().mockResolvedValue({
      input: {},
      changedFields: [],
      fieldDiffs: [],
      noChanges: false,
    }),
  };
});

const list = listJobsForAgent as unknown as ReturnType<typeof vi.fn>;
const get = getJobForAgent as unknown as ReturnType<typeof vi.fn>;
const getMany = getJobsForAgent as unknown as ReturnType<typeof vi.fn>;

const execute = (agentTool: any, input?: unknown) =>
  agentTool.execute(input, { toolCallId: "c", messages: [] });

const toolCtx = {
  userId: "user-1",
  agentRole: "pilot",
  pageContext: { jobId: "page-job" },
  model: {} as never,
  provider: "ollama",
  modelName: "qwen3.5:9b",
  writer: { write: () => {}, merge: () => {}, onError: undefined } as never,
};

describe("list_jobs and get_job", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    list.mockResolvedValue({ status: "ok", jobs: [], total: 0, truncated: false });
    get.mockResolvedValue({ status: "no_job" });
    getMany.mockResolvedValue({ status: "no_job" });
  });

  it("registers both read tools without an approval gate", () => {
    const tools = buildAgentTools(toolCtx);
    expect(Object.keys(tools)).toEqual([
      "add_job",
      "update_job",
      "update_application_status",
      "list_jobs",
      "load_tool_group",
      "load_skill",
      "list_questions",
      "query_workspace_sql",
      "questions_write",
      "get_job",
      "list_interviews",
      "interview_write",
      "read_webpage",
      "get_resume",
      "today_plan_read",
      "today_plan",
      "search_past_conversations",
      "user_memory",
      "list_decks",
      "get_deck",
      "deck_write",
      "list_tasks",
      "task_write",
      "list_job_notes",
      "job_note_write",
      "list_reminders",
      "reminder_write",
      "list_contacts",
      "save_contact",
      "get_application_profile",
      "update_application_profile",
      "list_resume_variants",
      "resume_variant_write",
      "get_job_search_metrics",
      "list_automations",
      "automation_write",
    ]);
    expect(buildListJobsTool("user-1").needsApproval).toBeUndefined();
    expect(buildGetJobTool("user-1").needsApproval).toBeUndefined();
  });

  it("registers questions_write only for Pilot and preserves its approval contract", async () => {
    for (const permissionMode of ["ask", "rules", "full"] as const) {
      const pilotTools = buildAgentTools({
        ...toolCtx,
        agentRole: "pilot",
        permissionMode,
      });
      expect(Object.keys(pilotTools)).toContain("questions_write");
      expect(pilotTools.questions_write.needsApproval).toBeTypeOf("function");
      const gate = pilotTools.questions_write.needsApproval as (
        input?: Record<string, unknown>,
        approval?: { toolCallId: string },
      ) => boolean | Promise<boolean>;
      // Editing existing questions keeps its approval gate in every mode;
      // low-risk local create only lifts in rules mode (MHNL-S3). These are
      // schema-valid probes, and the preview mock above marks them as real
      // changes, so the gate decision exercises the mode-mediation layer
      // rather than validation, corrective-input, or no-change filtering.
      const updateProbe = {
        action: "update",
        questionId: "probe-question",
        answer: "Probe replacement answer.",
      };
      const createProbe = {
        action: "create",
        items: [{ question: "Probe question?", answer: "Probe reference answer." }],
      };
      expect(await gate(updateProbe, { toolCallId: "tc-probe" })).toBe(true);
      // Regression: mediation/probe paths may omit the SDK options object;
      // the gate must validate input instead of dereferencing toolCallId.
      expect(await gate(updateProbe)).toBe(true);
      expect(await gate(createProbe, { toolCallId: "tc-probe" })).toBe(permissionMode !== "rules");

      const reflectTools = buildAgentTools({
        ...toolCtx,
        agentRole: "reflect",
        permissionMode,
      });
      expect(Object.keys(reflectTools)).toContain("list_questions");
      expect(Object.keys(reflectTools)).not.toContain("questions_write");
    }
  });

  it("lists jobs for the session user and forwards filter/pagination options", async () => {
    await execute(buildListJobsTool("session-user"), { userId: "attacker" });
    expect(list).toHaveBeenCalledWith("session-user");

    await execute(buildListJobsTool("session-user"), {
      userId: "attacker",
      query: "ByteDance",
      status: "interview",
      limit: 10,
      offset: 20,
    });
    expect(list).toHaveBeenLastCalledWith("session-user", {
      query: "ByteDance",
      status: "interview",
      limit: 10,
      offset: 20,
    });
  });

  it("reads the page job, a single model id, or a batch of jobIds with includeDescription", async () => {
    await execute(buildGetJobTool("session-user", "page-job"), { userId: "attacker" });
    expect(get).toHaveBeenCalledWith("session-user", "page-job");

    await execute(buildGetJobTool("session-user", "page-job"), { jobId: "listed-job" });
    expect(get).toHaveBeenCalledWith("session-user", "listed-job");

    await execute(buildGetJobTool("session-user", "page-job"), {
      jobId: "listed-job",
      includeDescription: false,
    });
    expect(get).toHaveBeenLastCalledWith("session-user", "listed-job", {
      includeDescription: false,
    });

    await execute(buildGetJobTool("session-user", "page-job"), {
      jobIds: ["job-1", "job-2"],
      includeDescription: false,
    });
    expect(getMany).toHaveBeenCalledWith("session-user", ["job-1", "job-2"], {
      includeDescription: false,
    });
  });

  it("validates list_jobs filters and rejects unsafe or out-of-range input", () => {
    expect(AgentListJobsSchema.safeParse({}).success).toBe(true);
    expect(
      AgentListJobsSchema.safeParse({
        query: "ByteDance",
        status: "interview",
        limit: 40,
        offset: 40,
      }).success,
    ).toBe(true);

    for (const input of [
      { status: "archived" },
      { status: "dismissed" },
      { status: "transferred" },
      { limit: 0 },
      { limit: 41 },
      { offset: -1 },
    ]) {
      expect(AgentListJobsSchema.safeParse(input).success).toBe(false);
    }
  });
});
