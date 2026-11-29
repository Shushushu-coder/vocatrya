"use client";

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type { AgentRole } from "@/lib/agent/agentRoles";
import {
  DEFAULT_COMPANION_APPEARANCE,
  normalizeCompanionAppearance,
  type CompanionAppearanceSettings,
  type CompanionRoleStyle,
} from "@/lib/appearance/companions";

interface CompanionAppearanceContextValue {
  appearance: CompanionAppearanceSettings;
  setAppearance: (next: CompanionAppearanceSettings) => void;
  getRoleStyle: (role: AgentRole) => CompanionRoleStyle;
}

const CompanionAppearanceContext =
  createContext<CompanionAppearanceContextValue | null>(null);

export function CompanionAppearanceProvider({
  initialAppearance,
  children,
}: {
  initialAppearance?: CompanionAppearanceSettings;
  children: ReactNode;
}) {
  const [appearance, setAppearanceState] =
    useState<CompanionAppearanceSettings>(() =>
      normalizeCompanionAppearance(initialAppearance),
    );

  const setAppearance = useCallback((next: CompanionAppearanceSettings) => {
    setAppearanceState(normalizeCompanionAppearance(next));
  }, []);

  const getRoleStyle = useCallback(
    (role: AgentRole) => appearance[role],
    [appearance],
  );

  const value = useMemo(
    () => ({ appearance, setAppearance, getRoleStyle }),
    [appearance, setAppearance, getRoleStyle],
  );

  return (
    <CompanionAppearanceContext.Provider value={value}>
      {children}
    </CompanionAppearanceContext.Provider>
  );
}

export function useCompanionAppearance(): CompanionAppearanceContextValue {
  const ctx = useContext(CompanionAppearanceContext);
  if (ctx) return ctx;
  return {
    appearance: DEFAULT_COMPANION_APPEARANCE,
    setAppearance: () => {},
    getRoleStyle: (role) => DEFAULT_COMPANION_APPEARANCE[role],
  };
}
