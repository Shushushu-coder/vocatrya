"use client";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { createQuestion, updateQuestion } from "@/actions/question.actions";
import { Loader } from "lucide-react";
import { Button } from "../ui/button";
import { useForm } from "react-hook-form";
import { useCallback, useEffect, useState, useTransition } from "react";
import { AddQuestionFormSchema } from "@/models/addQuestionForm.schema";
import { zodResolver } from "@hookform/resolvers/zod";
import { Question } from "@/models/question.model";
import { Tag } from "@/models/job.model";
import { z } from "zod";
import { toastSuccess, toastError } from "@/lib/toast";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "../ui/form";
import { Input } from "../ui/input";
import TiptapEditor from "../TiptapEditor";
import { TagInput } from "../myjobs/TagInput";
import { useI18n } from "@/i18n";

type QuestionFormProps = {
  availableTags: Tag[];
  folders: { id: string; name: string }[];
  currentFolderId?: string | null;
  editQuestion?: Question | null;
  resetEditQuestion: () => void;
  onQuestionSaved: () => void;
  dialogOpen: boolean;
  setDialogOpen: (open: boolean) => void;
};

export function QuestionForm({
  availableTags,
  folders,
  currentFolderId = null,
  editQuestion,
  resetEditQuestion,
  onQuestionSaved,
  dialogOpen,
  setDialogOpen,
}: QuestionFormProps) {
  const { t } = useI18n();
  const [isPending, startTransition] = useTransition();
  const [localAvailableTags, setLocalAvailableTags] =
    useState<Tag[]>(availableTags);
  const form = useForm<z.infer<typeof AddQuestionFormSchema>>({
    resolver: zodResolver(AddQuestionFormSchema),
    defaultValues: {
      question: "",
      answer: "",
      tagIds: [],
      folderId: currentFolderId,
    },
  });

  const { reset } = form;
  const blankValues = useCallback(() => ({
    question: "",
    answer: "",
    tagIds: [],
    folderId: currentFolderId,
  }), [currentFolderId]);

  useEffect(() => {
    if (editQuestion) {
      reset({
        id: editQuestion.id,
        question: editQuestion.question,
        answer: editQuestion.answer || "",
        tagIds: editQuestion.tags?.map((t) => t.id) || [],
        folderId: editQuestion.folderId ?? null,
      });
      // Merge the question's own tags into the local pool so they're
      // selectable/visible even if they aren't in the availableTags prop yet
      // (e.g. just created in the Add dialog earlier in this page session).
      if (editQuestion.tags && editQuestion.tags.length > 0) {
        setLocalAvailableTags((prev) => {
          const existing = new Set(prev.map((t) => t.id));
          const incoming = editQuestion.tags!.filter(
            (t) => !existing.has(t.id),
          );
          return incoming.length > 0 ? [...prev, ...incoming] : prev;
        });
      }
    } else {
      reset(blankValues());
    }
  }, [editQuestion, reset, blankValues]);

  function onSubmit(data: z.infer<typeof AddQuestionFormSchema>) {
    startTransition(async () => {
      const { success, message } = editQuestion
        ? await updateQuestion(data)
        : await createQuestion(data);

      if (success) {
        toastSuccess(
          editQuestion
            ? t("questions.questionUpdated")
            : t("questions.questionCreated"),
        );
        reset(blankValues());
        setDialogOpen(false);
        resetEditQuestion();
        onQuestionSaved();
      } else {
        toastError(message);
      }
    });
  }

  const pageTitle = editQuestion
    ? t("questions.editQuestion")
    : t("questions.addQuestion");
  const pageDescription = editQuestion
    ? t("questions.editQuestionDescription")
    : t("questions.addQuestionDescription");

  const closeDialog = () => {
    reset(blankValues());
    resetEditQuestion();
    setDialogOpen(false);
  };

  return (
    <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
      <DialogContent className="sm:max-w-[725px] max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle data-testid="question-form-dialog-title">
              {pageTitle}
            </DialogTitle>
            <DialogDescription>{pageDescription}</DialogDescription>
          </DialogHeader>
          <Form {...form}>
            <form
              onSubmit={form.handleSubmit(onSubmit)}
              className="grid grid-cols-1 gap-4 p-4"
            >
              <FormField
                control={form.control}
                name="question"
                render={({ field }) => (
                  <FormItem className="flex flex-col">
                    <FormLabel>{t("questions.questionRequired")}</FormLabel>
                    <FormControl>
                      <Input
                        placeholder={t("questions.questionPlaceholder")}
                        {...field}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />

              <FormField
                control={form.control}
                name="folderId"
                render={({ field }) => (
                  <FormItem className="flex flex-col">
                    <FormLabel>{t("questions.folder")}</FormLabel>
                    <FormControl>
                      <select
                        className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                        value={field.value ?? "__unfiled__"}
                        onChange={(event) => field.onChange(event.target.value === "__unfiled__" ? null : event.target.value)}
                        data-testid="question-folder-select"
                      >
                        <option value="__unfiled__">{t("questions.unfiled")}</option>
                        {folders.map((folder) => (
                          <option key={folder.id} value={folder.id}>{folder.name}</option>
                        ))}
                      </select>
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />

              <FormField
                control={form.control}
                name="tagIds"
                render={({ field }) => (
                  <FormItem className="flex flex-col">
                    <FormLabel>{t("questions.skillTags")}</FormLabel>
                    <FormControl>
                      <TagInput
                        availableTags={localAvailableTags}
                        selectedTagIds={field.value || []}
                        onChange={field.onChange}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />

              <FormField
                control={form.control}
                name="answer"
                render={({ field }) => (
                  <FormItem className="flex flex-col">
                    <FormLabel>{t("questions.answerRequired")}</FormLabel>
                    <FormControl>
                      <TiptapEditor field={field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />

              <DialogFooter>
                <Button
                  type="reset"
                  variant="outline"
                  className="mt-2 md:mt-0"
                  onClick={closeDialog}
                >
                  {t("common.cancel")}
                </Button>
                <Button disabled={isPending} aria-busy={isPending} type="submit">
                  {t("common.save")}
                  {isPending && (
                    <Loader className="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none ml-2" />
                  )}
                </Button>
              </DialogFooter>
            </form>
          </Form>
      </DialogContent>
    </Dialog>
  );
}
