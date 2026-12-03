"use client";

import { useEffect, useMemo, useState } from "react";
import { BrainIcon, ChevronDownIcon, Loader2 } from "lucide-react";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

type ReasoningTiming = {
  startedAtMs?: number;
  endedAtMs?: number;
  durationMs?: number;
};

function readTiming(providerMetadata: unknown): ReasoningTiming {
  if (
    !providerMetadata ||
    typeof providerMetadata !== "object" ||
    !("vocatrya" in providerMetadata)
  ) {
    return {};
  }
  const raw = (providerMetadata as { vocatrya?: unknown }).vocatrya;
  if (!raw || typeof raw !== "object") return {};
  const value = raw as Record<string, unknown>;
  return {
    startedAtMs: typeof value.startedAtMs === "number" ? value.startedAtMs : undefined,
    endedAtMs: typeof value.endedAtMs === "number" ? value.endedAtMs : undefined,
    durationMs: typeof value.durationMs === "number" ? value.durationMs : undefined,
  };
}

function seconds(ms: number): string {
  return (Math.max(0, ms) / 1000).toFixed(1);
}

/**
 * Controlled transparency shell for provider reasoning. The provider's raw
 * reasoning text is intentionally never rendered: the capsule exposes only
 * action-level state and elapsed time, with technical timing behind a toggle.
 */
export function AgentReasoningCard({
  part,
  stopped = false,
}: {
  part: {
    state?: string;
    providerMetadata?: unknown;
  };
  stopped?: boolean;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const timing = useMemo(() => readTiming(part.providerMetadata), [part.providerMetadata]);
  const running = part.state === "streaming" && !stopped;

  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 100);
    return () => window.clearInterval(timer);
  }, [running]);

  const durationMs =
    timing.durationMs ??
    (timing.startedAtMs
      ? Math.max(0, (running ? now : (timing.endedAtMs ?? now)) - timing.startedAtMs)
      : undefined);
  const durationLabel = durationMs !== undefined ? seconds(durationMs) : null;

  return (
    <div
      data-testid="agent-reasoning-card"
      data-state={running ? "running" : "completed"}
      className="w-fit max-w-full rounded-full border bg-muted/25 px-2.5 py-1 text-xs text-muted-foreground"
    >
      <button
        type="button"
        aria-expanded={expanded}
        className="flex items-center gap-1.5 whitespace-nowrap"
        onClick={() => setExpanded((value) => !value)}
      >
        {running ? (
          <Loader2 className="size-3 animate-spin" aria-hidden />
        ) : (
          <BrainIcon className="size-3" aria-hidden />
        )}
        <span>
          {running
            ? durationLabel
              ? t("agent.reasoningRunning", { seconds: durationLabel })
              : t("agent.reasoningRunningNoTime")
            : durationLabel
              ? t("agent.reasoningDone", { seconds: durationLabel })
              : t("agent.reasoningDoneNoTime")}
        </span>
        <ChevronDownIcon
          className={cn("size-3 transition-transform", expanded && "rotate-180")}
          aria-hidden
        />
      </button>
      {expanded ? (
        <div className="mt-1 max-w-md whitespace-normal border-t pt-1 leading-relaxed">
          <p>{t("agent.reasoningProtected")}</p>
          {timing.startedAtMs ? (
            <p className="mt-0.5 opacity-80">
              {t("agent.reasoningTechnical", {
                seconds: durationLabel ?? "0.0",
              })}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
