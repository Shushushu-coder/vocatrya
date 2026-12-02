"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { BriefcaseBusiness, Check, FileText, Paperclip, Plus, Search, X } from "lucide-react";
import { listAgentContextOptions } from "@/actions/agentChat.actions";
import { useAgentChat } from "@/components/agent/AgentChatProvider";
import { AgentFileChipCard } from "@/components/agent/fileChip";
import { AgentImageChipCard } from "@/components/agent/imageChip";
import { AgentPasteChip } from "@/components/agent/pasteChip";
import {
  Attachments,
} from "@/components/ai-elements/attachments";
import {
  PromptInputButton,
  usePromptInputController,
} from "@/components/ai-elements/prompt-input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useI18n } from "@/i18n";

type ContextOption = {
  kind: "job" | "resume";
  id: string;
  label: string;
  secondary: string | null;
};

// The unified composer card row (AWU-COMPOSER): every added item — page/job/
// resume context plus an unsent paste — sits here above the input box, and
// each chip removes independently. Empty state renders nothing; the "add"
// affordance lives in the toolbar's AgentAddContextMenu.
export function AgentChatContextBar() {
  const { t } = useI18n();
  const {
    nativeSession,
    context,
    removeContextItem,
    pasteChip,
    setPasteChip,
    fileChips,
    removeFileChip,
    imageChips,
    removeImageChip,
  } = useAgentChat();

  if (nativeSession) {
    if (imageChips.length === 0) return null;
    return (
      <div className="flex flex-wrap items-center gap-1.5 overflow-x-auto pb-2">
        {imageChips.map((chip) => (
          <AgentImageChipCard
            key={chip.id}
            chip={chip}
            onRemove={() => removeImageChip(chip.id)}
          />
        ))}
      </div>
    );
  }

  if (
    context.items.length === 0 &&
    !pasteChip &&
    fileChips.length === 0 &&
    imageChips.length === 0
  )
    return null;

  return (
    <div className="flex flex-wrap items-center gap-1.5 overflow-x-auto pb-2">
      {context.items.map((item) => (
        <span
          key={`${item.kind}:${item.entityId}`}
          data-testid="agent-context-chip"
          className="inline-flex shrink-0 items-center gap-1 rounded-full border bg-muted/40 px-2 py-0.5 text-xs"
        >
          <span className="max-w-40 truncate">{item.labelSnapshot}</span>
          {item.source === "AUTO" ? (
            <span className="text-muted-foreground">{t("agent.contextAuto")}</span>
          ) : null}
          <button
            type="button"
            aria-label={t("agent.contextRemove", { label: item.labelSnapshot })}
            className="rounded-full p-0.5 hover:bg-muted"
            onClick={() => removeContextItem(item.kind, item.entityId)}
          >
            <X className="h-3 w-3" />
          </button>
        </span>
      ))}
      {pasteChip ? (
        <Attachments variant="inline">
          <AgentPasteChip chip={pasteChip} onRemove={() => setPasteChip(undefined)} />
        </Attachments>
      ) : null}
      {fileChips.map((chip) => (
        <AgentFileChipCard
          key={chip.id}
          chip={chip}
          onRemove={() => removeFileChip(chip.id)}
        />
      ))}
      {imageChips.map((chip) => (
        <AgentImageChipCard
          key={chip.id}
          chip={chip}
          onRemove={() => removeImageChip(chip.id)}
        />
      ))}
      {/* Step-4 1B / 1A: the image goes only to the native role receiving this
          turn — sibling roles on a unified conversation see the text
          placeholder, so say so once instead of implying wider visibility. */}
      {imageChips.length > 0 ? (
        <span className="w-full basis-full text-[11px] text-muted-foreground">
          {t("agent.imageRoleScope")}
        </span>
      ) : null}
    </div>
  );
}

// The toolbar "add" entry (AWU-COMPOSER). Lists file upload plus tabbed
// job/resume context pickers with search and separate empty states.
export function AgentAddContextMenu({ compact = false }: { compact?: boolean }) {
  const { t } = useI18n();
  const {
    context,
    addContextItem,
    removeContextItem,
    contextPickerNonce,
  } = useAgentChat();
  // The hidden file input lives inside PromptInput; its provider registers
  // the opener so this menu can trigger the same dialog (AWU-FILES).
  const attachments = usePromptInputController().attachments;
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"jobs" | "resumes">("jobs");
  const [query, setQuery] = useState("");
  const [jobs, setJobs] = useState<ContextOption[]>([]);
  const [resumes, setResumes] = useState<ContextOption[]>([]);

  // The nonce is provider state and survives this component's remounts
  // (composerNonce remounts the toolbar on every conversation reset), so a
  // mount-time value is "already seen" — only a later bump re-opens the menu.
  const seenPickerNonceRef = useRef(contextPickerNonce);
  useEffect(() => {
    if (contextPickerNonce === seenPickerNonceRef.current) return;
    seenPickerNonceRef.current = contextPickerNonce;
    setOpen(true);
  }, [contextPickerNonce]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    let cancelled = false;
    void listAgentContextOptions().then((result) => {
      if (cancelled || !result.success || !result.data) return;
      setJobs(result.data.jobs);
      setResumes(result.data.resumes);
    });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const attachedKeys = useMemo(() => {
    const set = new Set<string>();
    for (const item of context?.items ?? []) {
      set.add(`${item.kind}:${item.entityId}`);
    }
    return set;
  }, [context?.items]);

  const normalizedQuery = query.trim().toLowerCase();
  const activeOptions = tab === "jobs" ? jobs : resumes;
  const filteredOptions = useMemo(() => {
    if (!normalizedQuery) return activeOptions;
    return activeOptions.filter((option) => {
      const hay = `${option.label} ${option.secondary ?? ""}`.toLowerCase();
      return hay.includes(normalizedQuery);
    });
  }, [activeOptions, normalizedQuery]);

  const toggleOption = (option: ContextOption) => {
    const key = `${option.kind}:${option.id}`;
    if (attachedKeys.has(key)) {
      removeContextItem?.(option.kind, option.id);
      return;
    }
    addContextItem({
      kind: option.kind,
      entityId: option.id,
      labelSnapshot: option.secondary
        ? `${option.label} · ${option.secondary}`
        : option.label,
      source: "MANUAL",
    });
    setOpen(false);
  };

  const emptyMessage = normalizedQuery
    ? t("agent.contextEmptySearch")
    : tab === "jobs"
      ? t("agent.contextEmptyJobs")
      : t("agent.contextEmptyResumes");

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <PromptInputButton
          aria-label={t("agent.addContent")}
          data-testid="agent-add-context"
        >
          <Plus className="size-4" />
          {compact ? null : <span>{t("agent.addContent")}</span>}
        </PromptInputButton>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="w-80 p-2">
        <div className="space-y-2">
          <div className="border-b pb-2">
            <button
              type="button"
              data-testid="agent-add-file"
              className="flex w-full items-center gap-1.5 truncate rounded-sm px-2 py-1.5 text-left text-sm hover:bg-muted"
              onClick={() => {
                setOpen(false);
                attachments.openFileDialog();
              }}
            >
              <Paperclip className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate">{t("agent.addFile")}</span>
            </button>
          </div>

          <div
            role="tablist"
            aria-label={t("agent.addContext")}
            className="grid grid-cols-2 gap-1 rounded-md bg-muted/60 p-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab === "jobs"}
              data-testid="agent-context-tab-jobs"
              className={`flex items-center justify-center gap-1.5 rounded-sm px-2 py-1 text-xs font-medium transition-colors ${
                tab === "jobs"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
              onClick={() => setTab("jobs")}
            >
              <BriefcaseBusiness className="size-3.5 shrink-0" aria-hidden="true" />
              <span>{t("agent.contextJobs")}</span>
              {jobs.length > 0 ? (
                <span className="text-[11px] text-muted-foreground">
                  {jobs.length}
                </span>
              ) : null}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "resumes"}
              data-testid="agent-context-tab-resumes"
              className={`flex items-center justify-center gap-1.5 rounded-sm px-2 py-1 text-xs font-medium transition-colors ${
                tab === "resumes"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
              onClick={() => setTab("resumes")}
            >
              <FileText className="size-3.5 shrink-0" aria-hidden="true" />
              <span>{t("agent.contextResumes")}</span>
              {resumes.length > 0 ? (
                <span className="text-[11px] text-muted-foreground">
                  {resumes.length}
                </span>
              ) : null}
            </button>
          </div>

          <div className="relative">
            <Search
              className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={
                tab === "jobs"
                  ? t("agent.contextSearchJobs")
                  : t("agent.contextSearchResumes")
              }
              aria-label={
                tab === "jobs"
                  ? t("agent.contextSearchJobs")
                  : t("agent.contextSearchResumes")
              }
              data-testid="agent-context-search"
              className="h-8 w-full rounded-sm border bg-background pl-7 pr-2 text-xs outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring"
            />
          </div>

          <div className="max-h-52 space-y-0.5 overflow-y-auto" role="tabpanel">
            {filteredOptions.length === 0 ? (
              <p
                data-testid="agent-context-empty"
                className="px-2 py-3 text-center text-xs text-muted-foreground"
              >
                {emptyMessage}
              </p>
            ) : (
              filteredOptions.map((option) => {
                const selected = attachedKeys.has(`${option.kind}:${option.id}`);
                return (
                  <button
                    key={`${option.kind}:${option.id}`}
                    type="button"
                    aria-pressed={selected}
                    className={`flex w-full items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-muted ${
                      selected ? "bg-muted/60" : ""
                    }`}
                    onClick={() => toggleOption(option)}
                  >
                    <span className="min-w-0 truncate">
                      <span>{option.label}</span>
                      {option.secondary ? (
                        <span className="ml-1 text-xs text-muted-foreground">
                          {option.secondary}
                        </span>
                      ) : null}
                    </span>
                    {selected ? (
                      <Check
                        className="size-3.5 shrink-0 text-primary"
                        aria-hidden="true"
                      />
                    ) : null}
                  </button>
                );
              })
            )}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
