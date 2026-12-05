import "server-only";
import { tool, type ToolSet } from "ai";
import type { z } from "zod";
import prisma from "@/lib/db";
import { runWithResumeArtifactCleanupAfterCommit } from "@/lib/career/resumeVariantService";
import { checkpointConversationTool, type ConversationRequest } from "../conversationRequest";
import { AGENT_TOOL_DESCRIPTIONS } from "../prompt";
import {
  AgentAutomationWriteSchema,
  AgentGetApplicationProfileSchema,
  AgentGetJobSearchMetricsSchema,
  AgentJobNoteWriteSchema,
  AgentListAutomationsSchema,
  AgentListContactsSchema,
  AgentListJobNotesSchema,
  AgentListRemindersSchema,
  AgentListResumeVariantsSchema,
  AgentListTasksSchema,
  AgentReminderWriteSchema,
  AgentResumeVariantWriteSchema,
  AgentSaveContactSchema,
  AgentTaskWriteSchema,
  AgentUpdateApplicationProfileSchema,
} from "@/models/agent.schema";
import {
  executeAutomationWrite,
  executeJobNoteWrite,
  executeReminderWrite,
  executeResumeVariantWrite,
  executeSaveContact,
  executeTaskWrite,
  executeUpdateApplicationProfile,
  getApplicationProfileForAgent,
  getJobSearchMetricsForAgent,
  listAutomationsForAgent,
  listContactsForAgent,
  listJobNotesForAgent,
  listRemindersForAgent,
  listResumeVariantsForAgent,
  listTasksForAgent,
  type AgentBusinessDb,
} from "../businessP1P2";

type RawInput = Record<string, unknown>;
type WriteExecutor = (args: { userId: string; rawInput: RawInput; pageJobId?: string | null; db?: AgentBusinessDb }) => Promise<unknown>;

function readTool<Schema extends z.ZodType>(description: string, inputSchema: Schema, execute: (raw: unknown) => Promise<unknown>) {
  return tool({ description, inputSchema, execute: async raw => execute(raw ?? {}) });
}

function writeTool<Schema extends z.ZodType>(args: {
  name: keyof typeof AGENT_TOOL_DESCRIPTIONS & string;
  inputSchema: Schema;
  userId: string;
  pageJobId?: string | null;
  request?: ConversationRequest;
  execute: WriteExecutor;
}) {
  return tool({
    description: AGENT_TOOL_DESCRIPTIONS[args.name],
    inputSchema: args.inputSchema,
    needsApproval: () => true,
    execute: async (raw, { toolCallId }) => {
      const run = (db?: AgentBusinessDb) => args.execute({ userId: args.userId, rawInput: (raw ?? {}) as RawInput, pageJobId: args.pageJobId, db });
      if (args.request) {
        const invokeCheckpoint = () =>
          checkpointConversationTool(args.request!, { toolName: args.name, toolCallId, input: raw }, async tx => run(tx));
        const result = args.name === "resume_variant_write"
          ? await runWithResumeArtifactCleanupAfterCommit(invokeCheckpoint)
          : await invokeCheckpoint();
        // Post-commit scheduler sync: never run inside the SQLite tx lock.
        if (args.name === "automation_write" && (result as { saved?: unknown } | null)?.saved === true) {
          const { syncSchedulerState } = await import("@/lib/scheduler");
          await syncSchedulerState().catch(() => undefined);
        }
        return result;
      }
      return run(prisma as AgentBusinessDb);
    },
  });
}

export function buildP1P2AgentTools(ctx: {
  userId: string;
  pageJobId?: string | null;
  request?: ConversationRequest;
}): ToolSet {
  const write = <Schema extends z.ZodType>(name: keyof typeof AGENT_TOOL_DESCRIPTIONS & string, inputSchema: Schema, execute: WriteExecutor) =>
    writeTool({ name, inputSchema, userId: ctx.userId, pageJobId: ctx.pageJobId, request: ctx.request, execute });
  return {
    list_tasks: readTool(AGENT_TOOL_DESCRIPTIONS.list_tasks, AgentListTasksSchema, raw => listTasksForAgent(ctx.userId, raw as RawInput)),
    task_write: write("task_write", AgentTaskWriteSchema, executeTaskWrite),
    list_job_notes: readTool(AGENT_TOOL_DESCRIPTIONS.list_job_notes, AgentListJobNotesSchema, raw => listJobNotesForAgent(ctx.userId, raw as RawInput, ctx.pageJobId)),
    job_note_write: write("job_note_write", AgentJobNoteWriteSchema, executeJobNoteWrite),
    list_reminders: readTool(AGENT_TOOL_DESCRIPTIONS.list_reminders, AgentListRemindersSchema, raw => listRemindersForAgent(ctx.userId, raw as RawInput)),
    reminder_write: write("reminder_write", AgentReminderWriteSchema, executeReminderWrite),
    list_contacts: readTool(AGENT_TOOL_DESCRIPTIONS.list_contacts, AgentListContactsSchema, raw => listContactsForAgent(ctx.userId, raw as RawInput)),
    save_contact: write("save_contact", AgentSaveContactSchema, executeSaveContact),
    get_application_profile: readTool(AGENT_TOOL_DESCRIPTIONS.get_application_profile, AgentGetApplicationProfileSchema, raw => getApplicationProfileForAgent(ctx.userId, raw as RawInput)),
    update_application_profile: write("update_application_profile", AgentUpdateApplicationProfileSchema, executeUpdateApplicationProfile),
    list_resume_variants: readTool(AGENT_TOOL_DESCRIPTIONS.list_resume_variants, AgentListResumeVariantsSchema, raw => listResumeVariantsForAgent(ctx.userId, raw as RawInput)),
    resume_variant_write: write("resume_variant_write", AgentResumeVariantWriteSchema, executeResumeVariantWrite),
    get_job_search_metrics: readTool(AGENT_TOOL_DESCRIPTIONS.get_job_search_metrics, AgentGetJobSearchMetricsSchema, raw => getJobSearchMetricsForAgent(ctx.userId, raw as RawInput)),
    list_automations: readTool(AGENT_TOOL_DESCRIPTIONS.list_automations, AgentListAutomationsSchema, raw => listAutomationsForAgent(ctx.userId, raw as RawInput)),
    automation_write: write("automation_write", AgentAutomationWriteSchema, executeAutomationWrite),
  };
}
