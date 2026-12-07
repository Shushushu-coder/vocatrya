"use client";

import { useCallback, useEffect, useState } from "react";
import { cn } from "@/lib/utils";

export const PATROL_BADGE_REFRESH_EVENT = "vocatrya:patrol-badge-refresh";

export function emitPatrolBadgeRefresh(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(PATROL_BADGE_REFRESH_EVENT));
  }
}

export function formatPatrolUnreadCount(count: number): string {
  return count > 99 ? "99+" : String(count);
}

export function usePatrolUnreadCount(): number {
  const [count, setCount] = useState(0);
  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/patrol/unread-count", { cache: "no-store" });
      if (!response.ok) return;
      const body = await response.json();
      if (typeof body.count === "number") setCount(body.count);
    } catch {
      // Navigation badges are non-blocking.
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const safeLoad = async () => {
      if (!cancelled) await load();
    };
    void safeLoad();
    const onRefresh = () => void safeLoad();
    window.addEventListener(PATROL_BADGE_REFRESH_EVENT, onRefresh);
    const interval = window.setInterval(onRefresh, 30_000);
    return () => {
      cancelled = true;
      window.removeEventListener(PATROL_BADGE_REFRESH_EVENT, onRefresh);
      window.clearInterval(interval);
    };
  }, [load]);

  return count;
}

export function PatrolCountBadge({
  count,
  collapsed = false,
  className,
}: {
  count: number;
  collapsed?: boolean;
  className?: string;
}) {
  if (!count) return null;
  return (
    <span
      data-testid={collapsed ? "patrol-nav-badge-collapsed" : "patrol-nav-badge"}
      className={cn(
        "inline-flex min-w-5 items-center justify-center rounded-full bg-destructive px-1.5 py-0.5 text-[10px] font-semibold leading-none text-destructive-foreground",
        collapsed && "absolute -right-0.5 -top-0.5 min-w-4 px-1 text-[9px]",
        className,
      )}
    >
      {formatPatrolUnreadCount(count)}
    </span>
  );
}
