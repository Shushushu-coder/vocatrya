import type { DeckThemeId } from "./schema";

export type DeckTheme = {
  id: DeckThemeId;
  colors: {
    pageBackground: string;
    title: string;
    text: string;
    muted: string;
    faint: string;
    accent: string;
    accentSoft: string;
    accentText: string;
    panel: string;
    panelBorder: string;
    nodeFill: string;
    nodeBorder: string;
    nodeText: string;
    milestoneFill: string;
    headerFill: string;
    headerText: string;
    laneFill: string;
    laneText: string;
    conditionFill: string;
    line: string;
    before: string;
    rootCause: string;
    after: string;
  };
  fonts: {
    presentation: string;
    pdf: string;
  };
  canvas: {
    width: number;
    height: number;
    marginX: number;
    marginY: number;
    titleY: number;
    titleHeight: number;
    contentY: number;
    contentHeight: number;
    footerY: number;
  };
};

const presentationFont = 'Microsoft YaHei, "Segoe UI", Arial, sans-serif';

const baseCanvas = {
  width: 1280,
  height: 720,
  marginX: 44,
  marginY: 34,
  titleY: 30,
  titleHeight: 66,
  contentY: 112,
  contentHeight: 552,
  footerY: 680,
} as const;

function theme(id: DeckThemeId, colors: DeckTheme["colors"]): DeckTheme {
  return {
    id,
    colors,
    fonts: {
      presentation: presentationFont,
      pdf: "VocatryaHan",
    },
    canvas: baseCanvas,
  };
}

export const DECK_THEMES: Record<DeckThemeId, DeckTheme> = {
  "slate-navy": theme("slate-navy", {
    pageBackground: "#F8FAFC",
    title: "#0F172A",
    text: "#1E293B",
    muted: "#475569",
    faint: "#CBD5E1",
    accent: "#1D4ED8",
    accentSoft: "#DBEAFE",
    accentText: "#FFFFFF",
    panel: "#FFFFFF",
    panelBorder: "#CBD5E1",
    nodeFill: "#FFFFFF",
    nodeBorder: "#94A3B8",
    nodeText: "#0F172A",
    milestoneFill: "#1D4ED8",
    headerFill: "#172554",
    headerText: "#FFFFFF",
    laneFill: "#E2E8F0",
    laneText: "#334155",
    conditionFill: "#DBEAFE",
    line: "#64748B",
    before: "#B45309",
    rootCause: "#B91C1C",
    after: "#047857",
  }),
  "minimal-ink": theme("minimal-ink", {
    pageBackground: "#FFFFFF",
    title: "#111827",
    text: "#1F2937",
    muted: "#4B5563",
    faint: "#D1D5DB",
    accent: "#111827",
    accentSoft: "#F3F4F6",
    accentText: "#FFFFFF",
    panel: "#FFFFFF",
    panelBorder: "#9CA3AF",
    nodeFill: "#FFFFFF",
    nodeBorder: "#374151",
    nodeText: "#111827",
    milestoneFill: "#111827",
    headerFill: "#111827",
    headerText: "#FFFFFF",
    laneFill: "#F3F4F6",
    laneText: "#374151",
    conditionFill: "#F3F4F6",
    line: "#4B5563",
    before: "#6B7280",
    rootCause: "#374151",
    after: "#111827",
  }),
  "teal-ops": theme("teal-ops", {
    pageBackground: "#F0FDFA",
    title: "#134E4A",
    text: "#115E59",
    muted: "#0F766E",
    faint: "#99F6E4",
    accent: "#0D9488",
    accentSoft: "#CCFBF1",
    accentText: "#FFFFFF",
    panel: "#FFFFFF",
    panelBorder: "#5EEAD4",
    nodeFill: "#FFFFFF",
    nodeBorder: "#14B8A6",
    nodeText: "#134E4A",
    milestoneFill: "#0F766E",
    headerFill: "#115E59",
    headerText: "#FFFFFF",
    laneFill: "#CCFBF1",
    laneText: "#115E59",
    conditionFill: "#99F6E4",
    line: "#0F766E",
    before: "#B45309",
    rootCause: "#BE123C",
    after: "#047857",
  }),
  "amber-retro": theme("amber-retro", {
    pageBackground: "#FFFBEB",
    title: "#451A03",
    text: "#78350F",
    muted: "#92400E",
    faint: "#FCD34D",
    accent: "#D97706",
    accentSoft: "#FEF3C7",
    accentText: "#FFFFFF",
    panel: "#FFFFFF",
    panelBorder: "#FBBF24",
    nodeFill: "#FFFFFF",
    nodeBorder: "#D97706",
    nodeText: "#451A03",
    milestoneFill: "#B45309",
    headerFill: "#78350F",
    headerText: "#FFFFFF",
    laneFill: "#FEF3C7",
    laneText: "#78350F",
    conditionFill: "#FDE68A",
    line: "#92400E",
    before: "#B45309",
    rootCause: "#B91C1C",
    after: "#047857",
  }),
};

export function getDeckTheme(themeId: string | null | undefined): DeckTheme {
  return DECK_THEMES[(themeId as DeckThemeId) || "slate-navy"] ?? DECK_THEMES["slate-navy"];
}

export function pptHex(cssColor: string): string {
  return cssColor.replace("#", "").toUpperCase();
}
