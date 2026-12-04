"use client";

import { useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { Eye, EyeOff, Link2, Sparkles, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useI18n } from "@/i18n";
import { polishResumeExpression } from "@/actions/resumePolish.actions";
import type { ExpressionRow } from "./resumeEditorTypes";
import { isTemporaryResumeId, stripPastedBulletLines } from "./resumeEditorGraph";

export function ResumeExpressionEditor({
  expression,
  value,
  editable,
  pendingSplitCount = 0,
  onValueChange,
  onBlur,
  onEnter,
  onBackspaceEmpty,
  onPasteLines,
  onSplitPaste,
  onToggleKind,
  onToggleHidden,
  onOpenEvidence,
  onDelete,
  onBeforePolish,
  onApplyPolish,
  registerRef,
}: {
  expression: ExpressionRow;
  value: string;
  editable: boolean;
  pendingSplitCount?: number;
  onValueChange: (value: string) => void;
  onBlur: () => void;
  onEnter: () => void;
  onBackspaceEmpty: () => void;
  onPasteLines: (lines: string[]) => void;
  onSplitPaste: () => void;
  onToggleKind: () => void;
  onToggleHidden: () => void;
  onOpenEvidence: () => void;
  onDelete: () => void;
  onBeforePolish?: () => Promise<boolean>;
  onApplyPolish?: (content: string) => void;
  registerRef: (node: HTMLTextAreaElement | null) => void;
}) {
  const { t } = useI18n();
  const hidden = Boolean(expression.hiddenAt);
  const evidenceCount = expression.evidenceLinks.length;
  const [polishOpen, setPolishOpen] = useState(false);
  const [instruction, setInstruction] = useState<"STAR" | "QUANTIFY" | "MATCH_JD" | "CONCISE">("STAR");
  const [polishBusy, setPolishBusy] = useState(false);
  const [polishError, setPolishError] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<{ text: string; changeSummary: string }[]>([]);
  const canPolish = editable && !isTemporaryResumeId(expression.id) && value.trim().length > 0;

  const generatePolish = async () => {
    setPolishBusy(true);
    setPolishError(null);
    setCandidates([]);
    if (onBeforePolish) {
      const ready = await onBeforePolish();
      if (!ready) {
        setPolishBusy(false);
        return;
      }
    }
    const result = await polishResumeExpression({ expressionId: expression.id, instruction });
    setPolishBusy(false);
    if (!result.success) {
      setPolishError(result.message || t("resumeVariants.polishFailed"));
      return;
    }
    const outcome = result.data as
      | { status: "OK"; candidates: { text: string; changeSummary: string }[] }
      | { status: "NOT_CONFIGURED" }
      | undefined;
    if (outcome?.status === "OK") {
      setCandidates(outcome.candidates);
    } else {
      setPolishError(t("resumeVariants.polishNotConfigured"));
    }
  };

  const closePolish = () => {
    setPolishOpen(false);
    setPolishError(null);
    setCandidates([]);
  };

  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      onEnter();
      return;
    }
    if (event.key === "Backspace" && value.length === 0) {
      const target = event.currentTarget;
      if (target.selectionStart === 0 && target.selectionEnd === 0) {
        event.preventDefault();
        onBackspaceEmpty();
      }
    }
  };

  const paste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (value.trim()) return;
    const lines = stripPastedBulletLines(event.clipboardData.getData("text/plain"));
    if (lines.length > 1) onPasteLines(lines);
  };

  return (
    <div
      className="group/expression rounded-md bg-muted/30 px-1.5 py-1 transition-colors hover:bg-muted/45 focus-within:bg-muted/45"
      data-expression-id={expression.id}
      data-hidden={hidden ? "true" : "false"}
    >
      <div className="flex min-w-0 items-start gap-1">
        {editable ? (
          <button
            type="button"
            aria-label={t(expression.kind === "BULLET" ? "resumeBuilder.switchToBody" : "resumeBuilder.switchToBullet")}
            title={t(expression.kind === "BULLET" ? "resumeBuilder.bulletType" : "resumeBuilder.bodyType")}
            className="mt-1.5 flex h-6 w-6 shrink-0 items-center justify-center rounded text-sm text-muted-foreground hover:bg-background hover:text-foreground"
            onClick={onToggleKind}
          >
            {expression.kind === "BULLET" ? "•" : "¶"}
          </button>
        ) : (
          <span className="mt-1.5 flex h-6 w-6 shrink-0 items-center justify-center text-sm text-muted-foreground" aria-hidden="true">
            {expression.kind === "BULLET" ? "•" : "¶"}
          </span>
        )}

        {editable ? (
          <Textarea
            ref={registerRef}
            aria-label={t("resumeVariants.editExpression")}
            value={value}
            rows={Math.min(4, Math.max(1, value.split(/\r?\n/).length))}
            className="min-h-8 min-w-0 flex-1 resize-none border-transparent bg-transparent px-1 py-1 text-sm shadow-none focus-visible:ring-1"
            onChange={(event) => onValueChange(event.target.value)}
            onBlur={onBlur}
            onKeyDown={keyDown}
            onPaste={paste}
          />
        ) : (
          <p className="min-w-0 flex-1 whitespace-pre-wrap px-1 py-1.5 text-sm">{value}</p>
        )}
      </div>
      {editable ? (
        <div
          className="mt-0.5 flex items-center justify-end gap-0.5 opacity-65 transition-opacity group-hover/expression:opacity-100 group-focus-within/expression:opacity-100"
          data-testid={`expression-actions-${expression.id}`}
        >
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="h-6 w-6"
            aria-label={t("resumeVariants.polishExpression")}
            disabled={!canPolish}
            data-testid={`polish-expression-${expression.id}`}
            onClick={() => setPolishOpen((current) => !current)}
          >
            <Sparkles className="h-3.5 w-3.5" />
          </Button>
          <Button type="button" size="icon" variant="ghost" className="h-6 w-6" aria-label={t(hidden ? "resumeBuilder.show" : "resumeBuilder.hide")} onClick={onToggleHidden}>
            {hidden ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
          </Button>
          <Button type="button" size="icon" variant="ghost" className="relative h-6 w-6" aria-label={t("resumeBuilder.linkEvidenceCount", { count: evidenceCount })} onClick={onOpenEvidence}>
            <Link2 className="h-3.5 w-3.5" />
            {evidenceCount > 0 ? <span className="absolute -right-0.5 -top-0.5 rounded-full bg-primary px-1 text-[10px] leading-3 text-primary-foreground">{evidenceCount}</span> : null}
          </Button>
          <Button type="button" size="icon" variant="ghost" className="h-6 w-6 text-destructive" aria-label={t("resumeVariants.deleteExpression")} onClick={onDelete}>
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        </div>
      ) : null}
      {polishOpen ? (
        <div className="mt-1 min-w-0 space-y-2 rounded-md border bg-background p-2 text-xs shadow-sm" data-testid={`polish-panel-${expression.id}`}>
          <div className="flex flex-wrap items-center gap-1">
            {(["STAR", "QUANTIFY", "MATCH_JD", "CONCISE"] as const).map((key) => (
              <button
                key={key}
                type="button"
                className={`rounded-full border px-2 py-1 ${instruction === key ? "border-primary bg-primary/10 text-primary" : "text-muted-foreground"}`}
                onClick={() => {
                  setInstruction(key);
                  setCandidates([]);
                  setPolishError(null);
                }}
                data-testid={`polish-instruction-${key}`}
              >
                {t(`resumeVariants.polishInstruction${key}`)}
              </button>
            ))}
            <Button type="button" size="sm" className="h-7 px-2 text-xs" disabled={polishBusy} onClick={() => void generatePolish()} data-testid="polish-generate">
              {polishBusy ? t("common.loading") : t("resumeVariants.polishGenerate")}
            </Button>
            <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={closePolish} data-testid="polish-discard">
              {t("resumeVariants.polishDiscard")}
            </Button>
          </div>
          <p className="text-muted-foreground">{t("resumeVariants.polishBoundaryHint")}</p>
          {polishError ? <p className="text-destructive" data-testid="polish-error">{polishError}</p> : null}
          {candidates.length > 0 ? (
            <div className="space-y-2" data-testid="polish-candidates">
              {candidates.map((candidate, index) => (
                <div key={`${index}-${candidate.text}`} className="min-w-0 rounded-md bg-muted/40 p-2">
                  <p className="whitespace-pre-wrap break-words text-sm text-foreground">{candidate.text}</p>
                  <p className="mt-1 break-words text-muted-foreground">{candidate.changeSummary}</p>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="mt-2 h-7 px-2 text-xs"
                    data-testid={`polish-replace-${index}`}
                    onClick={() => {
                      onApplyPolish?.(candidate.text);
                      closePolish();
                    }}
                  >
                    {t("resumeVariants.polishReplace")}
                  </Button>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      {pendingSplitCount > 1 ? (
        <div className="mt-1 flex flex-wrap items-center gap-2 rounded bg-background/80 px-2 py-1 text-xs text-muted-foreground" data-testid={`paste-split-${expression.id}`}>
          <span>{t("resumeBuilder.splitPasteHint")}</span>
          <Button type="button" size="sm" variant="outline" className="h-6 px-2 text-xs" onClick={onSplitPaste}>
            {t("resumeBuilder.splitPaste", { count: pendingSplitCount })}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
