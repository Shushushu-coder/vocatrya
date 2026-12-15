"use client";

import { useRouter } from "next/navigation";
import { useMemo, useRef, useState } from "react";
import { AlertTriangle, Loader2, Sparkles } from "lucide-react";
import {
  createDeckFromAiDraftAction,
  generateDeckAiDraftAction,
} from "@/actions/deckAi.actions";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { useI18n } from "@/i18n";
import {
  DECK_AI_FREE_TEXT_MAX_CHARS,
  type DeckAiDraft,
  type DeckAiSourceInput,
  type DeckAiSourceKind,
  type DeckAiSourceOptions,
} from "@/lib/decks/aiDraft";
import type { DeckSourceType, PresentationDeckDTO } from "@/lib/decks/types";
import { toastError, toastSuccess } from "@/lib/toast";

interface DeckAiWizardProps {
  sourceOptions: DeckAiSourceOptions;
  initialOpen?: boolean;
  initialSourceType?: DeckSourceType | null;
  initialSourceId?: string | null;
  initialSourceMissing?: boolean;
  onCreated?: (deck: PresentationDeckDTO) => void;
}

function clipPreview(value: string, max = 260): string {
  const compact = value.trim().replace(/\s+/g, " ");
  return compact.length > max ? `${compact.slice(0, max)}…` : compact;
}

export function DeckAiWizard({
  sourceOptions,
  initialOpen = false,
  initialSourceType = null,
  initialSourceId = null,
  initialSourceMissing = false,
  onCreated,
}: DeckAiWizardProps) {
  const { t, formatDateTime } = useI18n();
  const router = useRouter();
  const validInitialMaterial =
    initialSourceType === "CAREER_MATERIAL" &&
    sourceOptions.careerMaterials.some((item) => item.id === initialSourceId)
      ? initialSourceId
      : "";
  const validInitialInterview =
    initialSourceType === "INTERVIEW_DEBRIEF" &&
    sourceOptions.interviewDebriefs.some((item) => item.id === initialSourceId)
      ? initialSourceId
      : "";
  const [open, setOpen] = useState(initialOpen);
  const [kind, setKind] = useState<DeckAiSourceKind>(
    validInitialMaterial
      ? "CAREER_MATERIAL"
      : validInitialInterview
        ? "INTERVIEW_DEBRIEF"
        : initialSourceType === "CAREER_MATERIAL" || initialSourceType === "INTERVIEW_DEBRIEF"
          ? initialSourceType
          : "CAREER_MATERIAL",
  );
  const [materialId, setMaterialId] = useState(validInitialMaterial ?? "");
  const [interviewId, setInterviewId] = useState(validInitialInterview ?? "");
  const [freeText, setFreeText] = useState("");
  const [draft, setDraft] = useState<DeckAiDraft | null>(null);
  const [draftSource, setDraftSource] = useState<{
    sourceType: DeckSourceType | null;
    sourceId: string | null;
  } | null>(null);
  const [generating, setGenerating] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const missingInitialSource = initialSourceMissing && !materialId && !interviewId;

  const sourceInput = useMemo((): DeckAiSourceInput | null => {
    if (kind === "FREE_TEXT") {
      const text = freeText.trim();
      return text ? { kind, text } : null;
    }
    if (kind === "CAREER_MATERIAL") {
      return materialId ? { kind, sourceId: materialId } : null;
    }
    return interviewId ? { kind, sourceId: interviewId } : null;
  }, [freeText, interviewId, kind, materialId]);
  const generationVersionRef = useRef(0);

  const clearGenerated = () => {
    generationVersionRef.current += 1;
    setDraft(null);
    setDraftSource(null);
    setError(null);
  };

  const localizedError = (code: string | undefined, fallback: string | undefined): string => {
    if (!code) return fallback ?? t("decks.ai.errors.UNKNOWN");
    if (
      [
        "DECK_SOURCE_NOT_FOUND",
        "DECK_SOURCE_ARCHIVED",
        "DECK_SOURCE_UNSUPPORTED",
        "DECK_SOURCE_NOT_COMPLETED",
        "DECK_SOURCE_INVALID",
        "DECK_AI_INPUT_INVALID",
        "DECK_CONTENT_INVALID",
        "DECK_CONTENT_TOO_LARGE",
        "STRUCTURED_OUTPUT_PARSE_FAILED",
        "STRUCTURED_OUTPUT_SCHEMA_FAILED",
      ].includes(code)
    ) {
      return t(`decks.ai.errors.${code}`);
    }
    return fallback?.trim()
      ? t("decks.ai.errors.EXECUTION_WITH_DETAIL", { code, detail: fallback })
      : t("decks.ai.errors.EXECUTION", { code });
  };

  const generate = async () => {
    if (!sourceInput || generating) return;
    const inputSnapshot = sourceInput;
    const generationVersion = generationVersionRef.current;
    setGenerating(true);
    setError(null);
    setDraft(null);
    setDraftSource(null);
    try {
      const result = await generateDeckAiDraftAction({ source: inputSnapshot });
      if (generationVersionRef.current !== generationVersion) return;
      if (!result.success || !result.data) {
        const failure = result.success ? { message: undefined, code: undefined } : result;
        setError(localizedError(failure.code, failure.message));
        return;
      }
      const outcome = result.data;
      if (outcome.status === "NOT_CONFIGURED") {
        setError(t("decks.ai.errors.NOT_CONFIGURED"));
        return;
      }
      if (outcome.status === "INVALID_ASSIGNMENT") {
        setError(t("decks.ai.errors.INVALID_ASSIGNMENT", { code: outcome.code }));
        return;
      }
      setDraft(outcome.draft);
      setDraftSource(
        inputSnapshot.kind === "FREE_TEXT"
          ? { sourceType: null, sourceId: null }
          : { sourceType: inputSnapshot.kind, sourceId: inputSnapshot.sourceId },
      );
    } catch {
      if (generationVersionRef.current === generationVersion) {
        setError(t("decks.ai.errors.UNKNOWN"));
      }
    } finally {
      setGenerating(false);
    }
  };

  const createDeck = async () => {
    if (!draft || !draftSource || creating) return;
    setCreating(true);
    try {
      const result = await createDeckFromAiDraftAction({
        draft,
        sourceType: draftSource.sourceType,
        sourceId: draftSource.sourceId,
      });
      if (!result.success || !result.data) {
        const failure = result.success ? { message: undefined, code: undefined } : result;
        const message = localizedError(failure.code, failure.message);
        setError(message);
        toastError(message, t("decks.ai.createErrorTitle"));
        return;
      }
      onCreated?.(result.data);
      setOpen(false);
      toastSuccess(t("decks.ai.created"));
      router.push(`/dashboard/extensions/decks/${result.data.id}`);
    } catch {
      setError(t("decks.ai.errors.UNKNOWN"));
      toastError(t("decks.ai.errors.UNKNOWN"), t("decks.ai.createErrorTitle"));
    } finally {
      setCreating(false);
    }
  };

  const sourceSelector = (
    <>
      <TabsContent value="CAREER_MATERIAL" className="space-y-2">
        {sourceOptions.careerMaterials.length === 0 ? (
          <div className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
            {t("decks.ai.noCareerMaterials")}
          </div>
        ) : (
          <Select
            value={materialId}
            onValueChange={(value) => {
              setMaterialId(value);
              clearGenerated();
            }}
          >
            <SelectTrigger data-testid="deck-ai-career-source" aria-label={t("decks.ai.careerMaterialLabel")}>
              <SelectValue placeholder={t("decks.ai.careerMaterialPlaceholder")} />
            </SelectTrigger>
            <SelectContent>
              {sourceOptions.careerMaterials.map((item) => (
                <SelectItem key={item.id} value={item.id}>
                  {item.title} · {t(`decks.ai.materialTypes.${item.type}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </TabsContent>
      <TabsContent value="INTERVIEW_DEBRIEF" className="space-y-2">
        {sourceOptions.interviewDebriefs.length === 0 ? (
          <div className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
            {t("decks.ai.noInterviewDebriefs")}
          </div>
        ) : (
          <Select
            value={interviewId}
            onValueChange={(value) => {
              setInterviewId(value);
              clearGenerated();
            }}
          >
            <SelectTrigger data-testid="deck-ai-interview-source" aria-label={t("decks.ai.interviewDebriefLabel")}>
              <SelectValue placeholder={t("decks.ai.interviewDebriefPlaceholder")} />
            </SelectTrigger>
            <SelectContent>
              {sourceOptions.interviewDebriefs.map((item) => (
                <SelectItem key={item.id} value={item.id}>
                  {item.company} / {item.jobTitle} / {item.label} · {formatDateTime(item.completedAt)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </TabsContent>
      <TabsContent value="FREE_TEXT" className="space-y-2">
        <Label htmlFor="deck-ai-free-text">{t("decks.ai.freeTextLabel")}</Label>
        <Textarea
          id="deck-ai-free-text"
          data-testid="deck-ai-free-text"
          value={freeText}
          maxLength={DECK_AI_FREE_TEXT_MAX_CHARS}
          className="min-h-36 resize-y"
          placeholder={t("decks.ai.freeTextPlaceholder")}
          onChange={(event) => {
            setFreeText(event.target.value);
            clearGenerated();
          }}
        />
        <div className="text-right text-xs text-muted-foreground">
          {freeText.length} / {DECK_AI_FREE_TEXT_MAX_CHARS}
        </div>
      </TabsContent>
    </>
  );

  return (
    <>
      <Button type="button" variant="outline" data-testid="deck-ai-open" onClick={() => setOpen(true)}>
        <Sparkles className="h-4 w-4" />
        {t("decks.ai.trigger")}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[88vh] max-w-4xl overflow-y-auto" data-testid="deck-ai-wizard">
          <DialogHeader>
            <DialogTitle>{t("decks.ai.title")}</DialogTitle>
            <DialogDescription>{t("decks.ai.description")}</DialogDescription>
          </DialogHeader>

          {missingInitialSource ? (
            <Alert variant="destructive">
              <AlertTriangle className="h-4 w-4" />
              <AlertTitle>{t("decks.ai.preselectMissingTitle")}</AlertTitle>
              <AlertDescription>{t("decks.ai.preselectMissingDescription")}</AlertDescription>
            </Alert>
          ) : null}

          <div className="space-y-3">
            <Label>{t("decks.ai.sourceLabel")}</Label>
            <Tabs
              value={kind}
              onValueChange={(value) => {
                setKind(value as DeckAiSourceKind);
                clearGenerated();
              }}
            >
              <TabsList className="grid w-full grid-cols-3">
                <TabsTrigger value="CAREER_MATERIAL">{t("decks.ai.sourceTypes.CAREER_MATERIAL")}</TabsTrigger>
                <TabsTrigger value="INTERVIEW_DEBRIEF">{t("decks.ai.sourceTypes.INTERVIEW_DEBRIEF")}</TabsTrigger>
                <TabsTrigger value="FREE_TEXT">{t("decks.ai.sourceTypes.FREE_TEXT")}</TabsTrigger>
              </TabsList>
              {sourceSelector}
            </Tabs>
          </div>

          {error ? (
            <Alert variant="destructive" data-testid="deck-ai-error">
              <AlertTriangle className="h-4 w-4" />
              <AlertTitle>{t("decks.ai.errorTitle")}</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}

          {draft ? (
            <section className="space-y-3 rounded-lg border bg-muted/20 p-3" data-testid="deck-ai-draft-preview">
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-base font-semibold">{draft.title}</div>
                  <div className="mt-1 text-xs text-muted-foreground">
                    {t("decks.ai.slideCount", { count: draft.slides.length })}
                  </div>
                </div>
                <Badge variant="secondary">{t(`decks.categories.${draft.category}`)}</Badge>
                <Badge variant="outline">{t(`decks.themes.${draft.themeId}`)}</Badge>
              </div>
              <div className="space-y-2">
                {draft.slides.map((slide, index) => (
                  <article key={slide.id} className="rounded-md border bg-card p-3" data-testid={`deck-ai-draft-slide-${index + 1}`}>
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="outline">{t(`decks.layouts.${slide.layout}`)}</Badge>
                      <div className="min-w-0 flex-1 truncate font-medium">{slide.title}</div>
                    </div>
                    <p className="mt-2 text-sm text-muted-foreground">{slide.takeaway}</p>
                    <div className="mt-2 grid gap-2 text-xs md:grid-cols-2">
                      <div className="rounded bg-muted/50 p-2">
                        <div className="mb-1 font-medium">{t("decks.editor.speakerNotes")}</div>
                        <div className="whitespace-pre-wrap text-muted-foreground">{clipPreview(slide.speakerNotes)}</div>
                      </div>
                      <div className="rounded bg-muted/50 p-2">
                        <div className="mb-1 font-medium">{t("decks.editor.defenseNotes")}</div>
                        <div className="whitespace-pre-wrap text-muted-foreground">
                          {slide.defenseNotes.trim() ? clipPreview(slide.defenseNotes) : t("decks.ai.noDefenseNotes")}
                        </div>
                      </div>
                    </div>
                  </article>
                ))}
              </div>
            </section>
          ) : null}

          <DialogFooter className="gap-2 sm:justify-between">
            <div className="text-left text-xs text-muted-foreground">
              {t("decks.ai.privacyHint")}
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => setOpen(false)}>
                {t("common.cancel")}
              </Button>
              {draft ? (
                <Button type="button" data-testid="deck-ai-create" disabled={creating} onClick={() => void createDeck()}>
                  {creating ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                  {creating ? t("decks.ai.creating") : t("decks.ai.confirmCreate")}
                </Button>
              ) : (
                <Button type="button" data-testid="deck-ai-generate" disabled={!sourceInput || generating} onClick={() => void generate()}>
                  {generating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
                  {generating ? t("decks.ai.generating") : t("decks.ai.generate")}
                </Button>
              )}
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
