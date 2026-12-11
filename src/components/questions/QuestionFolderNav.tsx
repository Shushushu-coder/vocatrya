"use client";

import { useDroppable } from "@dnd-kit/core";
import { LayoutGrid } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useI18n } from "@/i18n";
import type { QuestionFolderOverview, QuestionScope } from "@/models/questionFolder.model";
import { questionFolderDropId } from "./QuestionOrderDnd";

type QuestionFolderNavProps = {
  overview: QuestionFolderOverview;
  currentScope: QuestionScope;
  onSelect: (scope: QuestionScope) => void;
  onOpenHome: () => void;
};

function FolderNavButton({
  dropTarget,
  active,
  onClick,
  children,
}: {
  dropTarget: "all" | "unfiled" | string;
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  const { setNodeRef, isOver } = useDroppable({
    id: questionFolderDropId(dropTarget),
  });
  return (
    <Button
      ref={setNodeRef}
      type="button"
      size="sm"
      variant="outline"
      className={cn(
        "h-8 shrink-0 gap-1 text-xs",
        active ? "border-primary bg-primary/10 text-primary" : "",
        isOver && dropTarget !== "all" ? "border-primary ring-2 ring-primary/30" : "",
      )}
      onClick={onClick}
      data-folder-target={dropTarget}
    >
      {children}
    </Button>
  );
}

export function QuestionFolderNav({ overview, currentScope, onSelect, onOpenHome }: QuestionFolderNavProps) {
  const { t } = useI18n();

  return (
    <div className="mb-3 flex gap-2 overflow-x-auto pb-1" data-testid="question-folder-nav">
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="h-8 shrink-0 gap-1 px-2 text-xs"
        onClick={onOpenHome}
        aria-label={t("questions.folderHome")}
        title={t("questions.folderHome")}
        data-testid="question-folder-home"
      >
        <LayoutGrid className="h-3.5 w-3.5" />
      </Button>
      <FolderNavButton
        dropTarget="all"
        active={currentScope.kind === "all"}
        onClick={() => onSelect({ kind: "all" })}
      >
        {t("questions.allQuestions")}
        <span className="text-muted-foreground">{overview.totalQuestions}</span>
      </FolderNavButton>
      <FolderNavButton
        dropTarget="unfiled"
        active={currentScope.kind === "unfiled"}
        onClick={() => onSelect({ kind: "unfiled" })}
      >
        {t("questions.unfiled")}
        <span className="text-muted-foreground">{overview.unfiledCount}</span>
      </FolderNavButton>
      {overview.folders.map((folder) => (
        <FolderNavButton
          key={folder.id}
          dropTarget={folder.id}
          active={currentScope.kind === "folder" && currentScope.id === folder.id}
          onClick={() => onSelect({ kind: "folder", id: folder.id })}
        >
          <span className="max-w-36 truncate">{folder.name}</span>
          <span className="text-muted-foreground">{folder.questionCount}</span>
        </FolderNavButton>
      ))}
    </div>
  );
}
