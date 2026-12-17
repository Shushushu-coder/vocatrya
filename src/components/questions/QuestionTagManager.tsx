"use client";

import { useState } from "react";
import { Merge, Pencil, Plus, Settings2, Trash2 } from "lucide-react";
import { createTag, updateTag } from "@/actions/tag.actions";
import { getTagsWithQuestionCounts } from "@/actions/question.actions";
import { removeQuestionTag } from "@/actions/questionTag.actions";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/i18n";
import { toastError, toastSuccess } from "@/lib/toast";
import type { TagQuestionCount } from "./QuestionsContainer";

type Task = { tag: TagQuestionCount; mode: "rename" | "remove" | "merge" };

export function QuestionTagManager({ onChanged, onFilter }: {
  onChanged: (removed?: string, target?: string) => Promise<void>;
  onFilter: (id: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<TagQuestionCount[]>([]);
  const [query, setQuery] = useState("");
  const [task, setTask] = useState<Task>();
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const name = query.trim();
  const matches = rows.filter(row => row.label.toLowerCase().includes(name.toLowerCase()));
  const rename = task?.mode === "rename";
  const merge = task?.mode === "merge";
  const title = rename ? t("questions.renameTag") : merge ? t("questions.mergeTag") : t("questions.removeTag");

  async function load() {
    const result = await getTagsWithQuestionCounts();
    if (!result?.success) throw new Error("Failed to load tags");
    setRows([...result.data].sort((a: TagQuestionCount, b: TagQuestionCount) => b.questionCount - a.questionCount));
  }

  async function show() {
    setBusy(true);
    setQuery("");
    setTask(undefined);
    try {
      await load();
      setOpen(true);
    } catch {
      toastError(t("questions.failedToLoad"));
    } finally {
      setBusy(false);
    }
  }

  async function submit() {
    if (busy) return;
    setBusy(true);
    const source = task?.tag;
    const target = merge ? value : undefined;
    try {
      let retained = false;
      if (source && !rename) {
        const result = await removeQuestionTag({
          source: source.id, label: source.label, expectedCount: source.questionCount, target,
        });
        retained = result.retained;
      } else {
        const result = source ? await updateTag(source.id, value.trim()) : await createTag(name);
        if (!result?.success) throw new Error("Failed to save tag");
      }
      toastSuccess(retained ? t("questions.keptTag") : t("questions.tagSaved"));
      setTask(undefined);
      setQuery("");
    } catch {
      toastError(t("questions.tagFailed"));
      if (source && !rename) setOpen(false);
      setBusy(false);
      return;
    }
    try {
      await Promise.all([load(), onChanged(rename ? undefined : source?.id, target)]);
    } catch {
      setOpen(false);
      toastError(t("questions.failedToLoad"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={next => { if (!busy) setOpen(next); }}>
      <Button type="button" variant="ghost" size="sm" className="h-7 gap-1 px-2 text-xs text-muted-foreground" disabled={busy} onClick={show}>
        <Settings2 className="size-3.5" />{t("questions.manageTags")}
      </Button>
      <DialogContent className="sm:max-w-lg" onEscapeKeyDown={event => {
        if (task) {
          event.preventDefault();
          if (!busy) setTask(undefined);
        }
      }}>
        <DialogHeader>
          <DialogTitle>{task ? title : t("questions.manageTags")}</DialogTitle>
          <DialogDescription className="break-words">
            {!task ? t("questions.bankTags") : rename
              ? t("questions.renameImpact", { name: task.tag.label })
              : t("questions.tagImpact", { name: task.tag.label, count: task.tag.questionCount })}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={event => { event.preventDefault(); void submit(); }}>
          <fieldset disabled={busy} className="min-w-0 space-y-3">
            {task ? (
              <>
                {rename && <Input autoFocus required aria-label={title} value={value} onChange={event => setValue(event.target.value)} />}
                {merge && (
                  <select required aria-label={t("questions.chooseTarget")} className="h-10 w-full rounded-md border bg-background px-3 text-sm" value={value} onChange={event => setValue(event.target.value)}>
                    <option value="">{t("questions.chooseTarget")}</option>
                    {rows.filter(row => row.id !== task.tag.id).map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
                  </select>
                )}
                <div className="flex flex-wrap justify-end gap-2">
                  <Button type="button" variant="outline" onClick={() => setTask(undefined)}>{t("common.cancel")}</Button>
                  {task.mode === "remove" && task.tag.questionCount > 0 && rows.length > 1 && (
                    <Button type="button" variant="outline" onClick={() => setTask({ ...task, mode: "merge" })}>{t("questions.mergeTag")}</Button>
                  )}
                  <Button type="submit" variant={task.mode === "remove" ? "destructive" : "default"} disabled={(rename || merge) && !value.trim()}>
                    {rename ? t("common.save") : title}
                  </Button>
                </div>
              </>
            ) : (
              <>
                <div className="flex gap-2">
                  <Input autoFocus required aria-label={t("questions.tagSearch")} placeholder={t("questions.tagSearch")} value={query} onChange={event => setQuery(event.target.value)} />
                  <Button type="submit" disabled={!name || matches.some(row => row.label.toLowerCase() === name.toLowerCase())}><Plus className="size-4" />{t("questions.addTag")}</Button>
                </div>
                <div className="max-h-[50vh] divide-y overflow-y-auto">
                  {!matches.length && <p className="py-6 text-center text-sm text-muted-foreground">{t("questions.noTags")}</p>}
                  {matches.map(tag => (
                    <div key={tag.id} className="flex items-center gap-1 py-1.5">
                      <button type="button" className="flex min-w-0 flex-1 items-center gap-3 pr-3 text-sm hover:text-primary" onClick={() => { setOpen(false); onFilter(tag.id); }}>
                        <span className="truncate">{tag.label}</span>
                        <span className="ml-auto text-xs tabular-nums text-muted-foreground">{tag.questionCount}</span>
                      </button>
                      {([
                        ["rename", Pencil, t("questions.renameTag")],
                        ["merge", Merge, t("questions.mergeTag")],
                        ["remove", Trash2, t("questions.removeTag")],
                      ] as const).map(([mode, Icon, label]) => (
                        <Button key={mode} type="button" variant="ghost" size="icon" title={label} aria-label={label + " " + tag.label}
                          disabled={mode === "merge" && (!tag.questionCount || rows.length < 2)}
                          className="size-8 text-muted-foreground last:hover:text-destructive"
                          onClick={() => { setValue(mode === "rename" ? tag.label : ""); setTask({ tag, mode }); }}>
                          <Icon className="size-4" />
                        </Button>
                      ))}
                    </div>
                  ))}
                </div>
              </>
            )}
          </fieldset>
        </form>
      </DialogContent>
    </Dialog>
  );
}
