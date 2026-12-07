"use client";

import { useEffect } from "react";
import { emitPatrolBadgeRefresh } from "./PatrolNavBadge";

const ACTIVE_STATUSES = new Set(["RUNNING", "CANCELLING"]);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function readRun() {
  const response = await fetch("/api/patrol/run", { cache: "no-store" });
  if (!response.ok) return null;
  const body = await response.json();
  return body.run ?? null;
}

export default function PatrolAutoCheckTrigger() {
  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const response = await fetch("/api/patrol/auto-check", { method: "POST" });
          if (!response.ok) return;
          const body = await response.json();
          let run = body.run ?? null;
          while (!cancelled && run && ACTIVE_STATUSES.has(run.status)) {
            await sleep(2_500);
            run = await readRun();
          }
          if (!cancelled) emitPatrolBadgeRefresh();
        } catch {
          // Startup patrol is silent by design.
        }
      })();
    }, 3_000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, []);

  return null;
}
