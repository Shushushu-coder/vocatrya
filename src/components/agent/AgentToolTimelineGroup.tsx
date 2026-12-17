"use client";

import { useEffect, useState, type ReactNode } from "react";
import {
  CheckCircle2Icon,
  ChevronDownIcon,
  CircleAlertIcon,
  Loader2,
  ShieldAlert,
  WrenchIcon,
} from "lucide-react";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

export type AgentToolTimelineItem = {
  key: string;
  label: string;
  state: "running" | "completed" | "failed" | "attention" | "approval" | "denied" | "stopped";
  /** Exact durable-proposal derived label. When present it replaces the broad
   * trace-state label so the row cannot disagree with the detail card. */
  statusLabel?: string | null;
  inputSummary?: string | null;
  resultSummary?: string | null;
  durationMs?: number | null;
};

function statusIcon(state: AgentToolTimelineItem["state"]) {
  switch (state) {
    case "running":
      return <Loader2 className="size-3.5 animate-spin" aria-hidden />;
    case "completed":
      return <CheckCircle2Icon className="size-3.5" aria-hidden />;
    case "failed":
      return <CircleAlertIcon className="size-3.5" aria-hidden />;
    case "attention":
      return <ShieldAlert className="size-3.5" aria-hidden />;
    case "approval":
      return <ShieldAlert className="size-3.5" aria-hidden />;
    case "denied":
      return <CircleAlertIcon className="size-3.5" aria-hidden />;
    case "stopped":
      return <CircleAlertIcon className="size-3.5 text-muted-foreground" aria-hidden />;
  }
}

function formatDuration(ms: number | null | undefined): string | null {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return null;
  return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
}

/** Compact ordered trace for one adjacent run of tool events. Rich output and
 * approval details stay available, but finished actions collapse to one calm
 * line instead of leaving a wall of cards in the transcript. */
export function AgentToolTimelineGroup({
  items,
  children,
}: {
  items: AgentToolTimelineItem[];
  children: ReactNode;
}) {
  const { t } = useI18n();
  const active = items.some((item) => item.state === "running" || item.state === "approval");
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const open = expanded ?? active;

  useEffect(() => {
    if (!active) setExpanded(null);
  }, [active]);

  if (items.length === 0) return null;

  const failed = items.some((item) => item.state === "failed");
  const attention = items.some((item) => item.state === "attention");
  const stopped = items.some((item) => item.state === "stopped");
  const denied = items.some((item) => item.state === "denied");
  const completedCount = items.filter((item) => item.state === "completed").length;
  const collapsedLabel =
    items.length === 1
      ? items[0].label
      : t("agent.toolTraceCollapsed", {
          count: items.length,
          completed: completedCount,
        });

  return (
    <section
      data-testid="agent-tool-trace"
      data-state={active ? "active" : failed ? "failed" : attention ? "attention" : stopped ? "stopped" : denied ? "denied" : "completed"}
      className="overflow-hidden rounded-md border bg-muted/15 text-xs"
    >
      <button
        type="button"
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-2.5 py-2 text-left text-muted-foreground hover:bg-muted/30"
        onClick={() => setExpanded(!open)}
      >
        <WrenchIcon className="size-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">
          {collapsedLabel}
        </span>
        <span className="shrink-0">
          {active
            ? items.length === 1 && items[0].statusLabel
              ? items[0].statusLabel
              : t("agent.toolTraceRunning")
            : failed
              ? items.length === 1 && items[0].statusLabel
                ? items[0].statusLabel
                : t("agent.toolTraceFailed")
              : attention
                ? items.length === 1 && items[0].statusLabel
                  ? items[0].statusLabel
                  : t("agent.toolTraceAttention")
                : stopped
                  ? items.length === 1 && items[0].statusLabel
                    ? items[0].statusLabel
                    : t("agent.toolTraceStopped")
                  : denied
                    ? items.length === 1 && items[0].statusLabel
                      ? items[0].statusLabel
                      : t("agent.toolTraceDenied")
                    : items.length === 1
                      ? items[0].statusLabel ?? t("agent.toolTraceDone")
                      : t("agent.toolTraceDoneCount", { count: items.length })}
        </span>
        <ChevronDownIcon
          className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-180")}
          aria-hidden
        />
      </button>

      {open ? (
        <div className="border-t px-2.5 py-2">
          <ol className="space-y-1.5" data-testid="agent-tool-trace-items">
            {items.map((item) => {
              const duration = formatDuration(item.durationMs);
              return (
                <li key={item.key} className="min-w-0">
                  <div className="flex items-center gap-1.5 text-foreground">
                    {statusIcon(item.state)}
                    <span className="min-w-0 flex-1 truncate font-medium">{item.label}</span>
                    <span className="shrink-0 text-muted-foreground">
                      {item.statusLabel ?? t(`agent.toolState.${item.state}`)}
                      {duration ? ` · ${duration}` : ""}
                    </span>
                  </div>
                  {item.inputSummary ? (
                    <p className="mt-0.5 truncate pl-5 text-muted-foreground">
                      {item.inputSummary}
                    </p>
                  ) : null}
                  {item.resultSummary ? (
                    <p className="mt-0.5 line-clamp-2 whitespace-pre-wrap pl-5 text-muted-foreground">
                      {item.resultSummary}
                    </p>
                  ) : null}
                </li>
              );
            })}
          </ol>
          <div className="mt-2 space-y-2 border-t pt-2">{children}</div>
        </div>
      ) : null}
    </section>
  );
}
