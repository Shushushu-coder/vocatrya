"use client";

import { ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { TipTapContentViewer } from "@/components/TipTapContentViewer";
import { useI18n } from "@/i18n";
import { hasQuestionAnswer } from "@/lib/questions/questionAnswer";
import type { Question } from "@/models/question.model";
import { useEffect, useState } from "react";

type QuestionFocusDialogProps = {
  question: Question | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  position: number;
  total: number;
  canPrevious: boolean;
  canNext: boolean;
  onPrevious: () => void;
  onNext: () => void;
};

export function QuestionFocusDialog({
  question,
  open,
  onOpenChange,
  position,
  total,
  canPrevious,
  canNext,
  onPrevious,
  onNext,
}: QuestionFocusDialogProps) {
  const { t } = useI18n();
  const [answerOpen, setAnswerOpen] = useState(false);

  useEffect(() => {
    setAnswerOpen(false);
  }, [question?.id]);

  const answered = hasQuestionAnswer(question?.answer);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-3xl max-h-[88vh] overflow-hidden border-none p-0 shadow-2xl backdrop-blur-sm"
        overlayClassName="backdrop-blur-md"
        data-testid="question-focus-dialog"
      >
        <div className="flex max-h-[88vh] flex-col bg-background/95 backdrop-blur-sm">
          <DialogHeader className="border-b px-6 py-4">
            <div className="flex items-center justify-between gap-3 pr-8">
              <div>
                <DialogTitle>{t("questions.focusTitle")}</DialogTitle>
                <DialogDescription>
                  {t("questions.focusPosition", { position: position + 1, total })}
                </DialogDescription>
              </div>
              <div className="flex items-center gap-2">
                <Button type="button" variant="outline" size="sm" onClick={onPrevious} disabled={!canPrevious} data-testid="question-focus-previous">
                  <ChevronLeft className="mr-1 h-4 w-4" />{t("questions.previousQuestion")}
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={onNext} disabled={!canNext} data-testid="question-focus-next">
                  {t("questions.nextQuestion")}<ChevronRight className="ml-1 h-4 w-4" />
                </Button>
              </div>
            </div>
          </DialogHeader>
          <div className="flex-1 overflow-y-auto px-6 py-5">
            {question && (
              <div className="space-y-5">
                <div className="whitespace-pre-wrap text-lg font-medium leading-8" data-testid="question-focus-text">
                  {question.question}
                </div>
                <Collapsible open={answerOpen} onOpenChange={setAnswerOpen}>
                  <CollapsibleTrigger asChild>
                    <Button type="button" variant="outline" className="gap-2" data-testid="question-focus-answer-toggle">
                      <ChevronDown className={`h-4 w-4 transition-transform ${answerOpen ? "rotate-180" : ""}`} />
                      {t("questions.answer")}
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent className="mt-4 rounded-lg border p-4 text-sm prose prose-sm max-w-none dark:prose-invert">
                    {answered ? (
                      <TipTapContentViewer content={question.answer!} />
                    ) : (
                      <div className="text-muted-foreground">{t("questions.answerEmptyState")}</div>
                    )}
                  </CollapsibleContent>
                </Collapsible>
              </div>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
