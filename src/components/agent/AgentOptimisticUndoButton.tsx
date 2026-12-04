"use client";

import { useState } from "react";
import { undoOptimisticAgentWriteAction } from "@/actions/operationProposal.actions";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import { optimisticUndoMetaFromOutput } from "@/lib/agent/optimisticUndo";
import { useAgentChat } from "./AgentChatProvider";

/** One-click rollback affordance for a low-risk optimistic write. The durable
 * receipt is the server-side authority; local state only mirrors the settled
 * outcome for immediate feedback. */
export function AgentOptimisticUndoButton({
  output,
  toolCallId,
}: {
  output: unknown;
  toolCallId: string;
}) {
  const { t } = useI18n();
  const { conversationId, applyOptimisticUndo } = useAgentChat();
  const undo = optimisticUndoMetaFromOutput(output);
  const [pending, setPending] = useState(false);
  const [undone, setUndone] = useState(false);
  const [failure, setFailure] = useState<"failed" | "conflict" | null>(null);
  if (!undo) return null;
  if (undo.status === "undone" || undone) {
    return <p className="mt-2 text-xs text-muted-foreground">{t("agent.undoneWrite")}</p>;
  }

  return (
    <div className="mt-2 space-y-1 border-t pt-2">
      <div className="flex items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={pending || !conversationId}
          onClick={async () => {
            if (!conversationId) return;
            setPending(true);
            setFailure(null);
            try {
              const result = await undoOptimisticAgentWriteAction({ conversationId, toolCallId });
              const data = result.success
                ? (result.data as { status?: string; revision?: number; undoneAt?: string } | undefined)
                : undefined;
              if (!result.success) setFailure("failed");
              else if (data?.status === "conflict") setFailure("conflict");
              else if (data?.status === "ok" || data?.status === "already_undone") {
                setUndone(true);
                applyOptimisticUndo?.({
                  conversationId,
                  toolCallId,
                  revision: data.revision,
                  undoneAt: data.undoneAt,
                });
              }
              else setFailure("failed");
            } catch {
              setFailure("failed");
            } finally {
              setPending(false);
            }
          }}
        >
          {pending ? t("agent.undoingWrite") : t("agent.undoWrite")}
        </Button>
        <span className="text-xs text-muted-foreground">{t("agent.optimisticWriteUndoHint")}</span>
      </div>
      {failure ? (
        <p className="text-xs text-destructive">
          {failure === "conflict" ? t("agent.undoConflict") : t("agent.undoFailed")}
        </p>
      ) : null}
    </div>
  );
}
