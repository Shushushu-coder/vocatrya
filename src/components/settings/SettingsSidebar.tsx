"use client";

import { Button } from "../ui/button";
import { cn } from "@/lib/utils";
import { hasTranslation, useI18n } from "@/i18n";

import { SETTINGS_SECTION_GROUPS, type SettingsSection } from "@/lib/settings/sections";

// Declared keys ship to INT-01 separately; until they land in the locale
// bundles the frozen English fallback keeps navigation labels readable.
export function useSettingsText() {
  const { t, locale } = useI18n();
  return (key: string, fallback: string) =>
    hasTranslation(locale, key) ? t(key) : fallback;
}

interface SettingsSidebarProps {
  activeSection: SettingsSection;
  onSectionChange: (section: SettingsSection) => void;
}

export default function SettingsSidebar({
  activeSection,
  onSectionChange,
}: SettingsSidebarProps) {
  const { t } = useI18n();
  const text = useSettingsText();
  return (
    <nav
      aria-label={t("settings.title")}
      className="w-full min-w-0 @md/main:w-56 @md/main:shrink-0"
      data-testid="settings-nav"
    >
      <div className="flex min-w-0 flex-col gap-4 @md/main:gap-5">
        {SETTINGS_SECTION_GROUPS.map((group) => {
          const groupLabel = text(group.labelKey, group.fallbackLabel);
          return (
            <div
              key={group.id}
              role="group"
              aria-label={groupLabel}
              className="flex min-w-0 flex-row flex-wrap items-center gap-1 @md/main:flex-col @md/main:flex-nowrap @md/main:items-stretch @md/main:gap-0.5"
            >
              <p className="w-full px-1 text-xs font-medium uppercase tracking-wide text-muted-foreground @md/main:w-auto @md/main:px-3">
                {groupLabel}
              </p>
              {group.sections.map((section) => {
                const Icon = section.icon;
                const isActive = activeSection === section.id;
                return (
                  <Button
                    key={section.id}
                    variant="ghost"
                    aria-current={isActive ? "true" : undefined}
                    className={cn(
                      "max-w-full justify-start gap-2 whitespace-nowrap rounded-none border-l-2 text-left @md/main:whitespace-normal",
                      isActive
                        ? "border-l-primary bg-muted font-medium"
                        : "border-l-transparent hover:border-l-muted-foreground/25",
                    )}
                    onClick={() => onSectionChange(section.id)}
                  >
                    <Icon className="h-4 w-4" />
                    {text(section.labelKey, section.fallbackLabel)}
                  </Button>
                );
              })}
            </div>
          );
        })}
      </div>
    </nav>
  );
}
