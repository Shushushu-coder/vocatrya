"use client";
import { useState, type ComponentProps, type CSSProperties } from "react";
import { QuestionTagPicker, type TagEditor } from "./QuestionTagPicker";
import { Question } from "@/models/question.model";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { QuestionTagBadge } from "@/components/questions/QuestionTagBadge";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  FolderInput,
  GripVertical,
  MoreHorizontal,
  Pencil,
  Trash2,
} from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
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
import { TipTapContentViewer } from "@/components/TipTapContentViewer";
import { hasQuestionAnswer } from "@/lib/questions/questionAnswer";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

type QuestionCardProps = {
  question: Question;
  tagEditor?: TagEditor;
  onEdit: (question: Question) => void;
  onDelete: (questionId: string) => void;
  onMove: (question: Question) => void;
  onOpenFocus: (question: Question) => void;
  onMoveUp?: (question: Question) => void;
  onMoveDown?: (question: Question) => void;
  showFolder?: boolean;
  selected?: boolean;
  onSelectedChange?: (questionId: string, selected: boolean) => void;
  dragHandleProps?: ComponentProps<"button">;
  dragDisabled?: boolean;
  containerRef?: (node: HTMLDivElement | null) => void;
  containerStyle?: CSSProperties;
  isDragging?: boolean;
};

export function QuestionCard({
  question,
  tagEditor,
  onEdit,
  onDelete,
  onMove,
  onOpenFocus,
  onMoveUp,
  onMoveDown,
  showFolder = false,
  selected = false,
  onSelectedChange,
  dragHandleProps,
  dragDisabled = true,
  containerRef,
  containerStyle,
  isDragging = false,
}: QuestionCardProps) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);

  const hasAnswer = hasQuestionAnswer(question.answer);
  const folderName = question.folder?.name ?? t("questions.unfiled");
  const dragLabel = onMoveUp || onMoveDown
    ? t("questions.dragQuestion")
    : t("questions.dragQuestionMove");

  return (
    <>
      <div
        ref={containerRef}
        style={containerStyle}
        className={cn(
          "border rounded-lg p-4 hover:bg-accent/50 transition-colors",
          isDragging && "opacity-60 shadow-lg",
        )}
        data-testid="question-card"
        data-question-id={question.id}
      >
        <div className="flex items-start gap-2">
          {onSelectedChange && (
            <input
              type="checkbox"
              className="mt-1 h-4 w-4 shrink-0 accent-primary"
              checked={selected}
              onChange={(event) => onSelectedChange(question.id, event.target.checked)}
              aria-label={t("questions.selectQuestion")}
              data-testid="question-select-checkbox"
            />
          )}
          <button
            type="button"
            className={cn(
              "mt-0.5 h-7 w-6 shrink-0 cursor-grab touch-none rounded text-muted-foreground opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing",
              dragDisabled && "cursor-not-allowed opacity-25",
            )}
            aria-label={dragLabel}
            title={dragLabel}
            {...dragHandleProps}
            disabled={dragDisabled}
          >
            <GripVertical className="h-4 w-4" />
          </button>
          <div className="min-w-0 flex-1">
            <div className="flex items-start justify-between gap-2">
              <button
                type="button"
                className="flex-1 text-left font-medium leading-6 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => onOpenFocus(question)}
                data-testid="question-open-focus"
              >
                {question.question}
              </button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-8 w-8 shrink-0 p-0"
                    aria-label={t("questions.questionActions")}
                    data-testid="question-actions-trigger"
                  >
                    <MoreHorizontal className="h-4 w-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={() => onEdit(question)} data-testid="question-edit-menu-item">
                    <Pencil className="mr-2 h-4 w-4" />{t("common.edit")}
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => onMove(question)}>
                    <FolderInput className="mr-2 h-4 w-4" />{t("questions.moveTo")}
                  </DropdownMenuItem>
                  {(onMoveUp || onMoveDown) && <DropdownMenuSeparator />}
                  {onMoveUp && (
                    <DropdownMenuItem onSelect={() => onMoveUp(question)}>
                      <ArrowUp className="mr-2 h-4 w-4" />{t("questions.moveUp")}
                    </DropdownMenuItem>
                  )}
                  {onMoveDown && (
                    <DropdownMenuItem onSelect={() => onMoveDown(question)}>
                      <ArrowDown className="mr-2 h-4 w-4" />{t("questions.moveDown")}
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    className="text-destructive"
                    onSelect={() => setShowDeleteDialog(true)}
                    data-testid="question-delete-menu-item"
                  >
                    <Trash2 className="mr-2 h-4 w-4" />{t("common.delete")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>

            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <Badge variant="outline" className={hasAnswer ? "" : "border-dashed"}>
                {hasAnswer ? t("questions.answerFilled") : t("questions.answerEmpty")}
              </Badge>
              {showFolder && (
                <Badge variant="secondary" data-testid="question-folder-badge">{folderName}</Badge>
              )}
            </div>

            {hasAnswer && (
              <Collapsible open={expanded} onOpenChange={setExpanded} className="mt-2">
                <CollapsibleTrigger asChild>
                  <Button type="button" variant="ghost" size="sm" className="gap-1 px-0" data-testid="question-answer-toggle">
                    <ChevronDown aria-hidden="true" className={`h-4 w-4 transition-transform ${expanded ? "rotate-180" : ""}`} />
                    <span>{t("questions.answer")}</span>
                    <span className="text-xs text-muted-foreground">{expanded ? t("questions.showLess") : t("questions.showMore")}</span>
                  </Button>
                </CollapsibleTrigger>
                <CollapsibleContent className="mt-2 text-sm text-muted-foreground prose prose-sm max-w-none dark:prose-invert">
                  <TipTapContentViewer content={question.answer!} />
                </CollapsibleContent>
              </Collapsible>
            )}

            {(tagEditor || !!question.tags?.length) && (
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                {question.tags?.map((tag) => (
                  <QuestionTagBadge key={tag.id}>{tag.label}</QuestionTagBadge>
                ))}
                {tagEditor && <QuestionTagPicker question={question} editor={tagEditor} />}
              </div>
            )}

            {question.createdVia && (
              <div className="mt-2">
                <Badge variant="outline" className="text-xs text-muted-foreground">
                  {t("questions.viaSource", { source: question.createdVia })}
                </Badge>
              </div>
            )}
          </div>
        </div>
      </div>

      <AlertDialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("questions.deleteQuestion")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("questions.deleteQuestionConfirm")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => onDelete(question.id)}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {t("common.delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
