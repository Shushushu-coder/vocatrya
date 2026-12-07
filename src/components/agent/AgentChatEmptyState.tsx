"use client";

import { Suggestion, Suggestions } from "@/components/ai-elements/suggestion";
import { useAgentChat } from "@/components/agent/AgentChatProvider";
import { AGENT_ROLE_KEYS, copyFor } from "@/lib/agent/roleCopy";
import { AGENT_ROLES } from "@/lib/agent/agentRoles";
import { AgentRoleAvatar } from "@/components/agent/AgentRoleAvatar";
import { suggestionsForRole } from "@/lib/agent/roleSuggestions";
import { useI18n } from "@/i18n";
import { EmptyStateAgentPresence } from "./EmptyStateAgentPresence";
import { useCareerSurfaces } from "@/context/CareerSurfacesContext";
import styles from "./empty-state.module.css";

export function AgentChatEmptyState() {
  const { t, locale } = useI18n();
  const { freshNativeFull } = useCareerSurfaces();
  const { fillComposer, context } = useAgentChat();
  const copy = copyFor(t, locale);
  const items = context?.items ?? [];
  const job = items.find((item) => item.kind === "job");
  const resume = items.find((item) => item.kind === "resume");

  // Four static starter prompts covering Pilot/Insight/Reflect capabilities.
  // Clicking only fills the composer (D8): no /api/ai/chat request or model call.
  const suggestions = [
    suggestionsForRole("pilot", { freshNativeFull })[0],
    suggestionsForRole("insight", { freshNativeFull })[0],
    suggestionsForRole("insight", { freshNativeFull })[1],
    suggestionsForRole("reflect", { freshNativeFull })[0],
  ];

  return (
    <div
      data-testid="agent-empty-state"
      className={`${styles.container} flex min-h-0 flex-1 flex-col items-center justify-center gap-4 overflow-y-auto p-4 text-center`}
    >
      <EmptyStateAgentPresence />
      <p className="text-sm font-medium text-foreground">
        {job
          ? job.labelSnapshot
          : resume
            ? resume.labelSnapshot
            : t("agent.emptyStart")}
      </p>
      <div className="flex flex-wrap items-center justify-center gap-3 text-xs text-muted-foreground">
        {AGENT_ROLES.map((role) => (
          <span key={role} className="inline-flex items-center gap-1.5">
            <AgentRoleAvatar role={role} size={20} motion="idle" />
            <span className="font-medium text-foreground">
              {copy(AGENT_ROLE_KEYS.name[role])}
            </span>
          </span>
        ))}
      </div>
      <div className="flex flex-wrap items-center justify-center gap-2 text-xs">
        {[
          { testId: "empty-skill-career-advisor", command: "/advisor ", label: t("agent.emptySkillAdvisor") },
          { testId: "empty-skill-action-pilot", command: "/pilot ", label: t("agent.emptySkillPilot") },
          { testId: "empty-skill-interview-coach", command: "/coach ", label: t("agent.emptySkillCoach") },
        ].map((skill) => (
          <button
            key={skill.testId}
            type="button"
            data-testid={skill.testId}
            className="rounded-full border px-3 py-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
            onClick={() => fillComposer(skill.command)}
          >
            {skill.label}
          </button>
        ))}
      </div>
      <Suggestions className={`${styles.actions} w-full`}>
        {suggestions.map((item) => (
          <Suggestion
            key={item.label}
            onClick={() => fillComposer(copy(item.fill ?? item.label))}
            suggestion={copy(item.label)}
            className={styles.action}
          >
            <span>{copy(item.label)}</span>
          </Suggestion>
        ))}
      </Suggestions>
    </div>
  );
}
