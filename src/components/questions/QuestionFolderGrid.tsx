"use client";

import { Folder, FolderOpen, MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useI18n } from "@/i18n";
import type { QuestionFolderOverview, QuestionFolderSummary } from "@/models/questionFolder.model";

type QuestionFolderGridProps = {
  overview: QuestionFolderOverview;
  onOpenAll: () => void;
  onOpenUnfiled: () => void;
  onOpenFolder: (folderId: string) => void;
  onRenameFolder: (folder: QuestionFolderSummary) => void;
  onDeleteFolder: (folder: QuestionFolderSummary) => void;
};

function CountLine({ count, label }: { count: number; label: string }) {
  return <div className="mt-3 text-sm text-muted-foreground">{count} {label}</div>;
}

export function QuestionFolderGrid({
  overview,
  onOpenAll,
  onOpenUnfiled,
  onOpenFolder,
  onRenameFolder,
  onDeleteFolder,
}: QuestionFolderGridProps) {
  const { t } = useI18n();
  const cardClass = "flex min-h-28 w-full flex-col items-start rounded-lg border p-4 text-left transition-colors hover:bg-accent/50";

  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3" data-testid="question-folder-grid">
      <button type="button" className={cardClass} onClick={onOpenAll} data-testid="question-folder-all">
        <FolderOpen className="h-5 w-5 text-muted-foreground" />
        <div className="mt-3 font-medium">{t("questions.allQuestions")}</div>
        <CountLine count={overview.totalQuestions} label={t("questions.questionsLabel")} />
      </button>
      <button type="button" className={cardClass} onClick={onOpenUnfiled} data-testid="question-folder-unfiled">
        <Folder className="h-5 w-5 text-muted-foreground" />
        <div className="mt-3 font-medium">{t("questions.unfiled")}</div>
        <CountLine count={overview.unfiledCount} label={t("questions.questionsLabel")} />
      </button>
      {overview.folders.map((folder) => (
        <div key={folder.id} className="relative" data-testid="question-folder-card">
          <button type="button" className={cardClass} onClick={() => onOpenFolder(folder.id)}>
            <Folder className="h-5 w-5 text-muted-foreground" />
            <div className="mt-3 max-w-full truncate font-medium">{folder.name}</div>
            <CountLine count={folder.questionCount} label={t("questions.questionsLabel")} />
          </button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="absolute right-2 top-2 h-8 w-8 p-0"
                aria-label={t("questions.folderActions")}
              >
                <MoreHorizontal className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => onRenameFolder(folder)}>
                <Pencil className="mr-2 h-4 w-4" />{t("questions.renameFolder")}
              </DropdownMenuItem>
              <DropdownMenuItem className="text-destructive" onSelect={() => onDeleteFolder(folder)}>
                <Trash2 className="mr-2 h-4 w-4" />{t("questions.deleteFolder")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      ))}
    </div>
  );
}
