"use client";
import Link from "next/link";
import { ProfileCopyButton } from "./ProfileCopyButton";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useI18n } from "@/i18n";
import { toastError, toastSuccess } from "@/lib/toast";
import {
  buildExperienceSectionText,
  buildMaterialItemText,
  type MaterialLike,
} from "@/lib/career/applicationCopy";
import {
  archiveApplicationMaterial,
  unarchiveApplicationMaterial,
  addApplicationMaterialEvidence,
  createApplicationMaterial,
  updateApplicationMaterial,
} from "@/actions/applicationProfile.actions";
import {
  MaterialCurrentCheckbox,
  MaterialDateField,
  MaterialFloatField,
  MaterialNotesField,
  MaterialTextField,
} from "./MaterialAutosaveField";
import { INPUT_PREF_REGION_ATTR } from "@/lib/inputPreferences";
import {
  buildDeckWizardHref,
  isDeckAiCareerMaterialType,
} from "@/lib/decks/aiDraft";
import {
  StructuredCheckbox,
  StructuredInput,
  StructuredTextarea,
} from "./StructuredField";
import {
  detailFieldDraft,
  detailFieldWire,
  isEditableMaterialType,
  MATERIAL_DETAIL_FIELDS,
  toDateInput,
} from "./materialFields";
import { SkillTagField } from "./SkillTagField";
import { AttachmentInlineList } from "./AttachmentCard";

export type MaterialItem = MaterialLike & {
  id: string;
  type: string;
  title: string;
  notes?: string | null;
  createdAt?: string | Date | null;
};

const EMPTY_READONLY_ITEMS: MaterialItem[] = [];

type MaterialFormState = {
  title: string;
  organization: string;
  role: string;
  notes: string;
  startDate: string;
  endDate: string;
  isCurrent: boolean;
  institution: string;
  degree: string;
  fieldOfStudy: string;
  gpaValue: string;
  gpaScale: string;
  rankText: string;
};

const EMPTY_MATERIAL_FORM: MaterialFormState = {
  title: "",
  organization: "",
  role: "",
  notes: "",
  startDate: "",
  endDate: "",
  isCurrent: false,
  institution: "",
  degree: "",
  fieldOfStudy: "",
  gpaValue: "",
  gpaScale: "",
  rankText: "",
};

/**
 * Create-form org/role inputs per type. The two generic inputs are reused as
 * different semantic slots per type (see detailForSubmit); a slot set to
 * undefined is HIDDEN because the type's detail mapping would silently drop
 * it (AWARD role, SKILL organization, CERTIFICATION role were all discarded
 * before — users typed into a box whose content went nowhere).
 */
const CREATE_ORG_ROLE_SLOTS: Record<
  string,
  { org?: string; role?: string }
> = {
  INTERNSHIP: { org: "materialOrganization", role: "materialRole" },
  PROJECT: { org: "materialOrganization", role: "materialRole" },
  CAMPUS_ACTIVITY: { org: "materialOrganization", role: "materialRole" },
  RESEARCH: { org: "materialInstitution", role: "materialRole" },
  PUBLICATION: { org: "materialVenue", role: "materialAuthors" },
  COMPETITION: { org: "materialOrganizer", role: "materialResult" },
  AWARD: { org: "materialIssuer" },
  SKILL: { role: "materialProficiency" },
  CERTIFICATION: { org: "materialCertOrg" },
  // LANGUAGE uses its own dedicated labels already.
  LANGUAGE: { org: "materialLanguageExam", role: "materialLanguageScore" },
};

/** Title placeholders per type: concrete examples beat the bare word 标题. */
const CREATE_TITLE_PLACEHOLDER_KEYS: Record<string, string> = {
  EDUCATION: "applicationProfile.titleExampleEducation",
  INTERNSHIP: "applicationProfile.titleExampleInternship",
  PROJECT: "applicationProfile.titleExampleProject",
  RESEARCH: "applicationProfile.titleExampleResearch",
  PUBLICATION: "applicationProfile.titleExamplePublication",
  COMPETITION: "applicationProfile.titleExampleCompetition",
  AWARD: "applicationProfile.titleExampleAward",
  SKILL: "applicationProfile.titleExampleSkill",
  CERTIFICATION: "applicationProfile.titleExampleCertification",
  LANGUAGE: "applicationProfile.titleExampleLanguage",
  CAMPUS_ACTIVITY: "applicationProfile.titleExampleCampus",
};

async function copyText(text: string, copiedLabel: string, failedLabel: string) {
  const trimmed = text.trim();
  if (!trimmed) return;
  try {
    await navigator.clipboard.writeText(trimmed);
    toastSuccess(copiedLabel);
  } catch {
    toastError(failedLabel);
  }
}

function formatRangeShort(item: MaterialItem): string | null {
  const s = toDateInput(item.startDate);
  const e = item.isCurrent ? "…" : toDateInput(item.endDate);
  if (s && e) return `${s} ~ ${e}`;
  if (s) return s;
  if (e && !item.isCurrent) return e;
  if (item.isCurrent) return "…";
  return null;
}

type MaterialRecordsSectionProps = {
  /** Card title shown above the record list (usually the tab name). */
  title: string;
  /** Editable items belonging to this tab, already filtered. */
  items: MaterialItem[];
  /** Material types offered by this tab's create/edit picker. */
  creatableTypes: readonly string[];
  /** Legacy read-only items (e.g. EMPLOYMENT) rendered as plain text. */
  readonlyItems?: MaterialItem[];
  readonlyTitle?: string;
  /** Optional deep-linked record: expand/scroll to it after materials load. */
  focusMaterialId?: string | null;
  /** Reload callback after any mutation. */
  onChanged: () => Promise<void> | void;
};

/**
 * One record tab's content. Cards are collapsed to a one-line summary by
 * default and expand in place for editing — the edit region stays MOUNTED
 * while collapsed (CSS-hidden only) so autosave drafts, in-flight saves and
 * failure-retry state survive folding. The create form starts collapsed
 * behind an explicit 新增 button and adapts its org/role inputs to the
 * semantic slots each type actually persists.
 */
export function MaterialRecordsSection({
  title,
  items,
  creatableTypes,
  readonlyItems = EMPTY_READONLY_ITEMS,
  readonlyTitle,
  focusMaterialId = null,
  onChanged,
}: MaterialRecordsSectionProps) {
  const { t } = useI18n();
  const [materialType, setMaterialType] = useState<string>(
    creatableTypes[0] ?? "CUSTOM",
  );
  const [materialForm, setMaterialForm] =
    useState<MaterialFormState>(EMPTY_MATERIAL_FORM);
  const [savingMaterial, setSavingMaterial] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [expandedCards, setExpandedCards] = useState<Record<string, boolean>>({});
  const [formErrors, setFormErrors] = useState<
    Partial<Record<keyof MaterialFormState, string>>
  >({});
  const [evidenceForms, setEvidenceForms] = useState<
    Record<string, { content: string; metric: string }>
  >({});

  const focusedMaterialRef = useRef<string | null>(null);
  useEffect(() => {
    if (!focusMaterialId || focusedMaterialRef.current === focusMaterialId) return;
    const targetExists =
      items.some((item) => item.id === focusMaterialId) ||
      readonlyItems.some((item) => item.id === focusMaterialId);
    if (!targetExists) return;
    focusedMaterialRef.current = focusMaterialId;
    if (items.some((item) => item.id === focusMaterialId)) {
      setExpandedCards((prev) => ({ ...prev, [focusMaterialId]: true }));
    }
    const timer = window.setTimeout(() => {
      document
        .getElementById(`material-${focusMaterialId}`)
        ?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    }, 80);
    return () => window.clearTimeout(timer);
  }, [focusMaterialId, items, readonlyItems]);

  function toggleCard(id: string) {
    setExpandedCards((prev) => ({ ...prev, [id]: !prev[id] }));
  }

  function detailForSubmit(type: string): Record<string, unknown> {
    const org = materialForm.organization.trim() || null;
    const role = materialForm.role.trim() || null;
    if (type === "LANGUAGE") {
      return {
        // Language records reuse the generic org/role inputs as
        // examOrLevel/score so no extra create-form state is needed.
        language: materialForm.title.trim() || null,
        examOrLevel: materialForm.organization.trim() || null,
        score: materialForm.role.trim() || null,
      };
    }
    if (type === "EDUCATION") {
      return {
        institution: materialForm.institution.trim() || null,
        degree: materialForm.degree.trim() || null,
        fieldOfStudy: materialForm.fieldOfStudy.trim() || null,
        locationText: null,
        gpaValue: materialForm.gpaValue.trim()
          ? Number(materialForm.gpaValue.trim())
          : null,
        gpaScale: materialForm.gpaScale.trim()
          ? Number(materialForm.gpaScale.trim())
          : null,
        rankText: materialForm.rankText.trim() || null,
        // For education the form's single end-cap date is the graduation
        // date: mirror it into the degree-fact columns at creation so the
        // record is born consistent with the merged edit row.
        graduationOn: materialForm.endDate || null,
        graduationExpected: materialForm.isCurrent,
      };
    }
    if (type === "SKILL")
      return { skillName: materialForm.title.trim() || null, proficiency: role };
    if (type === "CERTIFICATION") return { organization: org };
    if (type === "INTERNSHIP" || type === "PROJECT" || type === "CAMPUS_ACTIVITY") {
      return { organizationName: org, roleTitle: role };
    }
    if (type === "RESEARCH") return { institution: org, roleTitle: role };
    if (type === "PUBLICATION") return { venue: org, authors: role };
    if (type === "COMPETITION") return { organizer: org, result: role };
    if (type === "AWARD") return { issuer: org };
    return {};
  }

  function validateMaterialForm(): boolean {
    const errors: Partial<Record<keyof MaterialFormState, string>> = {};
    if (!materialForm.title.trim()) {
      errors.title = t("applicationProfile.errorTitleRequired");
    }
    if (materialType === "EDUCATION") {
      const gpaRaw = materialForm.gpaValue.trim();
      const scaleRaw = materialForm.gpaScale.trim();
      if (gpaRaw && !Number.isFinite(Number(gpaRaw))) {
        errors.gpaValue = t("applicationProfile.errorMustBeNumber");
      }
      if (scaleRaw && !Number.isFinite(Number(scaleRaw))) {
        errors.gpaScale = t("applicationProfile.errorMustBeNumber");
      }
    }
    setFormErrors(errors);
    return Object.keys(errors).length === 0;
  }

  async function submitMaterial() {
    if (!validateMaterialForm()) return;
    setSavingMaterial(true);
    try {
      const payload = {
        title: materialForm.title.trim(),
        notes: materialForm.notes.trim() ? materialForm.notes.trim() : null,
        startDate: materialForm.startDate || null,
        endDate: materialForm.endDate || null,
        isCurrent: materialForm.isCurrent,
        detail: detailForSubmit(materialType),
      };
      const res = await createApplicationMaterial({
        type: materialType,
        ...payload,
      });
      if (!res.success) {
        toastError(t("applicationProfile.saveFailed"), undefined, {
          sticky: true,
        });
        return;
      }
      toastSuccess(t("applicationProfile.saveSuccess"));
      // The new card starts expanded so the user can continue with the
      // detail fields right away; the form clears for the next entry but
      // stays open — initial data entry usually means several in a row.
      const createdId = (res.data as { id?: string } | null | undefined)?.id;
      if (createdId) {
        setExpandedCards((prev) => ({ ...prev, [createdId]: true }));
      }
      setMaterialForm(EMPTY_MATERIAL_FORM);
      setFormErrors({});
      await onChanged();
    } finally {
      setSavingMaterial(false);
    }
  }

  /**
   * Single-field incremental write: the patch carries exactly one edited key
   * (one base column, or one key inside `detail`), so untouched fields are
   * never sent and cannot be cleared by the update.
   */
  async function saveMaterialPatch(
    item: MaterialItem,
    patch: {
      title?: string;
      notes?: string | null;
      startDate?: string | null;
      endDate?: string | null;
      isCurrent?: boolean;
      detail?: Record<string, unknown>;
    },
  ): Promise<boolean> {
    const res = await updateApplicationMaterial({ id: item.id, ...patch });
    if (!res.success) return false;
    await onChanged();
    return true;
  }

  async function unarchiveMaterial(id: string) {
    const res = await unarchiveApplicationMaterial(id);
    if (res.success) {
      toastSuccess(t("applicationProfile.restored"));
      await onChanged();
    } else {
      toastError(t("applicationProfile.saveFailed"), undefined, {
        sticky: true,
      });
    }
  }

  async function archiveMaterial(id: string) {
    if (!window.confirm(t("applicationProfile.archiveConfirm"))) return;
    const res = await archiveApplicationMaterial(id);
    if (res.success) {
      toastSuccess(t("applicationProfile.archived"), undefined, {
        action: {
          label: t("applicationProfile.undo"),
          onClick: () => void unarchiveMaterial(id),
        },
      });
      await onChanged();
    } else {
      toastError(t("applicationProfile.saveFailed"), undefined, {
        sticky: true,
      });
    }
  }

  async function addEvidence(itemId: string) {
    const form = evidenceForms[itemId] ?? { content: "", metric: "" };
    if (!form.content.trim()) return;
    const res = await addApplicationMaterialEvidence({
      materialItemId: itemId,
      content: form.content,
      metricText: form.metric || null,
    });
    if (res.success) {
      toastSuccess(t("applicationProfile.saveSuccess"));
      setEvidenceForms((prev) => ({
        ...prev,
        [itemId]: { content: "", metric: "" },
      }));
      await onChanged();
    } else {
      toastError(t("applicationProfile.saveFailed"), undefined, {
        sticky: true,
      });
    }
  }

  function renderEvidenceBlock(item: MaterialItem) {
    const evidence = (
      (item as unknown as {
        evidence?: { content?: string | null; metricText?: string | null }[];
      }).evidence ?? []
    ).filter((e) => e.content?.trim());
    return (
      <div>
        <div className="text-xs font-medium text-muted-foreground">
          {t("applicationProfile.evidenceTitle")}
        </div>
        {evidence.length === 0 ? (
          <div className="text-xs text-muted-foreground">
            {t("applicationProfile.emptySection")}
          </div>
        ) : (
          evidence.map((e, idx) => (
            <div key={idx} className="text-sm">
              - {e.content}
              {e.metricText ? ` (${e.metricText})` : ""}
            </div>
          ))
        )}
        <div className="mt-2 flex flex-col gap-1">
          <StructuredInput
            required
            placeholder={t("applicationProfile.evidenceContent")}
            value={evidenceForms[item.id]?.content ?? ""}
            onChange={(e) =>
              setEvidenceForms((prev) => ({
                ...prev,
                [item.id]: {
                  content: e.target.value,
                  metric: prev[item.id]?.metric ?? "",
                },
              }))
            }
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                !e.nativeEvent.isComposing &&
                (evidenceForms[item.id]?.content ?? "").trim()
              ) {
                e.preventDefault();
                void addEvidence(item.id);
              }
            }}
          />
          <div className="flex gap-1">
            <StructuredInput
              placeholder={t("applicationProfile.evidenceMetric")}
              value={evidenceForms[item.id]?.metric ?? ""}
              onChange={(e) =>
                setEvidenceForms((prev) => ({
                  ...prev,
                  [item.id]: {
                    content: prev[item.id]?.content ?? "",
                    metric: e.target.value,
                  },
                }))
              }
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  !e.nativeEvent.isComposing &&
                  (evidenceForms[item.id]?.content ?? "").trim()
                ) {
                  e.preventDefault();
                  void addEvidence(item.id);
                }
              }}
            />
            <Button
              size="sm"
              variant="outline"
              onClick={() => addEvidence(item.id)}
            >
              {t("applicationProfile.evidenceAdd")}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  function renderMaterialCard(item: MaterialItem) {
    if (!isEditableMaterialType(item.type)) {
      // Legacy/non-allowlist records (EMPLOYMENT, CUSTOM, unknown types)
      // stay read-only, same as before. The card still marks a region so
      // the evidence block's bound fields keep Enter→next and hints honest.
      return (
        <Card key={item.id} id={`material-${item.id}`} {...{ [INPUT_PREF_REGION_ATTR]: true }}>
          <CardHeader className="flex flex-row items-center justify-between gap-2">
            <CardTitle className="text-sm">{item.title}</CardTitle>
            <div className="flex flex-wrap justify-end gap-1">
              {isDeckAiCareerMaterialType(item.type) ? (
                <Button asChild variant="ghost" size="sm">
                  <Link
                    href={buildDeckWizardHref("CAREER_MATERIAL", item.id)}
                    data-testid={`material-${item.id}-deck-ai`}
                  >
                    {t("applicationProfile.generateDeck")}
                  </Link>
                </Button>
              ) : null}
              <ProfileCopyButton
                label={t("applicationProfile.copyItem")}
                variant="ghost"
                onClick={() =>
                  copyText(
                    buildMaterialItemText(item),
                    t("common.copied"),
                    t("applicationProfile.copyFailed"),
                  )
                }
              />
              <Button
                variant="ghost"
                size="sm"
                onClick={() => archiveMaterial(item.id)}
              >
                {t("applicationProfile.archiveMaterial")}
              </Button>
            </div>
          </CardHeader>
          <CardContent className="flex flex-col gap-2 text-sm">
            {item.notes?.trim() && (
              <div className="text-muted-foreground">{item.notes}</div>
            )}
            {renderEvidenceBlock(item)}
          </CardContent>
        </Card>
      );
    }

    const fieldPrefix = `material-${item.id}`;
    const expanded = expandedCards[item.id] === true;
    const range = formatRangeShort(item);
    const educationDetail =
      item.type === "EDUCATION"
        ? ((item as unknown as { educationDetail?: Record<string, unknown> | null })
            .educationDetail ?? null)
        : null;
    // Exchange stays on the generic period triple: an exchange has an end
    // date but no graduation, so the merged 毕业日期 row would mislabel it.
    const isExchange = educationDetail?.isExchange === true;
    const existingGraduationOn =
      typeof educationDetail?.graduationOn === "string" &&
      educationDetail.graduationOn
        ? educationDetail.graduationOn
        : null;
    const graduationCommitted = existingGraduationOn ?? toDateInput(item.endDate);
    const isInStudy =
      Boolean(item.isCurrent) || educationDetail?.graduationExpected === true;
    return (
      <Card key={item.id} id={`material-${item.id}`} {...{ [INPUT_PREF_REGION_ATTR]: true }}>
        <CardHeader className="flex flex-row items-center justify-between gap-2 py-3">
          <CardTitle className="flex min-w-0 items-baseline gap-2 text-sm">
            <span className="shrink-0 font-normal text-muted-foreground">
              {t(`applicationProfile.materialType${item.type}`)}
            </span>
            <span className="truncate">{item.title}</span>
            {!expanded && range && (
              <span className="shrink-0 text-xs font-normal text-muted-foreground">
                {range}
              </span>
            )}
          </CardTitle>
          <div className="flex shrink-0 flex-wrap justify-end gap-1">
            {isDeckAiCareerMaterialType(item.type) ? (
              <Button asChild variant="ghost" size="sm">
                <Link
                  href={buildDeckWizardHref("CAREER_MATERIAL", item.id)}
                  data-testid={`${fieldPrefix}-deck-ai`}
                >
                  {t("applicationProfile.generateDeck")}
                </Link>
              </Button>
            ) : null}
            <ProfileCopyButton
              label={t("applicationProfile.copyItem")}
              variant="ghost"
              onClick={() =>
                copyText(
                  buildMaterialItemText(item),
                  t("common.copied"),
                  t("applicationProfile.copyFailed"),
                )
              }
            />
            <Button
              variant="ghost"
              size="sm"
              onClick={() => archiveMaterial(item.id)}
            >
              {t("applicationProfile.archiveMaterial")}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => toggleCard(item.id)}
              aria-expanded={expanded}
              data-testid={`${fieldPrefix}-toggle`}
            >
              {expanded
                ? t("applicationProfile.collapse")
                : t("applicationProfile.expand")}
            </Button>
          </div>
        </CardHeader>
        {/* The edit region is never unmounted on collapse — hiding keeps
            per-field drafts, pending debounced saves and validation state
            alive instead of silently discarding input. */}
        <CardContent
          className="flex flex-col gap-2 text-sm"
          hidden={!expanded}
        >
          <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
            {item.type !== "SKILL" && (
              <MaterialTextField
                label={t("applicationProfile.materialTitle")}
                committed={item.title?.trim() ?? ""}
                required
                onSave={(v) => saveMaterialPatch(item, { title: v })}
                testId={`${fieldPrefix}-title`}
              />
            )}
            {MATERIAL_DETAIL_FIELDS[item.type].map((def) =>
              item.type === "SKILL" && def.key === "skillName" ? (
                // Linked skill records take their name from the live Tag —
                // the text editor must not coexist as a second source. The
                // record title mirrors the skill name through the same save.
                <SkillTagField
                  key={def.key}
                  materialId={item.id}
                  tag={item.skillDetail?.tag}
                  skillName={detailFieldDraft(item, def)}
                  label={t(`applicationProfile.${def.labelKey}`)}
                  onSaveSkillName={(v) =>
                    saveMaterialPatch(item, {
                      title: v,
                      detail: { [def.key]: detailFieldWire(def, v) },
                    })
                  }
                  onChanged={onChanged}
                  testId={`${fieldPrefix}-${def.key}`}
                />
              ) : def.kind === "boolean" ? (
                <MaterialCurrentCheckbox
                  key={def.key}
                  label={t(`applicationProfile.${def.labelKey}`)}
                  committed={detailFieldDraft(item, def) === "true"}
                  onSave={(v) =>
                    saveMaterialPatch(item, {
                      detail: { [def.key]: v },
                    })
                  }
                  testId={`${fieldPrefix}-${def.key}`}
                />
              ) : def.kind === "date" ? (
                <MaterialDateField
                  key={def.key}
                  label={t(`applicationProfile.${def.labelKey}`)}
                  committed={detailFieldDraft(item, def)}
                  onSave={(v) =>
                    saveMaterialPatch(item, {
                      detail: { [def.key]: detailFieldWire(def, v) },
                    })
                  }
                  testId={`${fieldPrefix}-${def.key}`}
                />
              ) : def.kind === "float" ? (
                <MaterialFloatField
                  key={def.key}
                  label={t(`applicationProfile.${def.labelKey}`)}
                  committed={detailFieldDraft(item, def)}
                  onSave={(v) =>
                    saveMaterialPatch(item, {
                      detail: { [def.key]: detailFieldWire(def, v) },
                    })
                  }
                  testId={`${fieldPrefix}-${def.key}`}
                />
              ) : (
                <MaterialTextField
                  key={def.key}
                  label={t(`applicationProfile.${def.labelKey}`)}
                  committed={detailFieldDraft(item, def)}
                  onSave={(v) =>
                    saveMaterialPatch(item, {
                      detail: { [def.key]: detailFieldWire(def, v) },
                    })
                  }
                  testId={`${fieldPrefix}-${def.key}`}
                />
              ),
            )}
          </div>
          <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
            <MaterialDateField
              label={t("applicationProfile.materialStartDate")}
              committed={toDateInput(item.startDate)}
              onSave={(v) =>
                saveMaterialPatch(item, { startDate: v || null })
              }
              testId={`${fieldPrefix}-startDate`}
            />
            {item.type === "EDUCATION" && !isExchange ? (
              <>
                {/* Merged education dates: 毕业日期 is the single end-cap —
                    it mirrors into endDate (period display/auto-apply) and
                    graduationOn (degree fact) in one patch, so users never
                    maintain two parallel date pairs. A legacy record whose
                    graduationOn is empty pre-fills from endDate; the fallback
                    is display-only until the user saves the field or toggles
                    在读, keeping D5's explicit-graduation-fact rule. */}
                <MaterialDateField
                  label={t("applicationProfile.materialGraduationOn")}
                  committed={graduationCommitted}
                  onSave={(v) =>
                    saveMaterialPatch(item, {
                      endDate: v || null,
                      detail: { graduationOn: v || null },
                    })
                  }
                  testId={`${fieldPrefix}-graduationOn`}
                />
                <MaterialCurrentCheckbox
                  label={t("applicationProfile.materialInStudy")}
                  committed={isInStudy}
                  onSave={(v) => {
                    const detail: Record<string, unknown> = {
                      graduationExpected: v,
                    };
                    if (!existingGraduationOn && graduationCommitted) {
                      detail.graduationOn = graduationCommitted;
                    }
                    return saveMaterialPatch(item, { isCurrent: v, detail });
                  }}
                  testId={`${fieldPrefix}-isCurrent`}
                />
              </>
            ) : (
              <>
                {/* An ongoing experience has no end date: the input is
                    disabled while 进行中 is on. The stored value is kept
                    (not cleared) so an accidental toggle stays reversible —
                    every consumer (copy, auto-apply) overrides it with 至今
                    anyway. */}
                <MaterialDateField
                  label={t("applicationProfile.materialEndDate")}
                  committed={toDateInput(item.endDate)}
                  disabled={Boolean(item.isCurrent)}
                  onSave={(v) => saveMaterialPatch(item, { endDate: v || null })}
                  testId={`${fieldPrefix}-endDate`}
                />
                <MaterialCurrentCheckbox
                  label={t("applicationProfile.materialIsCurrent")}
                  committed={Boolean(item.isCurrent)}
                  onSave={(v) => saveMaterialPatch(item, { isCurrent: v })}
                  testId={`${fieldPrefix}-isCurrent`}
                />
              </>
            )}
          </div>
          <MaterialNotesField
            label={t("applicationProfile.materialNotes")}
            committed={item.notes?.trim() ?? ""}
            onSave={(v) =>
              saveMaterialPatch(item, { notes: v === "" ? null : v })
            }
            testId={`${fieldPrefix}-notes`}
          />
          {renderEvidenceBlock(item)}
          {item.type === "AWARD" && (
            <AttachmentInlineList category="AWARD_PROOF" materialItemId={item.id} />
          )}
        </CardContent>
      </Card>
    );
  }

  const orgRoleSlots = CREATE_ORG_ROLE_SLOTS[materialType] ?? {
    org: "materialOrganization",
    role: "materialRole",
  };
  const duplicateTitle =
    materialForm.title.trim().length > 0 &&
    items.some(
      (item) =>
        item.type === materialType &&
        item.title?.trim() === materialForm.title.trim(),
    );

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{title}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          {items.length === 0 && (
            <div className="flex flex-col gap-1 text-sm text-muted-foreground">
              <span>{t("applicationProfile.emptyRecords")}</span>
              {!createOpen && (
                <span className="text-xs">
                  {t("applicationProfile.emptyRecordsHint")}
                </span>
              )}
            </div>
          )}
          {items.map(renderMaterialCard)}
          {items.length > 0 && (
            <ProfileCopyButton
              label={t("applicationProfile.copySection")}
              variant="outline"
              className="w-fit"
              onClick={() =>
                copyText(
                  buildExperienceSectionText(items),
                  t("common.copied"),
                  t("applicationProfile.copyFailed"),
                )
              }
            />
          )}
        </CardContent>
      </Card>
      {readonlyItems.length > 0 && readonlyTitle && (
        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-2">
            <CardTitle className="text-base">{readonlyTitle}</CardTitle>
            <ProfileCopyButton
              label={t("applicationProfile.copySection")}
              variant="outline"
              data-testid="readonly-copy-section"
              onClick={() =>
                copyText(
                  buildExperienceSectionText(readonlyItems),
                  t("common.copied"),
                  t("applicationProfile.copyFailed"),
                )
              }
            />
          </CardHeader>
          <CardContent className="flex flex-col gap-2">
            {readonlyItems.map((item) => (
              <div
                key={item.id}
                id={`material-${item.id}`}
                className="flex items-center justify-between gap-2 text-sm"
              >
                <span className="min-w-0 truncate">{item.title}</span>
                {isDeckAiCareerMaterialType(item.type) ? (
                  <Button asChild variant="ghost" size="sm" className="shrink-0">
                    <Link
                      href={buildDeckWizardHref("CAREER_MATERIAL", item.id)}
                      data-testid={`material-${item.id}-deck-ai`}
                    >
                      {t("applicationProfile.generateDeck")}
                    </Link>
                  </Button>
                ) : null}
              </div>
            ))}
          </CardContent>
        </Card>
      )}
      {!createOpen ? (
        <Button
          variant="outline"
          className="w-full border-dashed py-6 text-muted-foreground"
          onClick={() => setCreateOpen(true)}
          data-testid="open-create-form"
        >
          {t("applicationProfile.addRecord")}
        </Button>
      ) : (
      <Card {...{ [INPUT_PREF_REGION_ATTR]: true }}>
        <CardHeader className="flex flex-row items-center justify-between gap-2">
          <CardTitle className="text-base">
            {t("applicationProfile.addMaterial")}
          </CardTitle>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setCreateOpen(false)}
            data-testid="close-create-form"
          >
            {t("applicationProfile.collapse")}
          </Button>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          <div className="flex flex-wrap gap-1">
            {creatableTypes.map((type) => (
              <Button
                key={type}
                size="sm"
                variant={materialType === type ? "default" : "outline"}
                onClick={() => setMaterialType(type)}
              >
                {t(`applicationProfile.materialType${type}`)}
              </Button>
            ))}
          </div>
          <label className="text-sm font-medium">
            {materialType === "LANGUAGE"
              ? t("applicationProfile.materialLanguage")
              : t("applicationProfile.materialTitle")}
            <span className="ml-0.5 text-destructive">*</span>
          </label>
          <StructuredInput
            required
            placeholder={
              CREATE_TITLE_PLACEHOLDER_KEYS[materialType]
                ? t(CREATE_TITLE_PLACEHOLDER_KEYS[materialType])
                : undefined
            }
            value={materialForm.title}
            onChange={(e) => {
              setMaterialForm((f) => ({ ...f, title: e.target.value }));
              if (formErrors.title)
                setFormErrors((err) => ({ ...err, title: undefined }));
            }}
          />
          {formErrors.title && (
            <p className="text-sm text-destructive-text" role="alert">
              {formErrors.title}
            </p>
          )}
          {materialType === "EDUCATION" ? (
            <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
              <div className="flex flex-col gap-1">
                <label className="text-sm">
                  {t("applicationProfile.materialInstitution")}
                </label>
                <StructuredInput
                  value={materialForm.institution}
                  onChange={(e) =>
                    setMaterialForm((f) => ({
                      ...f,
                      institution: e.target.value,
                    }))
                  }
                />
              </div>
              <div className="flex flex-col gap-1">
                <label className="text-sm">
                  {t("applicationProfile.materialDegree")}
                </label>
                <StructuredInput
                  value={materialForm.degree}
                  onChange={(e) =>
                    setMaterialForm((f) => ({ ...f, degree: e.target.value }))
                  }
                />
              </div>
              <div className="flex flex-col gap-1">
                <label className="text-sm">
                  {t("applicationProfile.materialFieldOfStudy")}
                </label>
                <StructuredInput
                  value={materialForm.fieldOfStudy}
                  onChange={(e) =>
                    setMaterialForm((f) => ({
                      ...f,
                      fieldOfStudy: e.target.value,
                    }))
                  }
                />
              </div>
              <div className="flex flex-col gap-1">
                <label className="text-sm">
                  {t("applicationProfile.materialGpa")}
                </label>
                <StructuredInput
                  value={materialForm.gpaValue}
                  onChange={(e) => {
                    setMaterialForm((f) => ({ ...f, gpaValue: e.target.value }));
                    if (formErrors.gpaValue)
                      setFormErrors((err) => ({ ...err, gpaValue: undefined }));
                  }}
                />
                {formErrors.gpaValue && (
                  <p className="text-sm text-destructive-text">
                    {formErrors.gpaValue}
                  </p>
                )}
              </div>
              <div className="flex flex-col gap-1">
                <label className="text-sm">
                  {t("applicationProfile.materialGpaScale")}
                </label>
                <StructuredInput
                  value={materialForm.gpaScale}
                  onChange={(e) => {
                    setMaterialForm((f) => ({ ...f, gpaScale: e.target.value }));
                    if (formErrors.gpaScale)
                      setFormErrors((err) => ({ ...err, gpaScale: undefined }));
                  }}
                />
                {formErrors.gpaScale && (
                  <p className="text-sm text-destructive-text">
                    {formErrors.gpaScale}
                  </p>
                )}
              </div>
              <div className="flex flex-col gap-1">
                <label className="text-sm">
                  {t("applicationProfile.materialRank")}
                </label>
                <StructuredInput
                  value={materialForm.rankText}
                  onChange={(e) =>
                    setMaterialForm((f) => ({ ...f, rankText: e.target.value }))
                  }
                />
              </div>
            </div>
          ) : (
            (orgRoleSlots.org || orgRoleSlots.role) && (
              <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                {orgRoleSlots.org && (
                  <div className="flex flex-col gap-1">
                    <label className="text-sm">
                      {t(`applicationProfile.${orgRoleSlots.org}`)}
                    </label>
                    <StructuredInput
                      value={materialForm.organization}
                      onChange={(e) =>
                        setMaterialForm((f) => ({
                          ...f,
                          organization: e.target.value,
                        }))
                      }
                    />
                  </div>
                )}
                {orgRoleSlots.role && (
                  <div className="flex flex-col gap-1">
                    <label className="text-sm">
                      {t(`applicationProfile.${orgRoleSlots.role}`)}
                    </label>
                    <StructuredInput
                      value={materialForm.role}
                      onChange={(e) =>
                        setMaterialForm((f) => ({ ...f, role: e.target.value }))
                      }
                    />
                  </div>
                )}
              </div>
            )
          )}
          <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
            <div className="flex flex-col gap-1">
              <label className="text-sm">
                {t("applicationProfile.materialStartDate")}
              </label>
              <StructuredInput
                type="date"
                value={materialForm.startDate}
                onChange={(e) =>
                  setMaterialForm((f) => ({ ...f, startDate: e.target.value }))
                }
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-sm">
                {materialType === "EDUCATION"
                  ? t("applicationProfile.materialGraduationOn")
                  : t("applicationProfile.materialEndDate")}
              </label>
              <StructuredInput
                type="date"
                value={materialForm.endDate}
                disabled={
                  materialType !== "EDUCATION" && materialForm.isCurrent
                }
                onChange={(e) =>
                  setMaterialForm((f) => ({ ...f, endDate: e.target.value }))
                }
              />
            </div>
            <div className="flex items-end gap-2">
              <label className="text-sm">
                <StructuredCheckbox
                  checked={materialForm.isCurrent}
                  onChange={(e) =>
                    setMaterialForm((f) => ({
                      ...f,
                      isCurrent: e.target.checked,
                    }))
                  }
                />{" "}
                {materialType === "EDUCATION"
                  ? t("applicationProfile.materialInStudy")
                  : t("applicationProfile.materialIsCurrent")}
              </label>
            </div>
          </div>
          <label className="text-sm font-medium">
            {t("applicationProfile.materialNotes")}
          </label>
          <StructuredTextarea
            value={materialForm.notes}
            onChange={(e) =>
              setMaterialForm((f) => ({ ...f, notes: e.target.value }))
            }
          />
          {duplicateTitle && (
            <p className="text-xs text-amber-600" data-testid="duplicate-title-hint">
              {t("applicationProfile.duplicateTitleHint")}
            </p>
          )}
          <div className="flex gap-2">
            <Button
              size="sm"
              onClick={submitMaterial}
              disabled={savingMaterial}
            >
              {savingMaterial ? t("common.saving") : t("common.save")}
            </Button>
          </div>
        </CardContent>
      </Card>
      )}
    </div>
  );
}
