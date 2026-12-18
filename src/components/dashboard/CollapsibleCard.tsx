"use client";

import type { ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { usePersistentToggle } from "./usePersistentToggle";

// Overview card whose body folds into a one-line summary. The collapsed
// state is a per-card local preference.
export default function CollapsibleCard({
  storageKey,
  title,
  summary,
  action,
  testId,
  contentClassName,
  children,
}: {
  storageKey: string;
  title: ReactNode;
  /** Shown next to the title while collapsed. */
  summary?: ReactNode;
  /** Optional header control (e.g. a link), always visible. */
  action?: ReactNode;
  testId?: string;
  contentClassName?: string;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const [collapsed, setCollapsed] = usePersistentToggle(
    `vocatrya.dashboard.collapsed.${storageKey}`,
    false,
  );
  const bodyId = `${storageKey}-body`;

  return (
    <Card data-testid={testId} data-collapsed={collapsed ? "true" : "false"}>
      <CardHeader className={cn("flex-row items-center gap-2 space-y-0", collapsed ? "py-3" : "pb-2")}>
        <button
          type="button"
          aria-expanded={!collapsed}
          aria-controls={bodyId}
          aria-label={collapsed ? t("dashboard.expandCard") : t("dashboard.collapseCard")}
          onClick={() => setCollapsed(!collapsed)}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-md text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        >
          <CardTitle className="shrink-0 text-base text-foreground">{title}</CardTitle>
          {collapsed && summary ? (
            <span className="min-w-0 truncate text-xs text-muted-foreground">{summary}</span>
          ) : null}
          <ChevronDown
            className={cn(
              "ml-auto h-4 w-4 shrink-0 text-muted-foreground transition-transform",
              collapsed && "-rotate-90",
            )}
          />
        </button>
        {action}
      </CardHeader>
      {collapsed ? null : (
        <CardContent id={bodyId} className={contentClassName}>
          {children}
        </CardContent>
      )}
    </Card>
  );
}
