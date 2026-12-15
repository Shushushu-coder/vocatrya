"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Check, ListTodo, ArrowRight, ChevronUp, ChevronDown, X, Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useAgentChat } from "@/components/agent/AgentChatProvider";
import { getTodayPlan, mutateTodayPlan, undoTodayPlan } from "@/actions/todayPlan.actions";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { TODAY_PLAN_CHANGED_EVENT, type TodayPlanItemView, type TodayPlanView, type TodayPlanWriteInput } from "@/lib/todayPlan/types";

function PlanRow({ item, onWrite, editLabel, removeLabel, saveLabel, navLabel, onShift, first, last }: {
  item: TodayPlanItemView;
  onWrite: (input: TodayPlanWriteInput) => Promise<boolean>;
  editLabel: string; removeLabel: string; saveLabel: string; navLabel: string;
  onShift?: (dir: -1 | 1) => void; first: boolean; last: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(item.title);
  return <li className="group flex flex-wrap items-center gap-2 px-3 py-1.5">
    <button type="button" role="checkbox" aria-label={item.title} aria-checked={item.completed}
      onClick={() => void onWrite({ action: "toggle", selector: { itemId: item.id }, completed: !item.completed })}
      className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full border border-primary">
      {item.completed && <Check className="h-3 w-3" />}
    </button>
    {editing ? <form className="flex min-w-0 flex-1 gap-1" onSubmit={async e => {
      e.preventDefault();
      if (await onWrite({ action: "rename", selector: { itemId: item.id }, newTitle: title })) setEditing(false);
    }}><input autoFocus aria-label={editLabel} value={title} maxLength={200} onChange={e => setTitle(e.target.value)} className="min-w-0 flex-1 border" />
      <button type="submit" disabled={!title.trim()}>{saveLabel}</button></form>
      : <span title={item.title} className={cn("min-w-0 flex-1 truncate text-sm", item.completed && "text-muted-foreground line-through")}>{item.title}</span>}
    <Link href="/dashboard/tasks" aria-label={navLabel}><ArrowRight className="h-3.5 w-3.5" /></Link>
    <details className="text-xs"><summary>{editLabel}</summary><div className="flex flex-wrap items-center gap-2 py-1">
      <button type="button" aria-label={editLabel} onClick={() => { setTitle(item.title); setEditing(true); }}><Pencil className="h-3.5 w-3.5" /></button>
      {onShift && <><button type="button" aria-label="move up" disabled={first} onClick={() => onShift(-1)}><ChevronUp className="h-3.5 w-3.5" /></button>
        <button type="button" aria-label="move down" disabled={last} onClick={() => onShift(1)}><ChevronDown className="h-3.5 w-3.5" /></button></>}
      <button type="button" aria-label={removeLabel} title={removeLabel} onClick={() => void onWrite({ action: "remove", selector: { itemId: item.id } })}><X className="h-3.5 w-3.5" /></button>
    </div></details>
  </li>;
}

export function TodayPlanEntry({ variant = "ghost", className }: { variant?: "ghost" | "outline"; className?: string }) {
  const { t } = useI18n();
  const { conversationId } = useAgentChat();
  const [view, setView] = useState<TodayPlanView | null>(null);
  const [adding, setAdding] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [undo, setUndo] = useState<{ conversationId: string | null; operationId: string } | null>(null);
  const serial = useRef(0);
  const reload = useCallback(async () => {
    const request = ++serial.current;
    setLoading(true);
    try {
      const res = await getTodayPlan();
      if (request !== serial.current) return;
      if (res.success && res.data) { setView(res.data); setError(null); }
      else { setView(null); setError(res.message ?? t("todayPlan.loadFailed")); }
    } catch {
      if (request === serial.current) { setView(null); setError(t("todayPlan.loadFailed")); }
    } finally {
      if (request === serial.current) setLoading(false);
    }
  }, [t]);
  useEffect(() => {
    const requestSerial = serial;
    void reload();
    return () => { requestSerial.current++; };
  }, [conversationId, reload]);
  useEffect(() => {
    const changed = () => { void reload(); };
    const visible = () => { if (document.visibilityState === "visible") void reload(); };
    window.addEventListener(TODAY_PLAN_CHANGED_EVENT, changed);
    window.addEventListener("focus", visible);
    document.addEventListener("visibilitychange", visible);
    const timer = setInterval(visible, 60_000);
    return () => { window.removeEventListener(TODAY_PLAN_CHANGED_EVENT, changed); window.removeEventListener("focus", visible); document.removeEventListener("visibilitychange", visible); clearInterval(timer); };
  }, [reload]);
  const write = async (input: TodayPlanWriteInput) => {
    if (pendingRef.current) return false;
    pendingRef.current = true; setPending(true); setError(null);
    try {
      const res = await mutateTodayPlan({ conversationId, operationKey: crypto.randomUUID(), write: input });
      if (!res.success || res.data?.status !== "ok") {
        setError(res.message ?? t(`todayPlan.status.${res.data?.status ?? "failed"}`, { title: "" })); return false;
      }
      if (res.data.undoable) setUndo({ conversationId, operationId: res.data.operationId });
      window.dispatchEvent(new Event(TODAY_PLAN_CHANGED_EVENT));
      return true;
    } catch { setError(t("todayPlan.status.failed")); return false; }
    finally { pendingRef.current = false; setPending(false); }
  };
  const section = (label: string, items: TodayPlanItemView[], target?: "today" | "tomorrow") => items.length > 0 && <section className="border-t py-1" key={label}>
    <h3 className="px-3 text-xs text-muted-foreground">{label}</h3><ul>{items.map((item, index) => <div key={item.id}>
      <PlanRow item={item} onWrite={write} editLabel={t("todayPlan.edit")} removeLabel={t("todayPlan.remove")} saveLabel={t("todayPlan.save")} navLabel={t("todayPlan.openTask")} first={index === 0} last={index === items.length - 1}
        onShift={target ? dir => { const ids = items.map(i => i.id); [ids[index], ids[index + dir]] = [ids[index + dir], ids[index]]; void write({ action: "reorder", target, itemIds: ids }); } : undefined} />
      <div className="flex gap-3 px-10 text-xs">
        <button type="button" disabled={pending || item.plannedOn === view?.today} onClick={() => void write({ action: "move", selector: { itemId: item.id }, target: "today" })}>{t("todayPlan.moveToday")}</button>
        <button type="button" disabled={pending || item.plannedOn === view?.tomorrow} onClick={() => void write({ action: "move", selector: { itemId: item.id }, target: "tomorrow" })}>{t("todayPlan.moveTomorrow")}</button>
      </div>
    </div>)}</ul>
  </section>;
  const hasItems = view
    ? view.buckets.overdue.length +
        view.buckets.today.length +
        view.buckets.tomorrow.length +
        view.buckets.later.length +
        view.buckets.history.length >
      0
    : false;
  return <Popover onOpenChange={open => { if (open) void reload(); }}>
    <PopoverTrigger asChild><Button variant={variant} size="icon" className={cn("relative", className)} aria-label={t("todayPlan.triggerLabel")} title={t("todayPlan.triggerTooltip")}>
      <ListTodo className="h-4 w-4" />{view && view.buckets.today.length > 0 && <span className="absolute -right-1 -top-1 rounded-full bg-primary px-1 text-[10px] text-primary-foreground">{view.buckets.today.filter(i => i.completed).length}/{view.buckets.today.length}</span>}
    </Button></PopoverTrigger>
    <PopoverContent align="end" className="w-80 max-w-[calc(100vw-1rem)] p-0">
      <div className="max-h-96 overflow-y-auto">
        <div className="border-b bg-muted/30 px-3 py-2" data-testid="today-plan-header">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-foreground">{t("todayPlan.title")}</span>
            {view?.today && <span className="text-xs tabular-nums text-muted-foreground">{view.today}</span>}
          </div>
          <p className="mt-0.5 text-[11px] text-muted-foreground">{t("todayPlan.accountScope")}</p>
        </div>
        {loading && <p role="status" className="px-3 py-2 text-xs text-muted-foreground">{t("todayPlan.loading")}</p>}
        {error && <div role="alert" className="px-3 py-2 text-sm text-destructive">{error}<button type="button" className="ml-2 underline" onClick={() => void reload()}>{t("todayPlan.retry")}</button></div>}
        {view && !loading && !error && !hasItems && (
          <p className="px-3 py-3 text-xs text-muted-foreground" data-testid="today-plan-empty">
            {t("todayPlan.empty")}
          </p>
        )}
        {view && <>{section(t("todayPlan.overdue"), view.buckets.overdue)}{section(t("todayPlan.today"), view.buckets.today, "today")}{section(t("todayPlan.tomorrow"), view.buckets.tomorrow, "tomorrow")}{section(t("todayPlan.later"), view.buckets.later)}{section(t("todayPlan.history"), view.buckets.history)}</>}
        <form className="flex gap-2 border-t px-3 py-2" onSubmit={async e => {
          e.preventDefault(); const title = adding.trim(); if (!title) return;
          if (await write({ action: "add", titles: [title], target: "today" })) { setAdding(value => value.trim() === title ? "" : value); }
        }}>
          <input aria-label={t("todayPlan.addPlaceholder")} placeholder={t("todayPlan.addPlaceholder")} value={adding} maxLength={200} onChange={e => setAdding(e.target.value)} className="min-w-0 flex-1 bg-transparent text-sm" />
          <button type="submit" disabled={pending || !adding.trim()}>{t("todayPlan.add")}</button>
        </form>
        {undo && <button type="button" className="px-3 py-2 text-xs" disabled={pending} onClick={async () => {
          const res = await undoTodayPlan(undo);
          if (res.success && res.data?.status === "ok") { setUndo(null); await reload(); if (res.data.skipped.length) setError(t("todayPlan.undoSkipped")); }
          else setError(t("todayPlan.status.failed"));
        }}>{t("todayPlan.undo")}</button>}
      </div>
    </PopoverContent>
  </Popover>;
}
