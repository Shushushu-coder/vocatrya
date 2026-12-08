"use client";

import { useEffect, useRef, useState } from "react";
import { getToolName, type ToolUIPart, type UIMessage } from "ai";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useI18n } from "@/i18n";
import { agentToolLabelKey } from "@/lib/agent/toolLabels";
import { isNotionAgentToolName } from "@/lib/extensions/notion/constants";
import { isFeishuAgentToolName } from "@/lib/extensions/feishu/constants";
import {
  AgentDerivedEvidenceList,
  AgentProposalInputBody,
  AgentWriteFieldDiffList,
  toolPartDerivedEvidence,
  toolPartWriteFieldDiffs,
} from "./AgentApprovalCard";

export type ApprovalDecisionInput = {
  id: string;
  approved: boolean;
  reason?: string;
  editedInput?: Record<string, unknown>;
};

export function AgentChangesetApprovalCard({
  parts,
  pastedText,
  priorMessages,
  onRespondBatch,
}: {
  parts: ToolUIPart[];
  pastedText?: string;
  priorMessages?: readonly UIMessage[];
  onRespondBatch: (decisions: ApprovalDecisionInput[]) => void;
}) {
  const { t } = useI18n();
  const pending = parts.filter((part) => part.state === "approval-requested" && part.approval?.id);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [inputDrafts, setInputDrafts] = useState<Record<string, string>>({});
  const [inputErrors, setInputErrors] = useState<Record<string, string>>({});
  const cardRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (pending.length > 0) cardRef.current?.focus();
  }, [pending.length]);
  if (pending.length < 2) return null;

  const chosen = pending.filter((part) => selected[part.approval!.id] === true);
  const unchosen = pending.filter((part) => selected[part.approval!.id] !== true);
  const editedInputFor = (part: ToolUIPart): Record<string, unknown> | undefined => {
    const id = part.approval!.id;
    const draft = inputDrafts[id];
    if (draft === undefined) return undefined;
    const original = JSON.stringify((part.input ?? {}) as Record<string, unknown>, null, 2);
    if (draft.trim() === original.trim()) return undefined;
    const parsed = JSON.parse(draft) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("invalid edited input");
    }
    return parsed as Record<string, unknown>;
  };
  const submit = () => {
    let failingId: string | null = null;
    try {
      onRespondBatch([
        ...chosen.map((part) => {
          failingId = part.approval!.id;
          const editedInput = editedInputFor(part);
          return {
            id: part.approval!.id,
            approved: true,
            ...(editedInput ? { editedInput } : {}),
          };
        }),
        ...unchosen.map((part) => ({
          id: part.approval!.id,
          approved: false,
          ...(reason.trim() ? { reason: reason.trim() } : {}),
        })),
      ]);
    } catch {
      if (failingId) {
        const targetId = failingId;
        setInputErrors((prev) => ({ ...prev, [targetId]: t("agent.approvalInputEditInvalid") }));
      }
    }
  };
  const rejectAll = () => {
    onRespondBatch(pending.map((part) => ({
      id: part.approval!.id,
      approved: false,
      ...(reason.trim() ? { reason: reason.trim() } : {}),
    })));
  };

  return (
    <section ref={cardRef} tabIndex={-1} data-testid="agent-changeset-approval" className="space-y-3 rounded-md border border-primary/35 bg-background p-3 outline-hidden">
      <div className="flex items-center gap-2">
        <Badge variant="secondary">{t("agent.needsApproval")}</Badge>
        <h3 className="text-sm font-semibold">{t("agent.changesetTitle", { count: pending.length })}</h3>
      </div>
      <p className="text-xs text-muted-foreground">{t("agent.changesetHint")}</p>
      <div className="space-y-2">
        {pending.map((part) => {
          const id = part.approval!.id;
          const toolName = getToolName(part);
          const labelKey = agentToolLabelKey(toolName);
          return (
            <div key={part.toolCallId} className="rounded-sm border bg-muted/15 p-2">
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  checked={selected[id] === true}
                  onChange={(event) => setSelected((prev) => ({ ...prev, [id]: event.target.checked }))}
                  aria-label={labelKey ? t(labelKey) : toolName}
                  className="mt-1 size-4 accent-primary"
                />
                <span className="min-w-0 flex-1">
                  <span className="text-sm font-medium">{labelKey ? t(labelKey) : toolName}</span>
                  <div className="mt-1 text-xs text-muted-foreground">
                    <AgentProposalInputBody
                      toolName={toolName}
                      input={(part.input ?? {}) as Record<string, unknown>}
                      pastedText={pastedText}
                      priorMessages={priorMessages}
                    />
                    <AgentWriteFieldDiffList diffs={toolPartWriteFieldDiffs(part)} />
                    <AgentDerivedEvidenceList evidence={toolPartDerivedEvidence(part)} />
                  </div>
                </span>
              </label>
              {!isNotionAgentToolName(toolName) && !isFeishuAgentToolName(toolName) ? (
                <div className="mt-2 space-y-1 pl-6">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-6 px-1 text-xs"
                    onClick={() => {
                      setEditingId(editingId === id ? null : id);
                      setInputDrafts((prev) => ({
                        ...prev,
                        [id]: prev[id] ?? JSON.stringify((part.input ?? {}) as Record<string, unknown>, null, 2),
                      }));
                      setInputErrors((prev) => ({ ...prev, [id]: "" }));
                    }}
                  >
                    {editingId === id ? t("agent.approvalInputEditHide") : t("agent.approvalInputEdit")}
                  </Button>
                  {editingId === id ? (
                    <>
                      <Textarea
                        value={inputDrafts[id] ?? ""}
                        onChange={(event) => setInputDrafts((prev) => ({ ...prev, [id]: event.target.value }))}
                        rows={5}
                        className="font-mono text-xs"
                        aria-label={t("agent.approvalInputEdit")}
                      />
                      {inputErrors[id] ? <p className="text-xs text-destructive">{inputErrors[id]}</p> : null}
                    </>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
      {rejecting ? (
        <div className="space-y-2">
          <Textarea value={reason} onChange={(event) => setReason(event.target.value)} placeholder={t("agent.declineReasonPlaceholder")} rows={2} />
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={submit} disabled={chosen.length === 0}>
          {t("agent.changesetConfirmSelected", { count: chosen.length })}
        </Button>
        <Button size="sm" variant="outline" onClick={() => (rejecting ? rejectAll() : setRejecting(true))}>
          {rejecting ? t("agent.changesetRejectAllNow") : t("agent.changesetRejectAll")}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{t("agent.changesetUncheckedHint")}</p>
    </section>
  );
}
