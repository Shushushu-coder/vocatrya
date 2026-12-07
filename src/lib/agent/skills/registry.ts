import { z } from "zod";
import type { AgentRole } from "@/lib/agent/agentRoles";
import type { ToolGroupId } from "@/lib/agent/toolGroups";
import { RESUME_EVIDENCE_SKILL_ID } from "./resumeEvidence/contract";

// Registry of curated built-in skills shown on the extensions page "Skills"
// tab. Only skills that actually exist belong here — adding a skill is one
// entry plus its i18n keys (`extensions.skills.items.<i18nKey>.*`).
// Third-party skill import is intentionally NOT supported (coming soon).

export type DeclarativeSkillMode = "inline" | "fork";
export type BuiltInSkillMode = DeclarativeSkillMode | "draftOnly";

export interface DeclarativeSkillSpec {
  id: string;
  /** Key segment under `extensions.skills.items`. */
  i18nKey: string;
  /** VOCA-S2 skills run inside the main conversation; `fork` is reserved. */
  mode: DeclarativeSkillMode;
  recommendedToolGroups: readonly ToolGroupId[];
  /** Structured Markdown methodology injected at the message tail. */
  instructions: string;
  slashCommand: string;
  /** Additional slash tokens, including Chinese user-facing aliases. */
  slashAliases: readonly string[];
}

export interface BuiltInSkillEntry {
  id: string;
  /** Key segment under `extensions.skills.items`. */
  i18nKey: string;
  /** Internal execution host role (unified chat routes transparently). */
  hostRole: AgentRole;
  /** Run mode; copy lives under `extensions.skills.modes`. */
  mode: BuiltInSkillMode;
  /** Whether this skill is shown in the agent composer toolbar by default. */
  defaultToolbarEnabled: boolean;
  declarative?: DeclarativeSkillSpec;
}

const CAREER_ADVISOR_INSTRUCTIONS = [
  "# Career Advisor Skill",
  "",
  "Operate as a deliberate career strategy advisor, not a cheerleader. Follow this loop:",
  "",
  "1. **Frame the decision** — identify the user's actual choice, constraint, deadline, and uncertainty. If the request is broad, ask one focused clarifying question before recommending.",
  "2. **Ground the evidence** — read the resume, job, application profile, preferences, or saved match data that is relevant before making factual claims. Distinguish verified evidence from inference and missing information.",
  "3. **Compare options explicitly** — evaluate fit, leverage, learning curve, compensation/location constraints, risk, and opportunity cost. Prefer a small table or concise bullets when several options exist.",
  "4. **Diagnose gaps causally** — separate missing keywords from missing evidence, seniority mismatch, domain mismatch, and presentation problems. Do not invent experience or recommend keyword stuffing.",
  "5. **Recommend a decision** — give a clear apply / adjust / deprioritize / investigate recommendation with confidence and the decisive reasons.",
  "6. **Convert strategy into artifacts** — end with 1–3 concrete next actions, using available tools when they help. Keep other workspace capabilities available; this skill adds method, never restrictions.",
  "",
  "Be candid about weak fit and uncertainty. Never fabricate resume evidence, market data, salary data, or employer requirements.",
].join("\n");

const ACTION_PILOT_INSTRUCTIONS = [
  "# Action Pilot Skill",
  "",
  "Operate as an execution copilot for a job search. Turn intent into ordered, trackable work:",
  "",
  "1. **Clarify the objective** — extract the outcome, deadline, owner-visible deliverable, and any hard constraints. When the objective is ambiguous, choose the smallest useful interpretation and state it.",
  "2. **Inspect current state** — use read tools for jobs, tasks, reminders, notes, interviews, or metrics before creating duplicates or claiming status.",
  "3. **Plan backward from deadlines** — order work by urgency and dependency: application submission, follow-up, interview preparation, documents, then optional polish. Make the next physical action explicit.",
  "4. **Use controlled write tools** — create or update tasks, reminders, notes, statuses, and contacts only when the user asked for that operational change or it is clearly implied. Every write keeps its normal approval gate; never bypass it.",
  "5. **Close the loop** — after reads or approved writes, summarize what is now true, what remains blocked, and the next action with date or trigger. Do not claim unexecuted writes.",
  "6. **Preserve momentum** — prefer small batches and checklists the user can complete today. Escalate strategically important ambiguity to career advice rather than stalling execution.",
  "",
  "Be concrete, terse, and operationally honest. This skill never removes other read/write capabilities.",
].join("\n");

const INTERVIEW_COACH_INSTRUCTIONS = [
  "# Interview Coach Skill",
  "",
  "Operate as an interview preparation and reflection coach. Adapt to preparation, live practice, or debrief:",
  "",
  "1. **Establish context** — identify company, role, round, format, date, interviewer if known, and the user's goal. Read the job, interview record, resume, and question bank when they are relevant.",
  "2. **Prepare deliberately** — prioritize likely competency areas and stories. Build concise answer structures (situation, action, evidence, result, learning) rather than scripts to memorize.",
  "3. **Practice actively** — when the user wants rehearsal, ask one question at a time, wait for the answer, then critique specificity, ownership, evidence, structure, and time control. Never answer for the user before they attempt it.",
  "4. **Use the question bank** — reuse and improve saved questions and reference answers when appropriate. Writes to the bank remain approval-gated.",
  "5. **Debrief causally** — after an interview, separate facts from interpretation: what was asked, what evidence landed, where energy or clarity dropped, and what signal the interviewer gave. Avoid over-reading outcomes.",
  "6. **Iterate** — finish with targeted drills, answer repairs, or follow-up actions ordered by highest leverage.",
  "",
  "Be direct but constructive. Never invent interview facts, company-specific insider knowledge, or feedback the user did not report.",
].join("\n");

export const DECLARATIVE_SKILLS: readonly DeclarativeSkillSpec[] = [
  {
    id: "career-advisor",
    i18nKey: "careerAdvisor",
    mode: "inline",
    recommendedToolGroups: ["resume_profile"],
    instructions: CAREER_ADVISOR_INSTRUCTIONS,
    slashCommand: "/advisor",
    slashAliases: ["/顾问", "/职业顾问"],
  },
  {
    id: "action-pilot",
    i18nKey: "actionPilot",
    mode: "inline",
    recommendedToolGroups: ["workspace_admin"],
    instructions: ACTION_PILOT_INSTRUCTIONS,
    slashCommand: "/pilot",
    slashAliases: ["/执行", "/执行助手"],
  },
  {
    id: "interview-coach",
    i18nKey: "interviewCoach",
    mode: "inline",
    recommendedToolGroups: ["questions"],
    instructions: INTERVIEW_COACH_INSTRUCTIONS,
    slashCommand: "/coach",
    slashAliases: ["/复盘", "/教练", "/面试教练"],
  },
] as const;

export const INLINE_SKILL_IDS = [
  "career-advisor",
  "action-pilot",
  "interview-coach",
] as const;

export const AgentLoadSkillSchema = z.object({
  skillId: z.enum(INLINE_SKILL_IDS),
});

export const SKILL_PROMPT_CATALOG = [
  "career-advisor (/advisor) — career strategy, fit analysis, resume/profile planning.",
  "action-pilot (/pilot) — execution planning, tasks, reminders, and job-application operations.",
  "interview-coach (/coach) — interview preparation, question practice, and debrief reflection.",
].join("\n");

export function isInlineSkillId(value: unknown): value is string {
  return typeof value === "string" && DECLARATIVE_SKILLS.some((skill) => skill.id === value);
}

export function declarativeSkillById(value: unknown): DeclarativeSkillSpec | null {
  return DECLARATIVE_SKILLS.find((skill) => skill.id === value) ?? null;
}

export function inlineSkillForSlashToken(token: string): DeclarativeSkillSpec | null {
  const normalized = token.trim().toLowerCase();
  if (!normalized) return null;
  return DECLARATIVE_SKILLS.find((skill) =>
    [skill.slashCommand, ...skill.slashAliases].some(
      (candidate) => candidate.toLowerCase() === normalized,
    ),
  ) ?? null;
}

export function parseLeadingSkillCommand(text: string): {
  skill: DeclarativeSkillSpec;
  command: string;
  rest: string;
} | null {
  const match = /^(\/\S+)(?:\s+([\s\S]*))?$/.exec(text.trimStart());
  if (!match) return null;
  const skill = inlineSkillForSlashToken(match[1]);
  if (!skill) return null;
  return { skill, command: match[1], rest: match[2] ?? "" };
}

export function skillMatchesSlashFilter(
  skill: DeclarativeSkillSpec,
  filter: string,
  translatedName?: string,
): boolean {
  const normalized = filter.trim().toLowerCase();
  if (!normalized) return true;
  const haystack = [
    skill.id,
    skill.i18nKey,
    skill.slashCommand,
    ...skill.slashAliases,
    translatedName ?? "",
  ].join("\n").toLowerCase();
  return haystack.includes(normalized);
}

export const AGENT_ACTIVE_SKILL_METADATA_KEY = "vocatryaActiveSkill";

export type ActiveSkillMetadata = { skillId: string | null };

export function readActiveSkillMetadata(metadata: unknown): ActiveSkillMetadata | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const record = metadata as Record<string, unknown>;
  if (!(AGENT_ACTIVE_SKILL_METADATA_KEY in record)) return null;
  const raw = record[AGENT_ACTIVE_SKILL_METADATA_KEY];
  if (raw === null) return { skillId: null };
  if (isInlineSkillId(raw)) return { skillId: raw };
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const skillId = (raw as { skillId?: unknown }).skillId;
    if (skillId === null) return { skillId: null };
    if (isInlineSkillId(skillId)) return { skillId };
  }
  return null;
}

export function activeSkillActivationFromMessages(
  messages: readonly { metadata?: unknown; parts?: readonly unknown[] }[],
): ActiveSkillMetadata | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const activation = readActiveSkillMetadata(message?.metadata);
    if (activation) return activation;
    const parts = message?.parts ?? [];
    for (let partIndex = parts.length - 1; partIndex >= 0; partIndex -= 1) {
      const part = parts[partIndex] as {
        type?: unknown;
        output?: unknown;
      };
      if (part?.type !== "tool-load_skill") continue;
      const output = part.output;
      if (!output || typeof output !== "object" || Array.isArray(output)) continue;
      const skillId = (output as { skillId?: unknown }).skillId;
      if (isInlineSkillId(skillId)) return { skillId };
    }
  }
  return null;
}

export function activeSkillFromMessages(
  messages: readonly { metadata?: unknown }[],
): string | null {
  return activeSkillActivationFromMessages(messages)?.skillId ?? null;
}

export const BUILT_IN_SKILLS: readonly BuiltInSkillEntry[] = [
  ...DECLARATIVE_SKILLS.map((skill) => ({
    id: skill.id,
    i18nKey: skill.i18nKey,
    hostRole:
      skill.id === "career-advisor"
        ? "insight"
        : skill.id === "action-pilot"
          ? "pilot"
          : "reflect",
    mode: skill.mode,
    defaultToolbarEnabled: true,
    declarative: skill,
  }) satisfies BuiltInSkillEntry),
  {
    id: RESUME_EVIDENCE_SKILL_ID,
    i18nKey: "resumeEvidence",
    hostRole: "pilot",
    mode: "draftOnly",
    defaultToolbarEnabled: true,
  },
];
