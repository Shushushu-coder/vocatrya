"use client";
import type { TagEditor } from "./QuestionTagPicker";
import { Question } from "@/models/question.model";
import { QuestionCard } from "./QuestionCard";
import {
  QuestionSortableList,
  useQuestionMoveOnlyDrag,
  useQuestionReorderDrag,
} from "./QuestionOrderDnd";
import { useI18n } from "@/i18n";

type QuestionListProps = {
  questions: Question[];
  tagEditor?: TagEditor;
  onEdit: (question: Question) => void;
  onDelete: (questionId: string) => void;
  onMove: (question: Question) => void;
  onOpenFocus: (question: Question) => void;
  onMoveUp?: (question: Question) => void;
  onMoveDown?: (question: Question) => void;
  showFolder?: boolean;
  selectedIds?: Set<string>;
  onSelectedChange?: (questionId: string, selected: boolean) => void;
  dragMode?: "reorder" | "move";
  dragDisabled?: boolean;
};

type RowProps = {
  question: Question;
  disabled: boolean;
  cardProps: Omit<
    QuestionListProps,
    "questions" | "dragMode" | "dragDisabled" | "selectedIds"
  > & {
    selected: boolean;
  };
};

function ReorderableQuestionRow({ question, disabled, cardProps }: RowProps) {
  const drag = useQuestionReorderDrag(question.id, disabled);
  return (
    <QuestionCard
      question={question}
      {...cardProps}
      dragDisabled={disabled}
      dragHandleProps={drag.handleProps}
      containerRef={drag.setNodeRef}
      containerStyle={drag.style}
      isDragging={drag.isDragging}
    />
  );
}

function MoveOnlyQuestionRow({ question, disabled, cardProps }: RowProps) {
  const drag = useQuestionMoveOnlyDrag(question.id, disabled);
  return (
    <QuestionCard
      question={question}
      {...cardProps}
      dragDisabled={disabled}
      dragHandleProps={drag.handleProps}
      containerRef={drag.setNodeRef}
      containerStyle={drag.style}
      isDragging={drag.isDragging}
    />
  );
}

export function QuestionList({
  questions,
  tagEditor,
  onEdit,
  onDelete,
  onMove,
  onOpenFocus,
  onMoveUp,
  onMoveDown,
  showFolder = false,
  selectedIds,
  onSelectedChange,
  dragMode = "move",
  dragDisabled = true,
}: QuestionListProps) {
  const { t } = useI18n();
  if (questions.length === 0) {
    return (
      <div className="text-center py-8 text-muted-foreground">
        {t("questions.emptyState")}
      </div>
    );
  }

  const rows = questions.map((question) => {
    const cardProps = {
      tagEditor,
      onEdit,
      onDelete,
      onMove,
      onOpenFocus,
      onMoveUp,
      onMoveDown,
      showFolder,
      onSelectedChange,
      selected: selectedIds?.has(question.id) ?? false,
    };
    return dragMode === "reorder" ? (
      <ReorderableQuestionRow
        key={question.id}
        question={question}
        disabled={dragDisabled}
        cardProps={cardProps}
      />
    ) : (
      <MoveOnlyQuestionRow
        key={question.id}
        question={question}
        disabled={dragDisabled}
        cardProps={cardProps}
      />
    );
  });

  return (
    <div className="space-y-3" data-testid="question-list-region">
      <QuestionSortableList ids={questions.map((question) => question.id)} enabled={dragMode === "reorder"}>
        {rows}
      </QuestionSortableList>
    </div>
  );
}
