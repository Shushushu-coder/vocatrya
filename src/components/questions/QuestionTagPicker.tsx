"use client";

import { useState } from "react";
import { Check, Plus } from "lucide-react";
import { saveQuestionTags } from "@/actions/questionTag.actions";
import { createTag } from "@/actions/tag.actions";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useI18n } from "@/i18n";
import { APP_CONSTANTS } from "@/lib/constants";
import { toastError } from "@/lib/toast";
import type { Tag } from "@/models/job.model";
import type { Question } from "@/models/question.model";

export type TagEditor = {
  tags: Tag[];
  onSaved: (fresh?: Question) => Promise<void>;
};

export function QuestionTagPicker({ question, editor }: { question: Question; editor: TagEditor }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [previous, setPrevious] = useState<string[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [options, setOptions] = useState<Tag[]>([]);
  const limit = APP_CONSTANTS.MAX_JOB_TAGS;
  const full = selected.length >= limit;
  const name = query.trim();
  const matches = options.filter(tag => tag.label.toLowerCase().includes(name.toLowerCase()));

  async function toggle(next: boolean) {
    if (busy) return;
    setOpen(next);
    if (next) {
      const tags = question.tags ?? [];
      const ids = tags.map(tag => tag.id);
      setPrevious(ids);
      setSelected(ids);
      setOptions([...tags, ...editor.tags.filter(tag => !ids.includes(tag.id))]);
      setQuery("");
      return;
    }
    if (previous.length === selected.length && previous.every(id => selected.includes(id))) return;
    setBusy(true);
    let fresh: Question | undefined;
    try {
      fresh = await saveQuestionTags({ questionId: question.id, previous, selected });
    } catch {
      toastError(t("questions.tagFailed"));
    }
    try {
      await editor.onSaved(fresh);
    } catch {
      toastError(t("questions.failedToLoad"));
    } finally {
      setBusy(false);
    }
  }

  async function create() {
    setBusy(true);
    try {
      const result = await createTag(name);
      if (!result?.success) throw new Error("Failed to create tag");
      const tag: Tag = result.data;
      if (!options.some(item => item.id === tag.id)) setOptions([...options, tag]);
      if (!selected.includes(tag.id)) setSelected([...selected, tag.id]);
      setQuery("");
    } catch {
      toastError(t("questions.tagFailed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Popover open={open} onOpenChange={toggle} modal>
      <PopoverTrigger asChild>
        <button type="button" disabled={busy} title={t("questions.editTags")} aria-label={t("questions.editTags")}
          className="inline-flex h-6 items-center gap-1 rounded-md border border-dashed px-1.5 text-xs text-muted-foreground hover:border-primary hover:text-primary">
          <Plus className="size-3.5" />
          {!question.tags?.length && t("questions.skillTags")}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="space-y-2 p-2">
        <Input aria-label={t("questions.tagSearch")} placeholder={t("questions.tagSearch")} value={query} onChange={e => setQuery(e.target.value)} />
        <div className="max-h-52 overflow-y-auto">
          {matches.map(tag => {
            const active = selected.includes(tag.id);
            return (
              <button type="button" key={tag.id} aria-pressed={active} disabled={busy || (!active && full)}
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-muted disabled:opacity-50"
                onClick={() => setSelected(active ? selected.filter(id => id !== tag.id) : [...selected, tag.id])}>
                <Check className={active ? "size-4 text-primary" : "size-4 invisible"} />
                <span className="truncate">{tag.label}</span>
              </button>
            );
          })}
          {name && !matches.some(tag => tag.label.toLowerCase() === name.toLowerCase()) && (
            <button type="button" disabled={busy || full} className="w-full truncate rounded px-2 py-2 text-left text-sm text-primary hover:bg-muted disabled:opacity-50" onClick={create}>
              {t("jobs.createQuoted", { value: name })}
            </button>
          )}
        </div>
        <div className="flex items-center justify-between border-t px-2 pt-2 text-xs text-muted-foreground">
          {t("questions.tagLimit", { count: limit })}
          <button type="button" disabled={busy} className="font-medium text-primary" onClick={() => void toggle(false)}>{t("common.save")}</button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
