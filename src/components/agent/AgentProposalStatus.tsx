"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useI18n } from "@/i18n";
import { isNotionAgentToolName } from "@/lib/extensions/notion/constants";
import type { AgentOperationProposalDTO } from "@/lib/agent/operationProposalContract";
import { AgentWriteFieldDiffList } from "@/components/agent/AgentWriteFieldDiffs";
import {
  dispatchQuestionsChanged,
  readQuestionsChangedOutcome,
} from "@/lib/questions/questionsChangedEvent";
import {
  dispatchDecksChanged,
  readDecksChangedOutcome,
} from "@/lib/decks/decksChangedEvent";
import { toPlainText } from "@/lib/tasks/description";
import {
  decideOperationProposalAction,
  getOperationProposalAction,
  listOperationProposalsAction,
  reproposeOperationAction,
  resolveUncertainProposalAction,
  restoreProposalSourceAction,
  withdrawOperationProposalAction,
} from "@/actions/operationProposal.actions";

type Key =
  | "approve" | "pending" | "expires" | "queued" | "running" | "runningGeneric"
  | "cancelling" | "succeeded" | "succeededGeneric" | "failed" | "uncertain"
  | "cancelled" | "expired" | "rejected" | "withdrawn" | "superseded" | "unverified"
  | "sourceArchived" | "sourceDeleted" | "restoreSource" | "withdraw"
  | "repropose" | "verifyHappened" | "verifyNotHappened"
  | "verifyStillUncertain" | "manualResolvedBy" | "pendingEntry"
  | "verifyEntry" | "viewAll" | "dispatched" | "dispatchedGeneric"
  | "approved" | "loadFailed";

// States that can still change on the server side — keep polling until the
// derived state leaves this set. Terminal states never schedule another tick.
const WATCH = new Set([
  "pending",
  "queued",
  "running",
  "cancelling",
  "uncertain",
  "unverified",
]);
const POLL_MS = 2500;

const LOCAL_EDITABLE_WRITE_TOOLS = new Set([
  "match_job",
  "add_job",
  "today_plan",
  "questions_write",
  "interview_write",
  "update_job",
  "update_application_status",
  "task_write",
  "job_note_write",
  "reminder_write",
  "save_contact",
  "update_application_profile",
  "resume_variant_write",
  "automation_write",
]);

function useT() {
  const { t } = useI18n();
  return useCallback(
    (k: Key, vars?: Record<string, string | number>) =>
      t(`agentProposal.${k}`, vars),
    [t],
  );
}

function DerivedEvidenceLines({ evidence }: { evidence?: Record<string, string> }) {
  const { t } = useI18n();
  const entries = Object.entries(evidence ?? {}).filter(([, quote]) => quote.trim().length > 0);
  if (entries.length === 0) return null;
  return (
    <div className="mt-2 rounded-sm border border-amber-500/30 bg-amber-500/5 p-2" data-testid="agent-derived-evidence">
      <p className="text-xs font-medium text-muted-foreground">{t("agent.writeEvidenceTitle")}</p>
      <div className="mt-1 space-y-1">
        {entries.map(([field, quote]) => (
          <div key={field} className="grid grid-cols-[7rem_1fr] gap-2 text-xs">
            <span className="break-words font-medium">{field}</span>
            <span className="min-w-0 whitespace-pre-wrap break-words text-muted-foreground">{quote}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function ProposalFieldDiffLines({ diffs }: { diffs?: AgentOperationProposalDTO["fieldDiffs"] }) {
  return <AgentWriteFieldDiffList diffs={diffs ?? []} />;
}

type ActionRes = {
  success: boolean;
  message?: string;
  code?: string;
  data?: unknown;
};

function asDto(value: unknown): AgentOperationProposalDTO | null {
  return value && typeof value === "object" && "id" in value
    ? (value as AgentOperationProposalDTO)
    : null;
}

function outcomeSnapshotText(snapshot: unknown, emptyLabel: string): string | null {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return null;
  const entries = Object.entries(snapshot as Record<string, unknown>).flatMap(([field, row]) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return [];
    const value = (row as Record<string, unknown>).value;
    let text = Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string").join(", ")
      : typeof value === "string"
        ? value
        : value == null
          ? ""
          : JSON.stringify(value);
    if (/<[a-z][\s\S]*>/i.test(text)) text = toPlainText(text) || text;
    if (text.length > 240) text = `${text.slice(0, 237)}...`;
    return [`${field}: ${text || emptyLabel}`];
  });
  return entries.length > 0 ? entries.join(" | ") : null;
}

/**
 * Hydrates one durable proposal by approvalId / proposalId and renders its
 * full lifecycle. Read-only on mount; polling stops on terminal/error.
 * Never writes to Notion — decisions go through the proposal actions.
 */
export function AgentProposalStatus({
  approvalId,
  proposalId,
  renderInput,
}: {
  approvalId?: string;
  proposalId?: string;
  renderInput?: (dto: AgentOperationProposalDTO) => ReactNode;
}) {
  const t = useT();
  const { t: gt } = useI18n();
  const [dto, setDto] = useState<AgentOperationProposalDTO | null>(null);
  const [failed, setFailed] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [editingInput, setEditingInput] = useState(false);
  const [inputDraft, setInputDraft] = useState("");
  const [inputEditError, setInputEditError] = useState<string | null>(null);
  const [refreshEpoch, refresh] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The card follows the proposal it currently shows — after a re-proposal
  // swaps the view onto the new row, refreshes keep tracking that row.
  const currentId = useRef<string | undefined>(undefined);

  const load = useCallback(async () => {
    const res = await getOperationProposalAction({
      approvalId,
      proposalId: currentId.current ?? proposalId,
    });
    if (res.success) {
      const next = res.data as AgentOperationProposalDTO;
      setDto(next);
      setFailed(false);
      return next;
    }
    setFailed(true);
    return null;
  }, [approvalId, proposalId]);

  useEffect(() => {
    let dead = false;
    const schedule = (next: AgentOperationProposalDTO | null) => {
      if (dead) return;
      if (next && WATCH.has(next.derived)) {
        timer.current = setTimeout(tick, POLL_MS);
      }
    };
    const tick = async () => {
      const next = await load();
      if (dead) return;
      schedule(next);
    };
    void tick();
    return () => {
      dead = true;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [load, refreshEpoch]);

  // A durable question write settles in the harness, outside the streaming
  // tool-result path. Once this card observes an authoritative terminal
  // outcome, feed the existing same-window questions-changed signal. This is
  // deliberately not S2's cross-context notification backbone: it only covers
  // the window that is already rendering the proposal card.
  const questionsEventKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!dto || dto.toolName !== "questions_write") return;
    // Partial batch creates settle the proposal as failed even though their
    // created rows are real persisted writes. Conversely an uncertain outcome
    // must never publish: the harness has not proved whether those rows exist.
    if (dto.derived !== "succeeded" && dto.derived !== "failed") return;
    const detail = readQuestionsChangedOutcome(dto.outcome);
    if (!detail) return;
    const key = [
      dto.id,
      detail.updatedQuestionIds.join(","),
      detail.createdQuestionIds.join(","),
    ].join(":");
    if (questionsEventKeyRef.current === key) return;
    questionsEventKeyRef.current = key;
    dispatchQuestionsChanged(detail);
  }, [dto]);

  // DECK-STUDIO-S3: same contract for durable deck writes — the proposal card
  // republishes the authoritative settled outcome so an open editor canvas in
  // this window refreshes (with the dirty-guard, never a silent overwrite).
  const decksEventKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!dto || dto.toolName !== "deck_write") return;
    if (dto.derived !== "succeeded" && dto.derived !== "failed") return;
    const detail = readDecksChangedOutcome(dto.outcome);
    if (!detail) return;
    const key = [dto.id, detail.updatedDeckIds.join(",")].join(":");
    if (decksEventKeyRef.current === key) return;
    decksEventKeyRef.current = key;
    dispatchDecksChanged(detail);
  }, [dto]);

  if (failed) {
    return <p className="mt-1 text-xs text-destructive">{t("loadFailed")}</p>;
  }
  if (!dto) return null;

  // Every action result is consumed: failures render inline, a re-proposal
  // swaps the card onto the returned new proposal, successes refresh state.
  const act = async (p: Promise<ActionRes>) => {
    const res = await p;
    if (!res?.success) {
      setActionError(res?.message ?? t("loadFailed"));
      return;
    }
    setActionError(null);
    const data = res.data as { proposal?: unknown } | undefined;
    const next = asDto(data?.proposal) ?? asDto(res.data);
    if (next) {
      currentId.current = next.id;
      setDto(next);
    }
    // A terminal card has stopped its timer. A successful mutation (in
    // particular re-proposal) must restart observation of the new state.
    refresh((value) => value + 1);
  };
  const expires = new Date(dto.expiresAt).toLocaleString();
  const attestable =
    (dto.derived === "uncertain" || dto.derived === "unverified") &&
    !dto.manualResolution;
  const reproposable =
    dto.derived === "expired" ||
    dto.derived === "failed" ||
    ((dto.derived === "uncertain" || dto.derived === "unverified") &&
      !!dto.manualResolution);

  const isNotion = isNotionAgentToolName(dto.toolName);
  const statusKey: Key =
    dto.derived === "running" && !isNotion
      ? "runningGeneric"
      : dto.derived === "succeeded" && !isNotion
        ? "succeededGeneric"
        : (dto.derived as Key);
  const dispatchedKey: Key = isNotion ? "dispatched" : "dispatchedGeneric";
  const outcomeObj =
    dto.outcome && typeof dto.outcome === "object"
      ? (dto.outcome as Record<string, unknown>)
      : null;
  const outcomeDetail =
    typeof outcomeObj?.detail === "string" && outcomeObj.detail.trim()
      ? outcomeObj.detail.trim()
      : typeof outcomeObj?.validationError === "string" && outcomeObj.validationError.trim()
        ? outcomeObj.validationError.trim()
        : typeof outcomeObj?.message === "string" && outcomeObj.message.trim()
          ? outcomeObj.message.trim()
          : null;
  const outcomeReceiptLine =
    dto.derived === "succeeded" && outcomeObj
      ? dto.toolName === "questions_write"
        ? outcomeObj.action === "create"
          ? gt("agent.questionsCreateSummary", {
              created: typeof outcomeObj.createdCount === "number" ? outcomeObj.createdCount : 0,
              duplicate: typeof outcomeObj.duplicateCount === "number" ? outcomeObj.duplicateCount : 0,
              failed: typeof outcomeObj.failedCount === "number" ? outcomeObj.failedCount : 0,
            })
          : outcomeObj.noChanges === true
            ? [
                typeof outcomeObj.question === "string" ? outcomeObj.question : null,
                gt("agent.questionNoChanges"),
              ].filter(Boolean).join(" · ")
            : [
                typeof outcomeObj.question === "string" ? outcomeObj.question : null,
                Array.isArray(outcomeObj.changedFields) && outcomeObj.changedFields.length > 0
                  ? gt("agent.changedFields", {
                      fields: outcomeObj.changedFields.filter((field): field is string => typeof field === "string").join(", "),
                    })
                  : null,
              ].filter(Boolean).join(" · ") || null
        : [
            typeof outcomeObj.company === "string" ? outcomeObj.company : null,
            typeof outcomeObj.title === "string"
              ? outcomeObj.title
              : typeof outcomeObj.jobTitle === "string"
                ? outcomeObj.jobTitle
                : null,
            typeof outcomeObj.verdict === "string" ? outcomeObj.verdict : null,
          ]
            .filter(Boolean)
            .join(" · ") || null
      : null;
  const outcomeConflictFields =
    dto.toolName === "questions_write" && outcomeObj?.action === "update" && Array.isArray(outcomeObj.conflictFields)
      ? outcomeObj.conflictFields.filter((field): field is string => typeof field === "string")
      : [];
  const outcomeEvidenceMissingFields =
    dto.toolName === "questions_write" && outcomeObj?.action === "update" && Array.isArray(outcomeObj.evidenceMissingFields)
      ? outcomeObj.evidenceMissingFields.filter((field): field is string => typeof field === "string")
      : [];
  const outcomeDriftConflictFields = outcomeConflictFields.filter(
    (field) => !outcomeEvidenceMissingFields.includes(field),
  );
  const outcomeCurrentValues =
    dto.toolName === "questions_write" && outcomeObj?.action === "update"
      ? outcomeSnapshotText(outcomeObj.latestSnapshot, gt("agent.writeDiffEmpty"))
      : null;
  const outcomeQuestionItems =
    dto.toolName === "questions_write" && outcomeObj?.action === "create" && Array.isArray(outcomeObj.items)
      ? outcomeObj.items.flatMap((value) => {
          if (!value || typeof value !== "object" || Array.isArray(value)) return [];
          const item = value as Record<string, unknown>;
          return typeof item.index === "number" && typeof item.question === "string" &&
            (item.status === "created" || item.status === "duplicate" || item.status === "failed")
            ? [{
                index: item.index,
                question: item.question,
                status: item.status,
                questionId: typeof item.questionId === "string" ? item.questionId : undefined,
                existingQuestionId: typeof item.existingQuestionId === "string" ? item.existingQuestionId : undefined,
                detail: typeof item.detail === "string" ? item.detail : undefined,
              }]
            : [];
        })
      : [];
  const outcomeQuestionId =
    dto.toolName === "questions_write" && outcomeObj
      ? outcomeObj.action === "update" && typeof outcomeObj.questionId === "string"
        ? outcomeObj.questionId
        : outcomeObj.action === "create" && Array.isArray(outcomeObj.items) && outcomeObj.items.length === 1
          ? (() => {
              const item = outcomeObj.items[0] as Record<string, unknown> | undefined;
              return typeof item?.questionId === "string"
                ? item.questionId
                : typeof item?.existingQuestionId === "string"
                  ? item.existingQuestionId
                  : null;
            })()
          : null
      : null;
  const settled = !WATCH.has(dto.derived);
  const renderedInput = renderInput ? renderInput(dto) : null;
  const canEditInput = dto.derived === "pending" && LOCAL_EDITABLE_WRITE_TOOLS.has(dto.toolName);
  const inputJson = JSON.stringify(dto.input ?? {}, null, 2);
  const approve = () => {
    let editedInput: Record<string, unknown> | undefined;
    if (editingInput && inputDraft.trim() !== inputJson.trim()) {
      try {
        const parsed = JSON.parse(inputDraft) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          setInputEditError(gt("agent.approvalInputEditInvalid"));
          return;
        }
        editedInput = parsed as Record<string, unknown>;
      } catch {
        setInputEditError(gt("agent.approvalInputEditInvalid"));
        return;
      }
    }
    setInputEditError(null);
    void act(
      decideOperationProposalAction({
        proposalId: dto.id,
        decision: "approve",
        ...(editedInput ? { editedInput } : {}),
      }),
    );
  };

  return (
    <div
      data-testid="agent-proposal-status"
      data-proposal-id={dto.id}
      data-derived={dto.derived}
      className="mt-2 rounded-sm border bg-muted/20 p-2 text-xs"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Badge
          variant={
            ["failed", "rejected", "expired", "uncertain", "unverified"].includes(
              dto.derived,
            )
              ? "destructive"
              : "secondary"
          }
        >
          {t(statusKey)}
        </Badge>
        {dto.derived === "pending" && <span>{t("expires", { date: expires })}</span>}
        {dto.derived === "queued" && dto.dispatched && <span>{t(dispatchedKey)}</span>}
      </div>

      {renderedInput ? (
        settled ? (
          <details className="mt-1.5 text-xs">
            <summary className="cursor-pointer select-none text-muted-foreground">
              {dto.target ?? dto.toolName}
            </summary>
            <div className="mt-1">{renderedInput}</div>
          </details>
        ) : (
          <div className="mt-1.5">{renderedInput}</div>
        )
      ) : null}
      <ProposalFieldDiffLines diffs={dto.fieldDiffs} />
      <DerivedEvidenceLines evidence={dto.derivedEvidence} />

      {outcomeReceiptLine ? (
        <p className="mt-1 text-foreground">{outcomeReceiptLine}</p>
      ) : null}
      {outcomeQuestionItems.length > 0 ? (
        <ul className="mt-1 space-y-1" data-testid="agent-proposal-question-items">
          {outcomeQuestionItems.map((item) => {
            const itemQuestionId = item.questionId ?? item.existingQuestionId;
            return (
              <li key={item.index} className="break-words">
                <span className="text-muted-foreground">
                  {item.status === "created"
                    ? gt("agent.questionItemCreated")
                    : item.status === "duplicate"
                      ? gt("agent.questionItemDuplicate")
                      : gt("agent.questionItemFailed")}
                </span>{" "}
                <span className="text-foreground">{item.question}</span>
                {itemQuestionId ? (
                  <>
                    {" "}
                    <Link
                      className="underline"
                      href={`/dashboard/questions?question=${encodeURIComponent(itemQuestionId)}`}
                    >
                      {gt("agent.openTheQuestion")}
                    </Link>
                  </>
                ) : null}
                {item.status === "failed" && item.detail ? (
                  <span className="block text-destructive">{item.detail}</span>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {outcomeQuestionId && outcomeQuestionItems.length === 0 ? (
        <Link
          className="mt-1 inline-block text-xs underline"
          href={`/dashboard/questions?question=${encodeURIComponent(outcomeQuestionId)}`}
        >
          {gt("agent.openTheQuestion")}
        </Link>
      ) : null}

      {outcomeEvidenceMissingFields.length > 0 ? (
        <p className="mt-1 text-muted-foreground">
          {gt("agent.evidenceMissingKeys", { keys: outcomeEvidenceMissingFields.join(", ") })}
        </p>
      ) : null}
      {outcomeDriftConflictFields.length > 0 ? (
        <p className="mt-1 text-muted-foreground">
          {gt("agent.conflictKeys", { keys: outcomeDriftConflictFields.join(", ") })}
        </p>
      ) : null}
      {outcomeCurrentValues ? (
        <p className="mt-1 break-words text-muted-foreground">
          {gt("agent.questionCurrentValues", { values: outcomeCurrentValues })}
        </p>
      ) : null}

      {outcomeDetail && dto.derived !== "pending" && dto.derived !== "queued" ? (
        <p
          className={
            dto.derived === "failed" || dto.derived === "uncertain"
              ? "mt-1 text-destructive"
              : "mt-1 text-muted-foreground"
          }
        >
          {outcomeDetail}
        </p>
      ) : null}

      {actionError && (
        <p className="mt-1 text-destructive">{actionError}</p>
      )}

      {dto.sourceArchived && dto.derived === "pending" && (
        <div className="mt-1 flex items-center gap-2">
          <span>{t("sourceArchived")}</span>
          <Button
            size="sm"
            variant="outline"
            disabled={!dto.conversationId}
            onClick={() =>
              dto.conversationId &&
              void act(
                restoreProposalSourceAction({
                  conversationId: dto.conversationId,
                }),
              )
            }
          >
            {t("restoreSource")}
          </Button>
        </div>
      )}
      {dto.conversationId === null && (
        <p className="mt-1 text-muted-foreground">{t("sourceDeleted")}</p>
      )}

      {dto.derived === "pending" && canEditInput && (
        <div className="mt-2 space-y-1">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-6 px-1 text-xs"
            onClick={() => {
              const next = !editingInput;
              setEditingInput(next);
              if (next) setInputDraft(inputJson);
              setInputEditError(null);
            }}
          >
            {editingInput ? gt("agent.approvalInputEditHide") : gt("agent.approvalInputEdit")}
          </Button>
          {editingInput ? (
            <>
              <Textarea
                value={inputDraft}
                onChange={(event) => setInputDraft(event.target.value)}
                rows={Math.min(12, Math.max(4, inputJson.split("\n").length))}
                className="font-mono text-xs"
                aria-label={gt("agent.approvalInputEdit")}
              />
              <p className="text-xs text-muted-foreground">{gt("agent.approvalInputEditHint")}</p>
              {inputEditError ? <p className="text-xs text-destructive">{inputEditError}</p> : null}
            </>
          ) : null}
        </div>
      )}

      {dto.derived === "pending" && (
        <div className="mt-2 flex flex-wrap gap-2">
          <Button
            size="sm"
            onClick={approve}
            disabled={dto.sourceArchived}
          >
            {t("approve")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              void act(
                decideOperationProposalAction({
                  proposalId: dto.id,
                  decision: "reject",
                }),
              )
            }
          >
            {t("rejected")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() =>
              void act(withdrawOperationProposalAction({ proposalId: dto.id }))
            }
          >
            {t("withdraw")}
          </Button>
        </div>
      )}

      {attestable && (
        <div className="mt-2 flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              void act(
                resolveUncertainProposalAction({
                  proposalId: dto.id,
                  resolution: "HAPPENED",
                }),
              )
            }
          >
            {t("verifyHappened")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              void act(
                resolveUncertainProposalAction({
                  proposalId: dto.id,
                  resolution: "NOT_HAPPENED",
                }),
              )
            }
          >
            {t("verifyNotHappened")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() =>
              void act(
                resolveUncertainProposalAction({
                  proposalId: dto.id,
                  resolution: "STILL_UNCERTAIN",
                }),
              )
            }
          >
            {t("verifyStillUncertain")}
          </Button>
        </div>
      )}

      {reproposable && (
        <div className="mt-2">
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              void act(reproposeOperationAction({ proposalId: dto.id }))
            }
          >
            {t("repropose")}
          </Button>
        </div>
      )}

      {dto.manualResolution && (
        <p className="mt-1 text-muted-foreground">
          {t("manualResolvedBy", { by: "you", at: dto.decidedAt ?? "" })}
        </p>
      )}
    </div>
  );
}

/** Minimal pending/attention strip — not a global approval center. */
export function AgentProposalEntry() {
  const t = useT();
  const [rows, setRows] = useState<AgentOperationProposalDTO[] | null>(null);
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let dead = false;
    const tick = async () => {
      const res = await listOperationProposalsAction();
      if (dead) return;
      if (!res.success) return;
      const list = res.data as AgentOperationProposalDTO[];
      setRows(list);
      if (list.some((r) => WATCH.has(r.derived))) {
        timer.current = setTimeout(tick, POLL_MS * 2);
      }
    };
    void tick();
    return () => {
      dead = true;
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  if (!rows || rows.length === 0) return null;
  const pending = rows.filter((r) => r.derived === "pending").length;
  const verify = rows.filter(
    (r) => r.derived === "uncertain" || r.derived === "unverified",
  ).length;

  return (
    <div className="border-b px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        {pending > 0 && (
          <Badge variant="secondary">{t("pendingEntry", { count: pending })}</Badge>
        )}
        {verify > 0 && (
          <Badge variant="destructive">{t("verifyEntry", { count: verify })}</Badge>
        )}
        <Button size="sm" variant="ghost" onClick={() => setOpen((v) => !v)}>
          {t("viewAll")}
        </Button>
      </div>
      {open && (
        <div className="mt-2 space-y-2">
          {rows.map((r) => (
            <div key={r.id} className="rounded-sm border p-2">
              <div className="font-medium">{r.toolName}</div>
              {r.target && (
                <div className="text-muted-foreground">{r.target}</div>
              )}
              <AgentProposalStatus proposalId={r.id} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
