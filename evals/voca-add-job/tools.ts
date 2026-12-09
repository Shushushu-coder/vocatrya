import { z } from "zod";
import { AGENT_TOOL_DESCRIPTIONS } from "../../src/lib/agent/prompt";
import { AgentLoadSkillSchema } from "../../src/lib/agent/skills/registry";
import {
  AgentLoadToolGroupSchema,
  CORE_RESIDENT_TOOL_NAMES,
} from "../../src/lib/agent/toolGroups";
import {
  AgentAddJobSchema,
  AgentCanonicalMatchJobSchema,
  AgentGetJobSchema,
  AgentGetResumeSchema,
  AgentInterviewWriteSchema,
  AgentListInterviewsSchema,
  AgentListJobsSchema,
  AgentQueryWorkspaceSqlSchema,
  AgentReadWebpageSchema,
  AgentReviewResumeSchema,
  AgentSearchPastConversationsSchema,
  AgentTodayPlanReadSchema,
  AgentTodayPlanSchema,
  AgentUpdateApplicationStatusSchema,
  AgentUpdateJobSchema,
  AgentUserMemorySchema,
} from "../../src/models/agent.schema";

type OpenAiFunctionTool = {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
};

/**
 * Exact 1.5.0 Voca `fresh-native` resident tool surface (18 tools, sorted
 * lexicographically). Asserts 1:1 parity with `CORE_RESIDENT_TOOL_NAMES` so
 * this eval can never drift from the real runtime surface.
 */
export function getTools(): OpenAiFunctionTool[] {
  const definitions: Array<{
    name: (typeof CORE_RESIDENT_TOOL_NAMES)[number];
    description: string;
    schema: z.ZodType;
  }> = [
    {
      name: "add_job",
      description: AGENT_TOOL_DESCRIPTIONS.add_job_canonical,
      schema: AgentAddJobSchema,
    },
    {
      name: "get_job",
      description: AGENT_TOOL_DESCRIPTIONS.get_job,
      schema: AgentGetJobSchema,
    },
    {
      name: "get_resume",
      description: AGENT_TOOL_DESCRIPTIONS.get_resume,
      schema: AgentGetResumeSchema,
    },
    {
      name: "interview_write",
      description: AGENT_TOOL_DESCRIPTIONS.interview_write,
      schema: AgentInterviewWriteSchema,
    },
    {
      name: "list_interviews",
      description: AGENT_TOOL_DESCRIPTIONS.list_interviews,
      schema: AgentListInterviewsSchema,
    },
    {
      name: "list_jobs",
      description: AGENT_TOOL_DESCRIPTIONS.list_jobs,
      schema: AgentListJobsSchema,
    },
    {
      name: "load_skill",
      description: AGENT_TOOL_DESCRIPTIONS.load_skill,
      schema: AgentLoadSkillSchema,
    },
    {
      name: "load_tool_group",
      description: AGENT_TOOL_DESCRIPTIONS.load_tool_group,
      schema: AgentLoadToolGroupSchema,
    },
    {
      name: "match_job",
      description: AGENT_TOOL_DESCRIPTIONS.match_job_canonical,
      schema: AgentCanonicalMatchJobSchema,
    },
    {
      name: "query_workspace_sql",
      description: AGENT_TOOL_DESCRIPTIONS.query_workspace_sql,
      schema: AgentQueryWorkspaceSqlSchema,
    },
    {
      name: "read_webpage",
      description: AGENT_TOOL_DESCRIPTIONS.read_webpage,
      schema: AgentReadWebpageSchema,
    },
    {
      name: "review_resume",
      description: AGENT_TOOL_DESCRIPTIONS.review_resume,
      schema: AgentReviewResumeSchema,
    },
    {
      name: "search_past_conversations",
      description: AGENT_TOOL_DESCRIPTIONS.search_past_conversations,
      schema: AgentSearchPastConversationsSchema,
    },
    {
      name: "today_plan",
      description: AGENT_TOOL_DESCRIPTIONS.today_plan,
      schema: AgentTodayPlanSchema,
    },
    {
      name: "today_plan_read",
      description: AGENT_TOOL_DESCRIPTIONS.today_plan_read,
      schema: AgentTodayPlanReadSchema,
    },
    {
      name: "update_application_status",
      description: AGENT_TOOL_DESCRIPTIONS.update_application_status_canonical,
      schema: AgentUpdateApplicationStatusSchema,
    },
    {
      name: "update_job",
      description: AGENT_TOOL_DESCRIPTIONS.update_job_canonical,
      schema: AgentUpdateJobSchema,
    },
    {
      name: "user_memory",
      description: AGENT_TOOL_DESCRIPTIONS.user_memory,
      schema: AgentUserMemorySchema,
    },
  ];

  const names = definitions.map((d) => d.name);
  const expected = [...CORE_RESIDENT_TOOL_NAMES];
  if (JSON.stringify(names) !== JSON.stringify(expected)) {
    throw new Error(
      `Resident tool surface mismatch: got [${names.join(", ")}], expected [${expected.join(", ")}]`,
    );
  }

  return definitions.map((def) => ({
    type: "function",
    function: {
      name: def.name,
      description: def.description,
      parameters: z.toJSONSchema(def.schema, { io: "input" }) as Record<
        string,
        unknown
      >,
    },
  }));
}

export default getTools;
