"use client";

import { Suggestion, Suggestions } from "@/components/ai-elements/suggestion";
import { useAgentChat } from "@/components/agent/AgentChatProvider";
import { copyFor } from "@/lib/agent/roleCopy";
import { suggestionsForRole } from "@/lib/agent/roleSuggestions";
import { useToolbarSkills } from "@/lib/agent/skills/preferences";
import { useI18n } from "@/i18n";
import { EmptyStateAgentPresence } from "./EmptyStateAgentPresence";
import { useCareerSurfaces } from "@/context/CareerSurfacesContext";
import styles from "./empty-state.module.css";

export function AgentChatEmptyState() {
  const { t, locale } = useI18n();
  const { freshNativeFull } = useCareerSurfaces();
  const { fillComposer, openSkill, context } = useAgentChat();
  const { enabledSkills } = useToolbarSkills();
  const copy = copyFor(t, locale);
  const items = context?.items ?? [];
  const job = items.find((item) => item.kind === "job");
  const resume = items.find((item) => item.kind === "resume");

  // Four static starter prompts spanning Voca's unified prepare/act/review
  // capabilities. Clicking only fills the composer (D8): no /api/ai/chat request or model call.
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
      <div className="flex flex-col items-center gap-1 text-xs text-muted-foreground">
        <span className="text-sm font-semibold text-foreground">{t("agent.vocaName")}</span>
        <span>{t("agent.emptyVocaTagline")}</span>
      </div>
      {enabledSkills.length > 0 ? (
        <div className="flex flex-wrap items-center justify-center gap-2 text-xs">
          {enabledSkills.map((skill) => (
            <button
              key={skill.id}
              type="button"
              data-testid={`empty-skill-${skill.id}`}
              className="rounded-full border px-3 py-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
              onClick={() => {
                if (skill.declarative?.mode === "inline") {
                  fillComposer(`${skill.slashCommand} `);
                } else {
                  openSkill?.(skill.id);
                }
              }}
            >
              {t(`extensions.skills.items.${skill.i18nKey}.name`)}
            </button>
          ))}
        </div>
      ) : null}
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
