import { NOTION_ALL_TOOL_NAMES } from "@/lib/extensions/notion/constants";
import { FEISHU_ALL_TOOL_NAMES } from "@/lib/extensions/feishu/constants";
import { AGENT_ROLE_TOOL_ALLOWLIST, normalizeAgentRole } from "./agentRoles";
import { normalizeToolGroupIds, toolGroupForToolName, type ToolGroupId } from "./toolGroups";

const NOTION_CONFIRM_WRITES = ["notion_create_page", "notion_append_content", "notion_update_record", "notion_update_content", "notion_delete_pages"];
// All three Feishu writes are detached (proposal-gated) — no mode lifts the
// card, same contract as the Notion detached writes.
const FEISHU_CONFIRM_WRITES = ["feishu_create_doc", "feishu_append_content", "feishu_update_content"];
const P1P2_READ_TOOLS = [
  "list_tasks", "list_job_notes", "list_reminders", "list_contacts",
  "get_application_profile", "list_resume_variants", "get_job_search_metrics", "list_automations",
];
const P1P2_WRITE_TOOLS = [
  "task_write", "job_note_write", "reminder_write", "save_contact",
  "update_application_profile", "resume_variant_write", "automation_write",
];
// DECK-STUDIO-S3: deck reads mirror the list_questions precedent (read-only,
// archive-isolated, harmless on every ceiling); the write tool joins the
// pilot/voca durable-write ceiling exactly like questions_write.
const DECK_READ_TOOLS = ["list_decks", "get_deck"];

/**
 * `taskExtraTools` is the output of resolveTaskSessionTools (task/agentTaskTools.ts):
 * non-empty only for a Pilot conversation bound to an ACTIVE owned task. It can
 * only re-admit tools the runtime already registers (the base list below), and
 * only for Pilot; every other role/conversation is filtered exactly as before.
 */
export type AgentToolSurfaceInput = {
  agentRole?: string | null;
  /** VOCA-S3 global assistant surface: full business capability ceiling while
   * keeping every approval gate below unchanged. Legacy NULL rows must keep
   * `voca` unset/false so their pre-multi-agent permissions never widen. */
  voca?: boolean;
  freshNativeFull?: boolean;
  notionTools?: readonly string[];
  feishuTools?: readonly string[];
  taskExtraTools?: readonly string[] | null;
  unified?: boolean;
  pastConversationsSearchEnabled?: boolean;
  longTermMemoryEnabled?: boolean;
  unlockedToolGroups?: readonly ToolGroupId[];
};

/**
 * Permission/capability ceiling. VOCA-S1 group visibility is deliberately
 * layered on top by visibleAgentToolNames rather than weakening this function:
 * already-approved durable writes must remain validatable against the role and
 * connection ceiling even when their group is not currently visible.
 */
export function effectiveAgentToolNames(input: AgentToolSurfaceInput) {
  const role = normalizeAgentRole(input.agentRole);
  const voca = input.voca === true;
  const notion = new Set<string>(NOTION_ALL_TOOL_NAMES);
  const feishu = new Set<string>(FEISHU_ALL_TOOL_NAMES);
  const names = ["add_job", "update_job", "update_application_status", "list_jobs", "list_questions",
    // VOCA read-only meta primitives. They are present for every role surface;
    // the role filter below explicitly preserves them without editing frozen role allowlists.
    "load_tool_group",
    "load_skill",
    // §8.4.2 is an evolved-role/Codex-bridge read primitive. The NULL legacy
    // general-assistant surface must not inherit it merely because NULL
    // historically skips role filtering; the global Voca surface explicitly does.
    ...(role || voca ? ["query_workspace_sql"] : []),
    // questions_write remains outside the NULL legacy general-assistant
    // surface; Voca owns the retired Pilot capability superset.
    ...(role === "pilot" || voca ? ["questions_write"] : []),
    ...DECK_READ_TOOLS,
    // deck_write is user-curated durable data with the same ownership ceiling
    // as questions_write: pilot/voca only, never the NULL legacy surface.
    ...(role === "pilot" || voca ? ["deck_write"] : []),
    "get_job", "list_interviews", "interview_write", "read_webpage", "get_resume", "review_resume", "match_job",
    "today_plan_read", "today_plan",
    // §4.5 hot-path explicit memory tool: respects the long-term memory master
    // switch — explicit off keeps user_memory out of every surface.
    ...(input.longTermMemoryEnabled === false ? [] : ["user_memory"]),
    ...P1P2_READ_TOOLS,
    // P1/P2 business writes historically belonged to Pilot. Voca inherits
    // that full business-write capability; NULL legacy rows still do not.
    ...(role === "pilot" || voca ? P1P2_WRITE_TOOLS : []),
    // M3 cross-session scenario search: independent settings switch, default
    // on — explicit off keeps the tool out of every surface (3C).
    ...(input.pastConversationsSearchEnabled === false ? [] : ["search_past_conversations"]),
    ...(input.freshNativeFull ? [] : ["generate_cover_letter"]),
    ...(input.notionTools ?? []).filter(name => notion.has(name)),
    ...(input.feishuTools ?? []).filter(name => feishu.has(name)),
    // Unified chat replaces manual suggest_role handoff cards with automatic
    // routing (D01/D08); legacy non-unified named roles keep suggest_role.
    ...(role && !input.unified ? ["suggest_role"] : []),
  ];
  const extra = role === "pilot" || voca ? input.taskExtraTools ?? [] : [];
  const pilotOnly = new Set(["update_job", "update_application_status"]);
  return names.filter(name =>
    name === "load_tool_group" || name === "load_skill" || (voca
      ? true
      : role
        ? AGENT_ROLE_TOOL_ALLOWLIST[role].includes(name) || extra.includes(name)
        : !pilotOnly.has(name)),
  );
}

/** VOCA-S1 currently visible surface: core resident tools plus monotonically
 * unlocked deferred groups. Ungrouped legacy/task-extra tools pass through so
 * the pre-VOCA role surfaces do not regress while roles still exist. The
 * result is lexicographically sorted to keep tool ordering deterministic. */
export function visibleAgentToolNames(input: AgentToolSurfaceInput): string[] {
  const unlocked = new Set(normalizeToolGroupIds(input.unlockedToolGroups));
  return effectiveAgentToolNames(input)
    .filter((name) => {
      const group = toolGroupForToolName(name);
      return group === null || unlocked.has(group);
    })
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}


/** MHNL-S3 precise optimistic-write whitelist. Only single-entity local
 * creates or lightweight status toggles qualify; edits, deletes, batch
 * overwrites, external writes and high-risk business writes never do. */
export function isLowRiskOptimisticWriteInput(
  name: string,
  input: unknown,
  mode: import("./preferences").PermissionMode = "ask",
): boolean {
  if (mode !== "rules") return false;
  const action =
    input && typeof input === "object" && !Array.isArray(input)
      ? (input as { action?: unknown }).action
      : undefined;
  switch (name) {
    case "add_job":
      return true;
    case "today_plan":
      return action === "add" || action === "complete" || action === "uncomplete" || action === "toggle";
    case "job_note_write":
      return action === "add" || action === undefined;
    case "task_write":
      return action === "create" || action === "complete" || action === "cancel";
    case "reminder_write":
      return action === "create" || action === undefined;
    case "questions_write":
      return action === "create";
    case "user_memory":
      // The tool's own async approval hook still checks whether the target
      // slot is USER_MANUAL; this predicate only marks non-delete writes as
      // reversible enough to carry an undo receipt.
      return action === "upsert";
    default:
      return false;
  }
}

/** High-risk writes named in the MHNL-S3 frozen boundary. They remain
 * blocking approvals in every permission mode, including rules and full. */
export function isStrictlyBlockingWriteTool(name: string, freshNativeFull = false): boolean {
  return (
    name === "update_job" ||
    name === "update_application_status" ||
    name === "interview_write" ||
    name === "resume_variant_write" ||
    name === "update_application_profile" ||
    name === "automation_write" ||
    name === "deck_write" ||
    (name === "match_job" && freshNativeFull) ||
    NOTION_CONFIRM_WRITES.includes(name) ||
    FEISHU_CONFIRM_WRITES.includes(name)
  );
}

export function agentToolApproval(name: string, freshNativeFull: boolean, mode: import("./preferences").PermissionMode = "ask"): "always" | "conditional" | "none" {
  // Question-bank writes are user-curated long-lived data. The card stays in
  // every permission mode — including rules/full — on both execution paths.
  if (name === "questions_write") return "always";
  // Presentation decks are user-curated durable canvas data. Creation also
  // keeps the card: decks are never low-risk optimistic writes.
  if (name === "deck_write") return "always";
  // P1/P2 business writes are user-curated durable data or automation state;
  // every permission mode keeps the approval card on both execution paths.
  if (P1P2_WRITE_TOOLS.includes(name)) return "always";
  // Job/progress writes are user-visible business mutations and keep their
  // approval card in every permission mode, including rules/full.
  if (name === "update_job" || name === "update_application_status") return "always";
  // Canonical match_job's gate is constant in every mode (contract D3): the
  // durable execution binds to the admitted approval turn — no mode lifts it.
  if (name === "match_job" && freshNativeFull) return "always";
  if (mode === "full" && ["add_job", "match_job"].includes(name)) return "none";
  if (mode === "rules" && ["add_job", "match_job"].includes(name)) return "none";
  if (NOTION_CONFIRM_WRITES.includes(name) || FEISHU_CONFIRM_WRITES.includes(name)) return "always";
  // Interview writes keep the approval card in every mode — the gate is part
  // of the tool contract, not a convenience lift rules/full may skip.
  if (name === "interview_write") return "always";
  // today_plan is input-conditional like add_job: only the "suggest" action
  // raises the adopt-plan card, and it keeps that gate in every mode.
  return name === "add_job" || name === "today_plan" || name === "user_memory" ? "conditional" : "none";
}
