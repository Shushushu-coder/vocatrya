import {
  Archive,
  Bell,
  Bot,
  Brain,
  CreditCard,
  Database,
  Library,
  Info,
  Keyboard,
  Palette,
  Settings2,
  SlidersHorizontal,
  TextCursorInput,
  Volume2,
} from "lucide-react";

// The settings host mounts the panel for each stable section id.
export type SettingsSection =
  | "general"
  | "memory"
  | "notifications"
  | "appearance"
  | "ai-services"
  | "ai-assignments"
  | "subscription"
  | "shortcuts"
  | "audio"
  | "input"
  | "dictionary"
  | "data-privacy"
  | "archive-data"
  | "about";

export interface SettingsSectionMeta {
  id: SettingsSection;
  /** i18n key owned by INT-01; declared by this package, landed separately. */
  labelKey: string;
  /** Shown while the declared key is absent from the locale bundles. */
  fallbackLabel: string;
  icon: typeof Bot;
}

export interface SettingsSectionGroup {
  id: "preferences" | "ai" | "devices" | "career" | "data-support";
  labelKey: string;
  fallbackLabel: string;
  sections: readonly SettingsSectionMeta[];
}

export const SETTINGS_SECTION_GROUPS: readonly SettingsSectionGroup[] = [
  {
    id: "preferences",
    labelKey: "settings.groups.preferences",
    fallbackLabel: "Preferences",
    sections: [
      { id: "general", labelKey: "settings.general", fallbackLabel: "General", icon: Settings2 },
      { id: "memory", labelKey: "settings.sections.memory", fallbackLabel: "Memory", icon: Brain },
      { id: "notifications", labelKey: "settings.sections.notifications", fallbackLabel: "Notifications", icon: Bell },
      { id: "appearance", labelKey: "settings.appearance", fallbackLabel: "Appearance", icon: Palette },
    ],
  },
  {
    id: "ai",
    labelKey: "settings.ai",
    fallbackLabel: "AI",
    sections: [
      { id: "ai-services", labelKey: "settings.sections.aiServices", fallbackLabel: "AI Services", icon: Bot },
      { id: "ai-assignments", labelKey: "settings.sections.aiAssignments", fallbackLabel: "AI Assignments", icon: SlidersHorizontal },
      { id: "subscription", labelKey: "settings.sections.subscription", fallbackLabel: "Subscription", icon: CreditCard },
    ],
  },
  {
    id: "devices",
    labelKey: "settings.groups.devices",
    fallbackLabel: "Devices & Input",
    sections: [
      { id: "shortcuts", labelKey: "settings.sections.shortcuts", fallbackLabel: "Shortcuts", icon: Keyboard },
      { id: "audio", labelKey: "settings.sections.audio", fallbackLabel: "Audio", icon: Volume2 },
      { id: "input", labelKey: "inputPrefs.navLabel", fallbackLabel: "Input Preferences", icon: TextCursorInput },
    ],
  },
  {
    id: "career",
    labelKey: "settings.groups.career",
    fallbackLabel: "Career Management",
    sections: [
      { id: "dictionary", labelKey: "settings.sections.bulkEdit", fallbackLabel: "Bulk Edit", icon: Library },
    ],
  },
  {
    id: "data-support",
    labelKey: "settings.groups.dataSupport",
    fallbackLabel: "Data & Support",
    sections: [
      { id: "data-privacy", labelKey: "settings.sections.dataPrivacy", fallbackLabel: "Data & Privacy", icon: Database },
      { id: "archive-data", labelKey: "settings.sections.archiveData", fallbackLabel: "Archived Data", icon: Archive },
      { id: "about", labelKey: "settings.sections.about", fallbackLabel: "About", icon: Info },
    ],
  },
];

export const SETTINGS_SECTIONS: readonly SettingsSectionMeta[] =
  SETTINGS_SECTION_GROUPS.flatMap((group) => group.sections);

export function isSettingsSection(
  value: string | null | undefined,
): value is SettingsSection {
  return SETTINGS_SECTIONS.some((section) => section.id === value);
}
