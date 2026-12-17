import { z } from "zod";
import { NOTION_ALL_TOOL_NAMES } from "@/lib/extensions/notion/constants";
import { FEISHU_ALL_TOOL_NAMES } from "@/lib/extensions/feishu/constants";

/**
 * VOCA frozen tool surface. The core list is the exact 18-tool resident set
 * after VOCA-S2 added `load_skill` to the slot reserved by VOCA-S1. Keep this
 * array lexicographically sorted — tool material participates in provider
 * prefix-cache identity.
 */
export const CORE_RESIDENT_TOOL_NAMES = [
  "add_job",
  "get_job",
  "get_resume",
  "interview_write",
  "list_interviews",
  "list_jobs",
  "load_skill",
  "load_tool_group",
  "match_job",
  "query_workspace_sql",
  "read_webpage",
  "review_resume",
  "search_past_conversations",
  "today_plan",
  "today_plan_read",
  "update_application_status",
  "update_job",
  "user_memory",
] as const;

export const TOOL_GROUP_IDS = [
  "questions",
  "workspace_admin",
  "resume_profile",
  "notion",
  "feishu",
  "decks",
] as const;
export type ToolGroupId = (typeof TOOL_GROUP_IDS)[number];

export const TOOL_GROUP_DEFINITIONS = {
  questions: {
    summary: "interview question bank search and curation",
    toolNames: ["list_questions", "questions_write"],
  },
  workspace_admin: {
    summary: "tasks, job notes, reminders, contacts, metrics, and scraping automations",
    toolNames: [
      "automation_write",
      "get_job_search_metrics",
      "job_note_write",
      "list_automations",
      "list_contacts",
      "list_job_notes",
      "list_reminders",
      "list_tasks",
      "reminder_write",
      "save_contact",
      "task_write",
    ],
  },
  resume_profile: {
    summary: "non-sensitive application profile data and resume-variant structure",
    toolNames: [
      "get_application_profile",
      "list_resume_variants",
      "resume_variant_write",
      "update_application_profile",
    ],
  },
  notion: {
    summary: "connected Notion search, read, and approval-gated write tools",
    toolNames: [...NOTION_ALL_TOOL_NAMES].sort(),
  },
  feishu: {
    summary: "connected Feishu document search, read, and approval-gated write tools",
    toolNames: [...FEISHU_ALL_TOOL_NAMES].sort(),
  },
  decks: {
    summary: "presentation deck reading and approval-gated creation/editing",
    toolNames: ["deck_write", "get_deck", "list_decks"],
  },
} as const;

export const TOOL_GROUP_TOOL_SUMMARIES: Readonly<Record<string, string>> = Object.freeze({
  list_questions: "search the interview question bank",
  questions_write: "create or update question-bank entries after approval",
  automation_write: "save or toggle scraping automations after approval",
  get_job_search_metrics: "read factual job-search metrics",
  job_note_write: "add or update job notes after approval",
  list_automations: "list scraping automations",
  list_contacts: "list saved contacts",
  list_job_notes: "list notes on saved jobs",
  list_reminders: "list reminders",
  list_tasks: "list global tasks",
  reminder_write: "create or cancel reminders after approval",
  save_contact: "create or update contacts after approval",
  task_write: "create, update, complete, or cancel tasks after approval",
  get_application_profile: "read non-sensitive application-profile data",
  list_resume_variants: "read resume-variant metadata and draft structure",
  resume_variant_write: "edit resume-variant drafts after approval",
  update_application_profile: "update whitelisted application-profile data after approval",
  notion_search: "search the connected Notion workspace",
  notion_read: "read a connected Notion page or database",
  notion_create_page: "create a Notion page after approval",
  notion_append_content: "append to a Notion page after approval",
  notion_update_record: "update Notion database row properties after approval",
  notion_update_content: "edit Notion page text after approval",
  notion_delete_pages: "move Notion pages to Trash after approval",
  feishu_search_docs: "list reachable Feishu documents",
  feishu_read_doc: "read a reachable Feishu docx document",
  feishu_create_doc: "create a Feishu docx document after approval",
  feishu_append_content: "append to a Feishu docx document after approval",
  feishu_update_content: "edit Feishu docx blocks after approval",
  list_decks: "list the user's active presentation decks",
  get_deck: "read one active presentation deck with its full slides",
  deck_write: "create or edit a presentation deck after approval",
});

/** One static prompt paragraph. It deliberately names groups, not schemas. */
export const TOOL_GROUP_PROMPT_CATALOG =
  "Deferred tool groups are available through load_tool_group when the user's task needs them: questions — interview question bank search and curation; workspace_admin — tasks, job notes, reminders, contacts, metrics, and automations; resume_profile — application-profile data and resume variants; notion — connected Notion tools; feishu — connected Feishu document tools; decks — presentation deck reading and approval-gated creation/editing. Unlock only the relevant group. Once unlocked it stays available for the rest of this conversation, and every write inside the group still uses its normal approval gate.";

const TOOL_GROUP_ID_SET = new Set<string>(TOOL_GROUP_IDS);

export function isToolGroupId(value: unknown): value is ToolGroupId {
  return typeof value === "string" && TOOL_GROUP_ID_SET.has(value);
}

/** Canonical order is the frozen declaration order, independent of input order. */
export function normalizeToolGroupIds(value: unknown): ToolGroupId[] {
  if (!Array.isArray(value)) return [];
  const present = new Set(value.filter(isToolGroupId));
  return TOOL_GROUP_IDS.filter((id) => present.has(id));
}

export function mergeToolGroupIds(
  existing: readonly ToolGroupId[] | undefined,
  requested: readonly ToolGroupId[],
): { unlockedToolGroups: ToolGroupId[]; addedGroups: ToolGroupId[] } {
  const before = new Set(normalizeToolGroupIds(existing));
  const requestedSet = new Set(requested.filter(isToolGroupId));
  const addedGroups = TOOL_GROUP_IDS.filter((id) => requestedSet.has(id) && !before.has(id));
  for (const id of addedGroups) before.add(id);
  return {
    unlockedToolGroups: TOOL_GROUP_IDS.filter((id) => before.has(id)),
    addedGroups,
  };
}

export function toolGroupForToolName(name: string): ToolGroupId | null {
  for (const id of TOOL_GROUP_IDS) {
    if ((TOOL_GROUP_DEFINITIONS[id].toolNames as readonly string[]).includes(name)) return id;
  }
  return null;
}

export function isCoreResidentToolName(name: string): boolean {
  return (CORE_RESIDENT_TOOL_NAMES as readonly string[]).includes(name);
}

export function toolNamesForToolGroup(
  group: ToolGroupId,
  availability?: { notionTools?: readonly string[]; feishuTools?: readonly string[] },
): string[] {
  const names = [...TOOL_GROUP_DEFINITIONS[group].toolNames];
  if (group === "notion") {
    const available = new Set(availability?.notionTools ?? []);
    return names.filter((name) => available.has(name));
  }
  if (group === "feishu") {
    const available = new Set(availability?.feishuTools ?? []);
    return names.filter((name) => available.has(name));
  }
  return names;
}

export function toolGroupUnlockState(initial?: readonly ToolGroupId[]): { unlockedToolGroups: ToolGroupId[] } {
  return { unlockedToolGroups: normalizeToolGroupIds(initial) };
}

export const AgentLoadToolGroupSchema = z.object({
  group: z.enum(TOOL_GROUP_IDS).optional(),
  groups: z.array(z.enum(TOOL_GROUP_IDS)).min(1).max(TOOL_GROUP_IDS.length).optional(),
}).refine(
  (value) => value.group !== undefined || (value.groups?.length ?? 0) > 0,
  { message: "group or groups is required" },
);

export function requestedToolGroups(input: unknown): ToolGroupId[] {
  if (!input || typeof input !== "object" || Array.isArray(input)) return [];
  const raw = input as { group?: unknown; groups?: unknown };
  return normalizeToolGroupIds([
    ...(isToolGroupId(raw.group) ? [raw.group] : []),
    ...(Array.isArray(raw.groups) ? raw.groups : []),
  ]);
}
