"use client";

import { useEffect, useState } from "react";
import { Loader2, Sparkles } from "lucide-react";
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
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { useI18n } from "@/i18n";
import { toastError, toastInfo } from "@/lib/toast";
import type { PatrolSourceDTO } from "@/lib/patrol/service";
import {
  createPatrolSourceAction,
  previewPatrolKeywordExpansionAction,
  updatePatrolSourceAction,
} from "@/actions/patrol.actions";
import { ChipInput } from "./ChipInput";

type MatchMode = "STRICT" | "RELATED";

type FormState = {
  companyName: string;
  listUrl: string;
  seedKeywords: string[];
  matchMode: MatchMode;
  locations: string[];
  strictTerms: string[];
  relatedTerms: string[];
};

const emptyForm: FormState = {
  companyName: "",
  listUrl: "",
  seedKeywords: [],
  matchMode: "RELATED",
  locations: [],
  strictTerms: [],
  relatedTerms: [],
};

function formFromSource(source: PatrolSourceDTO | null): FormState {
  if (!source) return emptyForm;
  return {
    companyName: source.companyName,
    listUrl: source.listUrl,
    seedKeywords: source.seedKeywords,
    matchMode: source.matchMode,
    locations: source.locations,
    strictTerms: source.strictTerms,
    relatedTerms: source.relatedTerms,
  };
}

function localizedError(t: (key: string) => string, result: { message?: string; code?: string }): string {
  if (result.code) {
    const key = `patrol.errors.${result.code}`;
    const translated = t(key);
    if (translated !== key) return translated;
  }
  return result.message ?? t("patrol.errors.generic");
}

export function PatrolSourceDialog({
  open,
  onOpenChange,
  source,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  source: PatrolSourceDTO | null;
  onSaved: (source: PatrolSourceDTO) => void;
}) {
  const { t } = useI18n();
  const [form, setForm] = useState<FormState>(emptyForm);
  const [companyTouched, setCompanyTouched] = useState(false);
  const [includeTerms, setIncludeTerms] = useState(false);
  const [termsCustomized, setTermsCustomized] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeFailed, setProbeFailed] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setForm(formFromSource(source));
    setCompanyTouched(Boolean(source));
    setIncludeTerms(false);
    setTermsCustomized(false);
    setProbeFailed(false);
  }, [open, source]);

  const patch = (patchValue: Partial<FormState>) => setForm((current) => ({ ...current, ...patchValue }));
  const patchTerms = (key: "strictTerms" | "relatedTerms", values: string[]) => {
    patch({ [key]: values });
    setIncludeTerms(true);
    setTermsCustomized(true);
  };

  const probeUrl = async () => {
    const url = form.listUrl.trim();
    if (!/^https?:\/\//i.test(url) || (companyTouched && form.companyName.trim())) return;
    setProbing(true);
    setProbeFailed(false);
    try {
      const response = await fetch("/api/patrol/probe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      });
      const body = await response.json();
      if (body.success && body.data?.suggestedCompanyName && !companyTouched) {
        patch({ companyName: body.data.suggestedCompanyName });
      } else if (!body.success) {
        setProbeFailed(true);
      }
    } catch {
      setProbeFailed(true);
    } finally {
      setProbing(false);
    }
  };

  const generateTerms = async () => {
    if (!form.seedKeywords.length) {
      toastError(t("patrol.errors.keywordsRequired"));
      return;
    }
    setGenerating(true);
    const result = await previewPatrolKeywordExpansionAction({ seedKeywords: form.seedKeywords });
    setGenerating(false);
    if (!result.success || !result.data) {
      toastError(result.success ? t("patrol.errors.generateFailed") : localizedError(t, result));
      return;
    }
    patch({ strictTerms: result.data.strictTerms, relatedTerms: result.data.relatedTerms });
    setIncludeTerms(true);
    setTermsCustomized(false);
    if (result.data.source === "LOCAL_FALLBACK") toastInfo(t("patrol.localFallback"));
  };

  const save = async () => {
    setSaving(true);
    const payload = {
      companyName: form.companyName,
      listUrl: form.listUrl,
      seedKeywords: form.seedKeywords,
      matchMode: form.matchMode,
      locations: form.locations,
      ...(includeTerms
        ? {
            strictTerms: form.strictTerms,
            relatedTerms: form.relatedTerms,
            termsCustomized,
          }
        : {}),
    };
    const result = source
      ? await updatePatrolSourceAction(source.id, payload)
      : await createPatrolSourceAction(payload);
    setSaving(false);
    if (!result.success) {
      toastError(localizedError(t, result));
      return;
    }
    onOpenChange(false);
    if (result.data) onSaved(result.data.source);
  };

  const valid = form.companyName.trim() && form.listUrl.trim() && form.seedKeywords.length > 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl" data-testid="patrol-source-dialog">
        <DialogHeader>
          <DialogTitle>{source ? t("patrol.editSource") : t("patrol.addSource")}</DialogTitle>
          <DialogDescription>{t("patrol.sourceDialogDescription")}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-4">
          <div className="grid gap-2">
            <Label htmlFor="patrol-list-url">{t("patrol.listUrl")}</Label>
            <Input
              id="patrol-list-url"
              value={form.listUrl}
              placeholder={t("patrol.listUrlPlaceholder")}
              onChange={(event) => patch({ listUrl: event.target.value })}
              onBlur={() => void probeUrl()}
            />
            <p className="text-xs text-muted-foreground">
              {probing ? t("patrol.probing") : probeFailed ? t("patrol.probeFailed") : t("patrol.listUrlHint")}
            </p>
          </div>
          <div className="grid gap-2">
            <Label htmlFor="patrol-company-name">{t("patrol.companyName")}</Label>
            <Input
              id="patrol-company-name"
              value={form.companyName}
              placeholder={t("patrol.companyPlaceholder")}
              onChange={(event) => {
                setCompanyTouched(true);
                patch({ companyName: event.target.value });
              }}
            />
          </div>
          <div className="grid gap-2">
            <Label>{t("patrol.seedKeywords")}</Label>
            <ChipInput
              values={form.seedKeywords}
              onChange={(seedKeywords) => patch({ seedKeywords })}
              placeholder={t("patrol.seedKeywordsPlaceholder")}
              max={8}
              testId="patrol-seed-keywords"
            />
          </div>
          <div className="grid gap-2">
            <Label>{t("patrol.matchMode")}</Label>
            <RadioGroup
              value={form.matchMode}
              onValueChange={(value) => patch({ matchMode: value as MatchMode })}
              className="grid gap-2 sm:grid-cols-2"
            >
              {(["RELATED", "STRICT"] as const).map((mode) => (
                <Label
                  key={mode}
                  className="flex cursor-pointer items-start gap-3 rounded-md border p-3 font-normal hover:bg-accent"
                >
                  <RadioGroupItem value={mode} className="mt-1" />
                  <span>
                    <span className="block font-medium">{mode === "STRICT" ? t("patrol.strictMode") : t("patrol.relatedMode")}</span>
                    <span className="mt-1 block text-xs text-muted-foreground">
                      {mode === "STRICT" ? t("patrol.strictModeDescription") : t("patrol.relatedModeDescription")}
                    </span>
                  </span>
                </Label>
              ))}
            </RadioGroup>
          </div>
          <div className="rounded-md border p-3">
            <div className="mb-3 flex items-center justify-between gap-2">
              <div>
                <div className="text-sm font-medium">{t("patrol.termsPreview")}</div>
                <div className="text-xs text-muted-foreground">{t("patrol.termsPreviewHint")}</div>
              </div>
              <Button type="button" variant="outline" size="sm" onClick={() => void generateTerms()} disabled={generating}>
                {generating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
                {generating ? t("patrol.generatingTerms") : t("patrol.generateTerms")}
              </Button>
            </div>
            <div className="grid gap-3">
              <div className="grid gap-2">
                <Label>{t("patrol.strictTerms")}</Label>
                <ChipInput
                  values={form.strictTerms}
                  onChange={(values) => patchTerms("strictTerms", values)}
                  placeholder={t("patrol.strictTermsPlaceholder")}
                  max={8}
                />
              </div>
              <div className="grid gap-2">
                <Label>{t("patrol.relatedTerms")}</Label>
                <ChipInput
                  values={form.relatedTerms}
                  onChange={(values) => patchTerms("relatedTerms", values)}
                  placeholder={t("patrol.relatedTermsPlaceholder")}
                  max={15}
                />
              </div>
            </div>
          </div>
          <div className="grid gap-2">
            <Label>{t("patrol.locations")}</Label>
            <ChipInput
              values={form.locations}
              onChange={(locations) => patch({ locations })}
              placeholder={t("patrol.locationsPlaceholder")}
              max={12}
            />
            <p className="text-xs text-muted-foreground">{t("patrol.locationsHint")}</p>
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {t("common.cancel")}
          </Button>
          <Button type="button" onClick={() => void save()} disabled={saving || !valid}>
            {saving ? t("common.saving") : source ? t("common.save") : t("patrol.createSource")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
