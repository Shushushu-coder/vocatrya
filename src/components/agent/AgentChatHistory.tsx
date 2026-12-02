"use client";

import { useEffect, useState } from "react";
import { listChatConversations } from "@/actions/agentChat.actions";
import { useAgentChat } from "@/components/agent/AgentChatProvider";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useI18n } from "@/i18n";
import { groupHistory, type HistoryBucket } from "@/lib/agent/historyGroups";
import { copyFor, roleNameKey } from "@/lib/agent/roleCopy";
import { normalizeAgentRole } from "@/lib/agent/agentRoles";
import type { ChatConversationSummary } from "@/lib/agent/chatTypes";

const BUCKETS: HistoryBucket[] = ["today", "yesterday", "earlier"];

export function AgentChatHistory({ onClose }: { onClose: () => void }) {
  const { t, locale } = useI18n();
  const copy = copyFor(t, locale);
  const {
    conversationId,
    selectConversation,
    archiveConversation,
    removeConversation,
    historyVersion,
    streamingConversationIds = [],
  } = useAgentChat();
  const streamingSet = new Set(streamingConversationIds);
  const [rows, setRows] = useState<ChatConversationSummary[]>([]);
  const [pendingArchive, setPendingArchive] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void listChatConversations().then((result) => {
      if (cancelled || !result.success || !result.data) return;
      setRows(result.data);
    });
    return () => {
      cancelled = true;
    };
  }, [historyVersion]);

  const groups = groupHistory(rows, new Date());
  const labels: Record<HistoryBucket, string> = {
    today: t("agent.historyToday"),
    yesterday: t("agent.historyYesterday"),
    earlier: t("agent.historyEarlier"),
  };

  return (
    <div className="absolute inset-0 z-20 flex flex-col bg-background">
      <div className="flex items-center gap-2 border-b px-4 py-2.5">
        <p className="text-sm font-medium">{t("agent.history")}</p>
        <Button
          className="ml-auto h-6 px-2 text-xs"
          size="sm"
          variant="ghost"
          onClick={onClose}
        >
          {t("common.close")}
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("agent.historyEmpty")}</p>
        ) : (
          BUCKETS.map((bucket) =>
            groups[bucket].length === 0 ? null : (
              <section key={bucket} className="mb-4">
                <p className="mb-1 px-1 text-[11px] font-medium text-muted-foreground">
                  {labels[bucket]}
                </p>
                <ul>
                  {groups[bucket].map((row) => {
                    const title =
                      row.title ||
                      row.titleFallback ||
                      t("agent.untitledConversation");
                    const when = new Date(row.updatedAt);
                    return (
                      <li key={row.id} className="flex items-center gap-1">
                        <button
                          type="button"
                          className={`min-w-0 flex-1 rounded-sm px-2 py-1.5 text-left hover:bg-muted ${
                            row.id === conversationId ? "bg-muted" : ""
                          }`}
                          onClick={() => {
                            void selectConversation(row.id).then((ok) => {
                              if (ok) onClose();
                            });
                          }}
                        >
                          <span className="flex items-center gap-1.5">
                            <span className="block min-w-0 truncate text-sm">{title}</span>
                            {streamingSet.has(row.id) ? (
                              <span
                                data-testid={`history-generating-${row.id}`}
                                className="inline-flex shrink-0 items-center gap-1 rounded-sm bg-primary/10 px-1.5 py-px text-[10px] leading-4 font-medium text-primary"
                              >
                                <span
                                  aria-hidden="true"
                                  className="h-1.5 w-1.5 animate-pulse rounded-full bg-primary"
                                />
                                {t("agent.historyGenerating")}
                              </span>
                            ) : null}
                            {row.chatMode !== "UNIFIED" ? (
                              <span className="shrink-0 rounded-sm bg-muted px-1 py-px text-[10px] leading-4 text-muted-foreground">
                                {copy(roleNameKey(normalizeAgentRole(row.agentRole)))}
                              </span>
                            ) : null}
                          </span>
                          <span className="text-[11px] text-muted-foreground">
                            {when.toLocaleString(locale, {
                              month: "short",
                              day: "numeric",
                              hour: "2-digit",
                              minute: "2-digit",
                            })}
                          </span>
                        </button>
                        <Button
                          aria-label={t("agent.historyArchive")}
                          className="h-7 shrink-0 px-2 text-xs"
                          size="sm"
                          variant="ghost"
                          onClick={() => setPendingArchive(row.id)}
                        >
                          {t("agent.historyArchive")}
                        </Button>
                        <Button
                          aria-label={t("agent.historyDelete")}
                          className="h-7 shrink-0 px-2 text-xs"
                          size="sm"
                          variant="ghost"
                          onClick={() => setPendingDelete(row.id)}
                        >
                          {t("agent.historyDelete")}
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ),
          )
        )}
      </div>
      <AlertDialog
        open={pendingArchive !== null}
        onOpenChange={(next) => {
          if (!next) setPendingArchive(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("agent.historyArchiveTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("agent.historyArchiveDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (!pendingArchive) return;
                const id = pendingArchive;
                setPendingArchive(null);
                void archiveConversation(id);
              }}
            >
              {t("agent.historyArchive")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={pendingDelete !== null} onOpenChange={(open) => !open && setPendingDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("agent.historyDeleteTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("agent.historyDeleteDescription")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => {
              if (!pendingDelete) return;
              const id = pendingDelete;
              setPendingDelete(null);
              void removeConversation(id);
            }}>{t("agent.historyDelete")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
