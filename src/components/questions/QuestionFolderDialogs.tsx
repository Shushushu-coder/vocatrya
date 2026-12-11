"use client";

import { useEffect, useState } from "react";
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
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/i18n";
import type { QuestionFolderSummary } from "@/models/questionFolder.model";

const UNFILED_VALUE = "__unfiled__";

type QuestionFolderDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  folder?: QuestionFolderSummary | null;
  onSubmit: (name: string) => void;
  pending?: boolean;
};

export function QuestionFolderDialog({ open, onOpenChange, folder, onSubmit, pending }: QuestionFolderDialogProps) {
  const { t } = useI18n();
  const [name, setName] = useState("");

  useEffect(() => {
    if (open) setName(folder?.name ?? "");
  }, [open, folder]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{folder ? t("questions.renameFolder") : t("questions.newFolder")}</DialogTitle>
          <DialogDescription>{t("questions.folderDialogDescription")}</DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit(name);
          }}
          className="space-y-4"
        >
          <Input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={t("questions.folderNamePlaceholder")}
            maxLength={80}
            autoFocus
            data-testid="question-folder-name-input"
          />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>{t("common.cancel")}</Button>
            <Button type="submit" disabled={pending || !name.trim()}>{t("common.save")}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type DeleteQuestionFolderDialogProps = {
  folder: QuestionFolderSummary | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
};

export function DeleteQuestionFolderDialog({ folder, open, onOpenChange, onConfirm }: DeleteQuestionFolderDialogProps) {
  const { t } = useI18n();
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("questions.deleteFolder")}</AlertDialogTitle>
          <AlertDialogDescription>
            {t("questions.deleteFolderConfirm", {
              name: folder?.name ?? "",
              count: folder?.totalQuestionCount ?? 0,
            })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
          <AlertDialogAction
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            onClick={onConfirm}
          >
            {t("common.delete")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

type MoveQuestionsDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  folders: QuestionFolderSummary[];
  questionCount: number;
  initialFolderId?: string | null;
  onSubmit: (folderId: string | null) => void;
  pending?: boolean;
};

export function MoveQuestionsDialog({
  open,
  onOpenChange,
  folders,
  questionCount,
  initialFolderId = null,
  onSubmit,
  pending,
}: MoveQuestionsDialogProps) {
  const { t } = useI18n();
  const [target, setTarget] = useState(initialFolderId ?? UNFILED_VALUE);

  useEffect(() => {
    if (open) setTarget(initialFolderId ?? UNFILED_VALUE);
  }, [open, initialFolderId]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("questions.moveQuestions")}</DialogTitle>
          <DialogDescription>{t("questions.moveQuestionsDescription", { count: questionCount })}</DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit(target === UNFILED_VALUE ? null : target);
          }}
          className="space-y-4"
        >
          <select
            className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
            value={target}
            onChange={(event) => setTarget(event.target.value)}
            aria-label={t("questions.targetFolder")}
            data-testid="move-questions-target"
          >
            <option value={UNFILED_VALUE}>{t("questions.unfiled")}</option>
            {folders.map((folder) => (
              <option key={folder.id} value={folder.id}>{folder.name}</option>
            ))}
          </select>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>{t("common.cancel")}</Button>
            <Button type="submit" disabled={pending}>{t("questions.move")}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
