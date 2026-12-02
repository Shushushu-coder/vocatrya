"use client";

import { ArrowUpRight, Download, Sparkles } from "lucide-react";
import { useI18n } from "@/i18n";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { useAgentChat } from "@/components/agent/AgentChatProvider";
import { BUILT_IN_SKILLS } from "@/lib/agent/skills/registry";
import { useToolbarSkills } from "@/lib/agent/skills/preferences";

export default function SkillsPanel() {
  const { t } = useI18n();
  const { open, openSkill } = useAgentChat();
  const { isEnabled, setEnabled } = useToolbarSkills();

  return (
    <div className="grid gap-4">
      <div
        data-testid="extensions-skills-list"
        className="grid grid-cols-1 gap-4 @md/main:grid-cols-2 @3xl/main:grid-cols-3"
      >
        {BUILT_IN_SKILLS.map((skill) => {
          const base = `extensions.skills.items.${skill.i18nKey}`;
          const name = t(`${base}.name`);
          const enabled = isEnabled(skill.id);
          return (
            <Card
              key={skill.id}
              data-testid={`extensions-skill-${skill.i18nKey}`}
              className="h-full"
            >
              <CardContent className="flex h-full flex-col gap-3 px-4 py-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-2 pt-0.5">
                    <Sparkles className="h-4 w-4 shrink-0 text-muted-foreground" />
                    <h2 className="text-sm font-semibold">{name}</h2>
                  </div>
                  <Switch
                    checked={enabled}
                    onCheckedChange={(checked) => setEnabled(skill.id, checked)}
                    aria-label={t("extensions.skills.toolbarToggleLabel", {
                      name,
                    })}
                    data-testid={`extensions-skill-${skill.i18nKey}-toggle`}
                  />
                </div>
                <p className="text-xs text-muted-foreground">
                  {t(`${base}.description`)}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge
                    variant="secondary"
                    className="w-fit"
                    data-testid={`extensions-skill-${skill.i18nKey}-status`}
                  >
                    {t(`extensions.skills.modes.${skill.mode}`)}
                  </Badge>
                  <span
                    className="text-xs text-muted-foreground"
                    data-testid={`extensions-skill-${skill.i18nKey}-toolbar-state`}
                  >
                    {enabled
                      ? t("extensions.skills.toolbarOn")
                      : t("extensions.skills.toolbarOff")}
                  </span>
                </div>
                <div className="mt-auto pt-1">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      if (openSkill) openSkill(skill.id);
                      else open();
                    }}
                    data-testid={`extensions-skill-${skill.i18nKey}-cta`}
                  >
                    {t("extensions.skills.openInChat")}
                    <ArrowUpRight className="ml-1 h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                </div>
              </CardContent>
            </Card>
          );
        })}
      </div>
      <Card data-testid="extensions-skill-import" className="max-w-xl">
        <CardContent className="flex flex-col gap-3 px-4 py-4">
          <div className="flex items-center gap-2">
            <Download className="h-4 w-4 shrink-0 text-muted-foreground" />
            <h2 className="text-sm font-semibold">
              {t("extensions.skills.import.name")}
            </h2>
            <Badge variant="outline">
              {t("extensions.skills.import.comingSoon")}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            {t("extensions.skills.import.note")}
          </p>
          <div>
            <Button
              type="button"
              disabled
              data-testid="extensions-skill-import-cta"
            >
              {t("extensions.skills.import.cta")}
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
