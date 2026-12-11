"use client";

import type { ReactNode } from "react";
import {
  DndContext,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { useDraggable } from "@dnd-kit/core";
import { CSS } from "@dnd-kit/utilities";
import { APP_CONSTANTS } from "@/lib/constants";
import { resolvePageAfterQuestionId } from "@/lib/questions/questionOrder";
import type { Question } from "@/models/question.model";

export const QUESTION_FOLDER_DROP_PREFIX = "question-folder-drop:";

export function questionFolderDropId(target: "all" | "unfiled" | string): string {
  return `${QUESTION_FOLDER_DROP_PREFIX}${target}`;
}

export function parseQuestionFolderDropId(id: string): "all" | "unfiled" | string | null {
  if (!id.startsWith(QUESTION_FOLDER_DROP_PREFIX)) return null;
  return id.slice(QUESTION_FOLDER_DROP_PREFIX.length);
}

export type QuestionDropResolution =
  | { type: "move"; questionId: string; targetFolderId: string | null }
  | { type: "reorder"; questionId: string; afterQuestionId: string | null };

// Pure drop resolution keeps the dnd wiring small and lets the no-write
// boundaries (All, original folder, cross-page, non-reorderable lists) be tested
// without simulating browser pointer geometry.
export function resolveQuestionDrop({
  questions,
  activeId,
  overId,
  canReorder,
  pageSize,
}: {
  questions: Pick<Question, "id" | "folderId">[];
  activeId: string;
  overId: string;
  canReorder: boolean;
  pageSize: number;
}): QuestionDropResolution | null {
  if (activeId === overId) return null;
  const question = questions.find((row) => row.id === activeId);
  if (!question) return null;

  const folderTarget = parseQuestionFolderDropId(overId);
  if (folderTarget != null) {
    if (folderTarget === "all") return null;
    const targetFolderId = folderTarget === "unfiled" ? null : folderTarget;
    if ((question.folderId ?? null) === targetFolderId) return null;
    return { type: "move", questionId: activeId, targetFolderId };
  }

  if (!canReorder) return null;
  const afterQuestionId = resolvePageAfterQuestionId(questions, activeId, overId, pageSize);
  return afterQuestionId === undefined
    ? null
    : { type: "reorder", questionId: activeId, afterQuestionId };
}

// One DndContext covers both same-scope card sorting and drops onto the
// persistent folder navigation. The 8px activation distance intentionally
// matches the jobs list so ordinary clicks/text selection do not become drags.
export function QuestionOrderDndProvider({
  questions,
  canReorder,
  onReorderQuestion,
  onMoveQuestionToFolder,
  children,
}: {
  questions: Question[];
  canReorder: boolean;
  onReorderQuestion: (questionId: string, afterQuestionId: string | null) => void;
  onMoveQuestionToFolder: (questionId: string, targetFolderId: string | null) => void;
  children: ReactNode;
}) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
  );

  const onDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const activeId = String(active.id);
    const overId = String(over.id);
    const resolution = resolveQuestionDrop({
      questions,
      activeId,
      overId,
      canReorder,
      pageSize: APP_CONSTANTS.RECORDS_PER_PAGE,
    });
    if (resolution?.type === "move") {
      onMoveQuestionToFolder(resolution.questionId, resolution.targetFolderId);
    } else if (resolution?.type === "reorder") {
      onReorderQuestion(resolution.questionId, resolution.afterQuestionId);
    }
  };

  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
      {children}
    </DndContext>
  );
}

export function QuestionSortableList({
  ids,
  enabled,
  children,
}: {
  ids: string[];
  enabled: boolean;
  children: ReactNode;
}) {
  if (!enabled) return <>{children}</>;
  return (
    <SortableContext items={ids} strategy={verticalListSortingStrategy}>
      {children}
    </SortableContext>
  );
}

// Manual-order scopes use sortable wiring; all other scopes use a plain
// draggable so cards can still be dropped onto folder navigation without
// implying that the visible filtered/aggregate result is manually reorderable.
export function useQuestionReorderDrag(id: string, disabled: boolean) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id, disabled });
  return {
    setNodeRef,
    isDragging,
    style: {
      transform: CSS.Transform.toString(transform),
      transition: transition ?? undefined,
    },
    handleProps: { ...attributes, ...listeners },
  };
}

export function useQuestionMoveOnlyDrag(id: string, disabled: boolean) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    isDragging,
  } = useDraggable({ id, disabled });
  return {
    setNodeRef,
    isDragging,
    style: {
      transform: CSS.Translate.toString(transform),
    },
    handleProps: { ...attributes, ...listeners },
  };
}
