"use client";

import type { ClipboardEvent, KeyboardEvent } from "react";
import { Eye, EyeOff, Link2, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useI18n } from "@/i18n";
import type { ExpressionRow } from "./resumeEditorTypes";
import { stripPastedBulletLines } from "./resumeEditorGraph";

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
  registerRef: (node: HTMLTextAreaElement | null) => void;
}) {
  const { t } = useI18n();
  const hidden = Boolean(expression.hiddenAt);
  const evidenceCount = expression.evidenceLinks.length;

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
            className="min-h-8 flex-1 resize-none border-transparent bg-transparent px-1 py-1 text-sm shadow-none focus-visible:ring-1"
            onChange={(event) => onValueChange(event.target.value)}
            onBlur={onBlur}
            onKeyDown={keyDown}
            onPaste={paste}
          />
        ) : (
          <p className="min-w-0 flex-1 whitespace-pre-wrap px-1 py-1.5 text-sm">{value}</p>
        )}

        {editable ? (
          <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/expression:opacity-100 group-focus-within/expression:opacity-100">
            <Button type="button" size="icon" variant="ghost" className="h-7 w-7" aria-label={t(hidden ? "resumeBuilder.show" : "resumeBuilder.hide")} onClick={onToggleHidden}>
              {hidden ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
            </Button>
            <Button type="button" size="icon" variant="ghost" className="relative h-7 w-7" aria-label={t("resumeBuilder.linkEvidenceCount", { count: evidenceCount })} onClick={onOpenEvidence}>
              <Link2 className="h-3.5 w-3.5" />
              {evidenceCount > 0 ? <span className="absolute -right-0.5 -top-0.5 rounded-full bg-primary px-1 text-[10px] leading-3 text-primary-foreground">{evidenceCount}</span> : null}
            </Button>
            <Button type="button" size="icon" variant="ghost" className="h-7 w-7 text-destructive" aria-label={t("resumeVariants.deleteExpression")} onClick={onDelete}>
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          </div>
        ) : null}
      </div>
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
