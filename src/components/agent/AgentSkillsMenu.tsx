"use client";

import { useState } from "react";
import Link from "next/link";
import { Settings2, Sparkles } from "lucide-react";
import { useAgentChat } from "@/components/agent/AgentChatProvider";
import { PromptInputButton } from "@/components/ai-elements/prompt-input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useI18n } from "@/i18n";
import { useToolbarSkills } from "@/lib/agent/skills/preferences";
import { RESUME_EVIDENCE_SKILL_ID } from "@/lib/agent/skills/resumeEvidence/contract";

export function AgentSkillsMenu({
  compact = false,
  onMountSkill,
}: {
  compact?: boolean;
  onMountSkill?: (skillId: string) => void;
}) {
  const { t } = useI18n();
  const { openSkill } = useAgentChat();
  const { enabledSkills } = useToolbarSkills();
  const [open, setOpen] = useState(false);

  if (enabledSkills.length === 0) return null;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <PromptInputButton
          aria-label={t("agent.skillsMenuLabel")}
          data-testid="agent-skills-menu"
        >
          <Sparkles className="size-4" />
          {compact ? null : <span>{t("agent.skillsMenuLabel")}</span>}
        </PromptInputButton>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="w-72 p-2">
        <div className="space-y-1">
          <p className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
            {t("agent.skillsMenuTitle")}
          </p>
          {enabledSkills.map((skill) => {
            const base = `extensions.skills.items.${skill.i18nKey}`;
            const testId =
              skill.id === RESUME_EVIDENCE_SKILL_ID
                ? "resume-evidence-entry"
                : `agent-skill-${skill.i18nKey}`;
            return (
              <button
                key={skill.id}
                type="button"
                data-testid={testId}
                className="flex w-full flex-col gap-0.5 rounded-sm px-2 py-1.5 text-left hover:bg-muted"
                onClick={() => {
                  setOpen(false);
                  if (skill.declarative?.mode === "inline") {
                    onMountSkill?.(skill.id);
                  } else {
                    openSkill?.(skill.id);
                  }
                }}
              >
                <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                  <Sparkles className="size-3.5 shrink-0 text-muted-foreground" />
                  {t(`${base}.name`)}
                </span>
                <span className="line-clamp-2 pl-5 text-xs text-muted-foreground">
                  {t(`${base}.description`)}
                </span>
              </button>
            );
          })}
          <div className="border-t pt-1">
            <Link
              href="/dashboard/extensions?tab=skills"
              data-testid="agent-skills-manage-link"
              className="flex w-full items-center gap-1.5 rounded-sm px-2 py-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
              onClick={() => setOpen(false)}
            >
              <Settings2 className="size-3.5 shrink-0" />
              {t("agent.skillsManage")}
            </Link>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
