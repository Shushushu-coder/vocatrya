"use client";
import { useCallback, useEffect, useMemo, useState, useRef } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { DeleteAlertDialog } from "@/components/DeleteAlertDialog";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import {
  createResumeExpression,
  createResumeSection,
  createResumeSectionItem,
  deleteResumeExpression,
  deleteResumeSection,
  deleteResumeSectionItem,
  deleteResumeVersion,
  moveResumeSectionItem,
  getResumeVariant,
  getResumeVariantVersion,
  listResumeCareerMaterials,
  listResumeVariantVersions,
  reorderResumeExpressions,
  reorderResumeSectionItems,
  reorderResumeSections,
  replaceResumeExpressionEvidence,
  updateResumeExpression,
  updateResumeHeaderSnapshot,
  updateResumeSection,
} from "@/actions/resumeVariant.actions";
import { parseResumeHeaderSnapshot } from "@/lib/career/resumeHeaderSnapshot";
import { CAREER_MATERIAL_TYPE, EVIDENCE_STATUS } from "@/lib/career/identities";
import { toastError, toastSuccess } from "@/lib/toast";
import { useSaveStatus } from "@/context/SaveStatusContext";
import { useI18n } from "@/i18n";
import { ResumePreview } from "./ResumePreview";
import { ResumeVersionDiffView } from "./ResumeVersionDiffView";
import { ResumePagedPreview } from "./ResumePagedPreview";
import { ResumePreviewPane } from "./ResumePreviewPane";
import { ResumeBuilderDnd, BuilderSortable, BuilderSortableGroup, ResumeMaterialLibrary, type BuilderDrop, type LibraryDrag } from "./ResumeBuilderDnd";
import { parseResumeLayoutConfig, resolveResumeExportFileBaseName, serializeResumeLayoutConfig } from "@/lib/career/resumeLayoutConfig";
import { resolveResumeItemMeta, resumeItemMetaMirrorTitle, serializeResumeItemMetaSnapshot, type ResumeItemMetaSnapshot } from "@/lib/career/resumeItemMeta";
import { ResumeExpressionEditor } from "./ResumeExpressionEditor";
import { ResumeTargetJobComparePanel } from "./ResumeTargetJobComparePanel";
import { ResumeWorkspaceToolbar } from "./ResumeWorkspaceToolbar";
import {
  createTemporaryResumeId,
  expressionLocation,
  insertExpressionInGraph,
  insertItemInGraph,
  isTemporaryResumeId,
  mergeTemporaryRowsIntoGraph,
  moveItemInGraph,
  removeExpressionFromGraph,
  removeItemFromGraph,
  replaceExpressionIdInGraph,
  reorderExpressionsInGraph,
  reorderItemsInGraph,
  reorderSectionsInGraph,
  setResumeRowHiddenInGraph,
  updateExpressionInGraph,
  updateItemInGraph,
  updateSectionInGraph,
} from "./resumeEditorGraph";
import type { ResumeDiffChange } from "@/lib/career/resumeVersionDiff";
import type { ExpressionRow, ItemRow, MaterialOption, VersionGraph, VersionSummary } from "./resumeEditorTypes";
import { setResumeContentHidden, attachResumeMaterial, addResumeEvidence, syncResumeMaterialTitle, updateResumeLayout, listResumeTargetJobs, updateResumeTargetJob, compareResumeVersions, ensureResumeWorkingDraft, saveResumeVersionCheckpoint, restoreResumeSnapshotToWorkingDraft, updateResumeSectionItemMeta, syncResumeEducationSection, syncResumeHeaderFromProfile } from "@/actions/resumeVariant.actions";
import { ResumeExportControl } from "./ResumeExportControl";

const MATERIAL_TYPE_ORDER = [
  CAREER_MATERIAL_TYPE.INTERNSHIP,
  CAREER_MATERIAL_TYPE.PROJECT,
  CAREER_MATERIAL_TYPE.RESEARCH,
  CAREER_MATERIAL_TYPE.PUBLICATION,
  CAREER_MATERIAL_TYPE.COMPETITION,
  CAREER_MATERIAL_TYPE.CAMPUS_ACTIVITY,
  CAREER_MATERIAL_TYPE.AWARD,
  CAREER_MATERIAL_TYPE.SKILL,
  CAREER_MATERIAL_TYPE.CERTIFICATION,
  CAREER_MATERIAL_TYPE.EMPLOYMENT,
  CAREER_MATERIAL_TYPE.CUSTOM,
];

function statusKey(status: string): string {
  if (status === "FROZEN") return "resumeVariants.statusFrozen";
  if (status === "SUBMITTED") return "resumeVariants.statusSubmitted";
  if (status === "ARCHIVED") return "resumeVariants.statusArchived";
  return "resumeVariants.statusDraft";
}

function moveIds(ids: string[], index: number, direction: -1 | 1): string[] | null {
  const next = index + direction;
  if (next < 0 || next >= ids.length) return null;
  const copy = [...ids];
  const [item] = copy.splice(index, 1);
  copy.splice(next, 0, item);
  return copy;
}


const ITEM_META_FIELDS = [
  ["primaryTitle", "resumeVariants.metaPrimaryTitle"],
  ["secondaryTitle", "resumeVariants.metaSecondaryTitle"],
  ["dateRangeText", "resumeVariants.metaDateRange"],
  ["locationText", "resumeVariants.metaLocation"],
] as const;

function normalizeResumeItemMeta(meta: Partial<ResumeItemMetaSnapshot>): ResumeItemMetaSnapshot {
  return {
    primaryTitle: meta.primaryTitle?.trim() || null,
    secondaryTitle: meta.secondaryTitle?.trim() || null,
    dateRangeText: meta.dateRangeText?.trim() || null,
    locationText: meta.locationText?.trim() || null,
    summaryLine: meta.summaryLine?.trim() || null,
  };
}

function sameResumeItemMeta(a: ResumeItemMetaSnapshot, b: ResumeItemMetaSnapshot): boolean {
  return (
    (a.primaryTitle ?? null) === (b.primaryTitle ?? null) &&
    (a.secondaryTitle ?? null) === (b.secondaryTitle ?? null) &&
    (a.dateRangeText ?? null) === (b.dateRangeText ?? null) &&
    (a.locationText ?? null) === (b.locationText ?? null) &&
    (a.summaryLine ?? null) === (b.summaryLine ?? null)
  );
}

/** Shared inline five-field editor for linked and handwritten items. Writes stay version-local. */
function ResumeItemMetaEditor({ value, savedMeta, itemId, editable, onChange, onSave }: {
  value: ResumeItemMetaSnapshot;
  savedMeta: ResumeItemMetaSnapshot;
  itemId: string;
  editable: boolean;
  onChange: (meta: ResumeItemMetaSnapshot) => void;
  onSave: (meta: ResumeItemMetaSnapshot) => Promise<boolean>;
}) {
  const { t } = useI18n();
  const save = () => {
    const normalized = normalizeResumeItemMeta(value);
    if (sameResumeItemMeta(normalized, savedMeta)) return;
    void onSave(normalized);
  };
  return (
    <div className="mt-3 grid gap-2 rounded-md bg-muted/30 p-2 sm:grid-cols-2" data-testid={`item-meta-editor-${itemId}`}>
      {ITEM_META_FIELDS.map(([key, label]) => (
        <Input
          key={key}
          aria-label={t(label)}
          placeholder={t(label)}
          value={value[key] ?? ""}
          disabled={!editable}
          onChange={(event) => onChange({ ...value, [key]: event.target.value })}
          onBlur={save}
        />
      ))}
      <Input
        aria-label={t("resumeVariants.metaSummaryLine")}
        placeholder={t("resumeVariants.metaSummaryLine")}
        className="sm:col-span-2"
        value={value.summaryLine ?? ""}
        disabled={!editable}
        onChange={(event) => onChange({ ...value, summaryLine: event.target.value })}
        onBlur={save}
      />
    </div>
  );
}

export function ResumeVariantWorkspace({
  variantId,
  initialVersionId,
  initialLeftTab = "materials",
}: {
  variantId: string;
  initialVersionId?: string;
  initialLeftTab?: "materials" | "job";
}) {
  const { t } = useI18n();
  const [variantName, setVariantName] = useState("");
  const [versions, setVersions] = useState<VersionSummary[]>([]);
  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(null);
  const [version, setVersion] = useState<VersionGraph | null>(null);
  const versionRef = useRef<VersionGraph | null>(null);
  const replaceVersionGraph = useCallback((next: VersionGraph | null) => {
    versionRef.current = next;
    setVersion(next);
  }, []);
  const mutateVersionGraph = useCallback((updater: (current: VersionGraph) => VersionGraph) => {
    const current = versionRef.current;
    if (!current) return;
    replaceVersionGraph(updater(current));
  }, [replaceVersionGraph]);
  const mutationQueue = useRef<Promise<void>>(Promise.resolve());
  const mutationFailures = useRef(0);
  const temporaryIds = useRef(new Map<string, string>());
  const pendingTemporaryExpressionCreates = useRef(new Set<string>());
  const discardedTemporaryIds = useRef(new Set<string>());
  const expressionRefs = useRef(new Map<string, HTMLTextAreaElement>());
  const [pasteSplits, setPasteSplits] = useState<Record<string, string[]>>({});
  const [libraryCollapsed, setLibraryCollapsed] = useState(false);
  const [leftTab, setLeftTab] = useState<"materials" | "job">(initialLeftTab);
  const [historyOpen, setHistoryOpen] = useState(false);
  const headerDirty = useRef(false);
  const headerRevision = useRef(0);
  const [exportBusy, setExportBusy] = useState(false);
  const [snapshotLabel, setSnapshotLabel] = useState("");
  const loadedVersion = useRef<string | null>(null);
  const loadSequence = useRef(0);
  const [liveExpressions, setLiveExpressions] = useState<Record<string, string>>({});
  const [liveTitles, setLiveTitles] = useState<Record<string, string>>({});
  const [jobs, setJobs] = useState<{ id: string; title: string; company: { label: string } | null }[]>([]);
  const [targetJob, setTargetJob] = useState("");
  const [compareId, setCompareId] = useState("");
  const [comparison, setComparison] = useState<{ changes: ResumeDiffChange[]; before: VersionGraph; after: VersionGraph } | null>(null);
  const [headerForm, setHeaderForm] = useState({
    fullName: "",
    headline: "",
    email: "",
    phone: "",
    address: "",
    links: "",
    targetRole: "",
    wechatId: "",
    currentCity: "",
    graduationCohort: "",
  });
  const [sectionTitle, setSectionTitle] = useState("");
  const [materials, setMaterials] = useState<MaterialOption[]>([]);
  const [materialSectionId, setMaterialSectionId] = useState<string | null>(null);
  const [evidenceExpression, setEvidenceExpression] = useState<{
    expression: ExpressionRow;
    materialId: string | null;
  } | null>(null);
  const [selectedEvidenceIds, setSelectedEvidenceIds] = useState<string[]>([]);
  const [liveItemMeta, setLiveItemMeta] = useState<Record<string, ResumeItemMetaSnapshot>>({});
  const [expressionDrafts, setExpressionDrafts] = useState<Record<string, string>>({});
  const [confirm, setConfirm] = useState<{
    kind: "section" | "item" | "restore" | "version";
    id: string;
  } | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [workspaceReady, setWorkspaceReady] = useState(false);
  const pendingSaves = useRef(new Set<Promise<boolean>>());
  const headerFormRef = useRef(headerForm);
  const headerSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  headerFormRef.current = headerForm;
  useEffect(() => () => {
    if (headerSaveTimer.current) clearTimeout(headerSaveTimer.current);
  }, []);

  const load = useCallback(
    async (preferredVersionId?: string) => {
      const sequence = ++loadSequence.current;
      const [variantResult, versionList] = await Promise.all([
        getResumeVariant(variantId),
        listResumeVariantVersions(variantId),
      ]);
      if (sequence !== loadSequence.current) return;
      if (!variantResult.success || !versionList.success) {
        setLoadError(true);
        toastError(
          (!variantResult.success ? variantResult.message : !versionList.success ? versionList.message : "") ||
            t("resumeVariants.loadFailed"),
        );
        return;
      }
      const summary = variantResult.data as {
        name: string;
        currentVersionId: string | null;
      };
      const list = (versionList.data as VersionSummary[]) ?? [];
      setVariantName(summary.name);
      setTargetJob((variantResult.data as { targetJobOpportunityId?: string | null }).targetJobOpportunityId ?? "");
      setVersions(list);
      // Fail closed (defense-in-depth): an explicitly requested version that
      // is missing from this variant list must surface a safe load error
      // instead of silently falling back to the current version. An omitted
      // preferredVersionId keeps the current-version fallback.
      if (
        preferredVersionId &&
        !list.some((row) => row.id === preferredVersionId)
      ) {
        setLoadError(true);
        toastError(t("resumeVariants.loadFailed"));
        return;
      }
      setLoadError(false);
      setWorkspaceReady(true);
      const nextId =
        preferredVersionId ??
        summary.currentVersionId ??
        list[list.length - 1]?.id ??
        null;
      setSelectedVersionId(nextId);
      if (!nextId) {
        setVersion(null);
        return;
      }
      const graph = await getResumeVariantVersion(nextId);
      if (sequence !== loadSequence.current) return;
      if (!graph.success) {
        toastError(graph.message);
        return;
      }
      const loaded = graph.data as VersionGraph;
      replaceVersionGraph(loaded);
      const changedVersion = loadedVersion.current !== loaded.id;
      if (changedVersion) { setLiveExpressions({}); setLiveTitles({}); setLiveItemMeta({}); setComparison(null); setPasteSplits({}); temporaryIds.current.clear(); pendingTemporaryExpressionCreates.current.clear(); discardedTemporaryIds.current.clear(); expressionRefs.current.clear(); headerDirty.current = false; }
      loadedVersion.current = loaded.id;
      const header = parseResumeHeaderSnapshot(loaded.headerSnapshot);
      if (!headerDirty.current) setHeaderForm({
        fullName: header.fullName ?? "",
        headline: header.headline ?? "",
        email: header.email ?? "",
        phone: header.phone ?? "",
        address: header.address ?? "",
        links: header.links.map((link) => link.url).join("\n"),
        targetRole: header.targetRole ?? "",
        wechatId: header.wechatId ?? "",
        currentCity: header.currentCity ?? "",
        graduationCohort: header.graduationCohort ?? "",
      });
    },
    [replaceVersionGraph, t, variantId],
  );

  useEffect(() => {
    void load(initialVersionId);
  }, [load, initialVersionId]);

  useEffect(() => {
    let active = true;
    void listResumeCareerMaterials().then((result) => { if (active && result.success) setMaterials((result.data as MaterialOption[]) ?? []); });
    void listResumeTargetJobs().then((result) => { if (active && result.success) setJobs(result.data as typeof jobs); });
    return () => { active = false; };
  }, []);
  const editable = Boolean(
    version &&
      !exportBusy &&
      version.status === "DRAFT" &&
      !version.resumeVariant.archivedAt &&
      version.submittedAttempts.length === 0,
  );

  const groupedMaterials = useMemo(() => {
    const groups = new Map<string, MaterialOption[]>();
    for (const type of MATERIAL_TYPE_ORDER) groups.set(type, []);
    for (const material of materials) {
      if (material.type === CAREER_MATERIAL_TYPE.EDUCATION) continue;
      const list = groups.get(material.type) ?? [];
      list.push(material);
      groups.set(material.type, list);
    }
    return [...groups.entries()].filter(([, list]) => list.length > 0);
  }, [materials]);

  const previewHeader = useMemo(() => JSON.stringify({ ...headerForm, links: headerForm.links.split(/\r?\n/).filter(Boolean) }), [headerForm]);
  const previewSections = useMemo(
    () =>
      version?.sections.map((section) => ({
        ...section,
        title: liveTitles[section.id] ?? section.title,
        items: section.items.map((item) => ({
          ...item,
          ...(liveItemMeta[item.id]
            ? { itemMetaSnapshot: serializeResumeItemMetaSnapshot(liveItemMeta[item.id]) }
            : {}),
          expressions: item.expressions.map((expression) => ({
            ...expression,
            content: liveExpressions[expression.id] ?? expression.content,
          })),
        })),
      })) ?? [],
    [version, liveTitles, liveExpressions, liveItemMeta],
  );
  const saveStatus = useSaveStatus();
  // announce="status" routes success to the quiet shell indicator instead of a
  // toast — used by implicit saves (blur edits, reorders). Create/delete/
  // freeze and explicit Save buttons keep announcing via toast.
  const waitForPendingSaves = async () => {
    while (pendingSaves.current.size > 0) {
      await Promise.allSettled([...pendingSaves.current]);
    }
  };

  type MutationResult = { success: boolean; message?: string; data?: unknown };
  type MutationOptions = {
    onSuccess?: (data: unknown) => void | Promise<void>;
    onError?: () => void;
  };
  const resolveServerId = useCallback((id: string) => temporaryIds.current.get(id) ?? id, []);

  const run = (
    result: (resolveId: (id: string) => string) => Promise<MutationResult>,
    ok: string,
    announce: "toast" | "status" = "status",
    options: MutationOptions = {},
  ): Promise<boolean> => {
    const task = mutationQueue.current.then(async () => {
      const seq = saveStatus.begin();
      try {
        const resolved = await result(resolveServerId);
        if (!resolved.success) {
          mutationFailures.current += 1;
          saveStatus.finish(seq, false);
          toastError(resolved.message || t("resumeVariants.saveFailed"), undefined, { sticky: true });
          options.onError?.();
          return false;
        }
        saveStatus.finish(seq, true);
        await options.onSuccess?.(resolved.data);
        if (announce === "toast") toastSuccess(ok);
        return true;
      } catch (error) {
        mutationFailures.current += 1;
        saveStatus.finish(seq, false);
        toastError(error instanceof Error ? error.message : t("resumeVariants.saveFailed"), undefined, { sticky: true });
        options.onError?.();
        return false;
      }
    });
    mutationQueue.current = task.then(() => undefined, () => undefined);
    pendingSaves.current.add(task);
    void task.finally(() => pendingSaves.current.delete(task));
    return task;
  };

  const refreshGraphSilently = async (versionId: string, reconcileEvidence?: { temporaryExpressionId: string; evidenceId: string; itemId?: string | null }) => {
    const result = await getResumeVariantVersion(versionId);
    if (!result.success) return;
    const serverGraph = result.data as VersionGraph;
    if (reconcileEvidence) {
      for (const section of serverGraph.sections) {
        for (const item of section.items) {
          if (reconcileEvidence.itemId && item.id !== reconcileEvidence.itemId) continue;
          const realExpression = item.expressions.find((expression) => expression.evidenceLinks.some((link) => link.careerEvidenceId === reconcileEvidence.evidenceId));
          if (realExpression) {
            temporaryIds.current.set(reconcileEvidence.temporaryExpressionId, realExpression.id);
            break;
          }
        }
      }
    }
    const currentGraph = versionRef.current;
    replaceVersionGraph(currentGraph && currentGraph.id === serverGraph.id
      ? mergeTemporaryRowsIntoGraph(serverGraph, currentGraph, (id) => temporaryIds.current.has(id))
      : serverGraph);
  };

  const focusExpression = useCallback((id: string, atEnd = false) => {
    requestAnimationFrame(() => {
      const node = expressionRefs.current.get(id);
      if (!node) return;
      node.focus();
      if (atEnd) node.setSelectionRange(node.value.length, node.value.length);
    });
  }, []);

  const reloadSelected = async (versionId = selectedVersionId) => {
    if (versionId) await load(versionId);
    else await load();
  };

  const applyBuilder = async (
    action: (resolveId: (id: string) => string) => Promise<MutationResult>,
    options: MutationOptions = {},
  ) => {
    await run(action, t("resumeVariants.saveSuccess"), "status", options);
  };

  const sortBuilder = async (target: BuilderDrop, orderedIds: string[]) => {
    const graph = versionRef.current;
    if (!graph) return;
    const originalIds = target.orderedIds;
    if (target.kind === "section") mutateVersionGraph((current) => reorderSectionsInGraph(current, orderedIds));
    else if (target.kind === "item") mutateVersionGraph((current) => reorderItemsInGraph(current, target.parentId, orderedIds));
    else mutateVersionGraph((current) => reorderExpressionsInGraph(current, target.parentId, orderedIds));
    await run(
      (resolveId) => target.kind === "section"
        ? reorderResumeSections({ versionId: target.parentId, orderedIds: orderedIds.map(resolveId) })
        : target.kind === "item"
          ? reorderResumeSectionItems({ sectionId: target.parentId, orderedIds: orderedIds.map(resolveId) })
          : reorderResumeExpressions({ itemId: resolveId(target.parentId), orderedIds: orderedIds.map(resolveId) }),
      t("resumeVariants.saveSuccess"),
      "status",
      {
        onError: () => {
          if (target.kind === "section") mutateVersionGraph((current) => reorderSectionsInGraph(current, originalIds));
          else if (target.kind === "item") mutateVersionGraph((current) => reorderItemsInGraph(current, target.parentId, originalIds));
          else mutateVersionGraph((current) => reorderExpressionsInGraph(current, target.parentId, originalIds));
        },
      },
    );
  };

  const moveBuilderItem = async (itemId: string, targetSectionId: string, beforeItemId: string | null) => {
    const graph = versionRef.current;
    if (!graph) return;
    const sourceSection = graph.sections.find((section) => section.items.some((item) => item.id === itemId));
    const sourceIndex = sourceSection?.items.findIndex((item) => item.id === itemId) ?? -1;
    const restoreBeforeId = sourceSection && sourceIndex >= 0 ? sourceSection.items[sourceIndex + 1]?.id ?? null : null;
    if (!sourceSection) return;
    mutateVersionGraph((current) => moveItemInGraph(current, itemId, targetSectionId, beforeItemId));
    await run(
      (resolveId) => moveResumeSectionItem({ itemId: resolveId(itemId), targetSectionId: resolveId(targetSectionId), beforeItemId: beforeItemId ? resolveId(beforeItemId) : null }),
      t("resumeVariants.saveSuccess"),
      "status",
      { onError: () => mutateVersionGraph((current) => moveItemInGraph(current, itemId, sourceSection.id, restoreBeforeId)) },
    );
  };

  const attachBuilder = async (source: LibraryDrag, target: BuilderDrop) => {
    const graph = versionRef.current;
    const material = materials.find((row) => row.id === source.materialId);
    if (!graph || !material) return;
    const sectionId = target.kind === "section" ? target.id : target.parentId;
    const section = graph.sections.find((row) => row.id === sectionId);
    if (!section) return;
    let temporaryItemId: string | null = null;
    let temporaryExpressionId: string | null = null;
    const existingMaterialItem = section.items.find((row) => row.careerMaterialItemId === source.materialId);

    if (source.evidenceId) {
      const evidence = material.evidence.find((row) => row.id === source.evidenceId);
      const existingItem = target.kind === "item" && target.materialId === source.materialId
        ? section.items.find((row) => row.id === target.id)
        : existingMaterialItem;
      if (evidence && existingItem) {
        temporaryExpressionId = createTemporaryResumeId("expression");
        const expression: ExpressionRow = {
          id: temporaryExpressionId,
          kind: "BULLET",
          content: evidence.content,
          sortOrder: existingItem.expressions.length,
          evidenceStatus: EVIDENCE_STATUS.LINKED,
          evidenceLinks: [{ id: `tmp-link-${temporaryExpressionId}`, careerEvidenceId: evidence.id }],
        };
        mutateVersionGraph((current) => insertExpressionInGraph(current, existingItem.id, expression));
      }
    }

    if (!existingMaterialItem && !temporaryExpressionId) {
      temporaryItemId = createTemporaryResumeId("item");
      const meta = normalizeResumeItemMeta({ primaryTitle: material.title, summaryLine: material.summary ?? "" });
      const selectedEvidence = source.evidenceId ? material.evidence.filter((evidence) => evidence.id === source.evidenceId) : material.evidence;
      const item: ItemRow = {
        id: temporaryItemId,
        itemKind: material.type,
        careerMaterialItemId: material.id,
        sortOrder: section.items.length,
        materialTitleSnapshot: material.title,
        itemMetaSnapshot: serializeResumeItemMetaSnapshot(meta),
        careerMaterialItem: { id: material.id, title: material.title, type: material.type, archivedAt: null },
        expressions: selectedEvidence.map((evidence, index) => ({
          id: createTemporaryResumeId("expression"),
          kind: "BULLET",
          content: evidence.content,
          sortOrder: index,
          evidenceStatus: EVIDENCE_STATUS.LINKED,
          evidenceLinks: [{ id: `tmp-link-${evidence.id}`, careerEvidenceId: evidence.id }],
        })),
      };
      mutateVersionGraph((current) => insertItemInGraph(current, section.id, item));
    }

    const directEvidenceAction = Boolean(source.evidenceId && target.kind === "item" && target.materialId === source.materialId);
    await run(
      (resolveId) => directEvidenceAction
        ? addResumeEvidence({ itemId: resolveId(target.id), evidenceId: source.evidenceId! })
        : attachResumeMaterial({ sectionId: section.id, materialId: source.materialId, evidenceId: source.evidenceId }),
      t("resumeVariants.saveSuccess"),
      "status",
      {
        onSuccess: async (data) => {
          const created = data as { id?: string } | undefined;
          if (created?.id && temporaryItemId) temporaryIds.current.set(temporaryItemId, created.id);
          if (created?.id && temporaryExpressionId && directEvidenceAction) temporaryIds.current.set(temporaryExpressionId, created.id);
          await refreshGraphSilently(
            graph.id,
            temporaryExpressionId && !directEvidenceAction && source.evidenceId
              ? { temporaryExpressionId, evidenceId: source.evidenceId, itemId: target.kind === "item" ? target.id : existingMaterialItem?.id }
              : undefined,
          );
        },
        onError: () => {
          if (temporaryItemId) mutateVersionGraph((current) => removeItemFromGraph(current, temporaryItemId!).graph);
          if (temporaryExpressionId) mutateVersionGraph((current) => removeExpressionFromGraph(current, temporaryExpressionId!).graph);
        },
      },
    );
  };

  const toggleVisibility = async (kind: "section" | "item" | "expression", id: string, hidden: boolean) => {
    if (kind === "expression" && isTemporaryResumeId(id)) {
      mutateVersionGraph((current) => setResumeRowHiddenInGraph(current, kind, id, !hidden));
      return true;
    }
    mutateVersionGraph((current) => setResumeRowHiddenInGraph(current, kind, id, !hidden));
    return run(
      (resolveId) => setResumeContentHidden({ kind, id: resolveId(id), hidden: !hidden }),
      t("resumeVariants.saveSuccess"),
      "status",
      { onError: () => mutateVersionGraph((current) => setResumeRowHiddenInGraph(current, kind, id, hidden)) },
    );
  };
  const visibility = (kind: "section" | "item" | "expression", id: string, hidden: boolean) => <Button size="sm" variant="ghost" onClick={() => void toggleVisibility(kind, id, hidden)}>{t(hidden ? "resumeBuilder.show" : "resumeBuilder.hide")}</Button>;

  const clearLiveExpression = (id: string) => {
    setLiveExpressions((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
  };

  const clearLiveExpressionIfUnchanged = (id: string, content: string) => {
    setLiveExpressions((current) => {
      const active = current[id];
      if (active === undefined || (active !== content && active.trim() !== content.trim())) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
  };

  const persistExpressionContent = async (expression: ExpressionRow, itemId: string, content: string, kind = expression.kind): Promise<boolean> => {
    const normalized = content.trim();
    if (!normalized) {
      toastError(t("resumeVariants.expressionPlaceholder"), undefined, { sticky: true });
      return false;
    }
    const previousContent = expression.content;
    const previousKind = expression.kind;
    mutateVersionGraph((current) => updateExpressionInGraph(current, expression.id, (row) => ({ ...row, content: normalized, kind })));
    if (isTemporaryResumeId(expression.id)) {
      const temporaryId = expression.id;
      if (pendingTemporaryExpressionCreates.current.has(temporaryId)) return true;
      pendingTemporaryExpressionCreates.current.add(temporaryId);
      return run(
        (resolveId) => createResumeExpression({ itemId: resolveId(itemId), content: normalized, kind }),
        t("resumeVariants.saveSuccess"),
        "status",
        {
          onSuccess: (data) => {
            pendingTemporaryExpressionCreates.current.delete(temporaryId);
            const created = data as ExpressionRow | undefined;
            if (!created?.id) return;
            temporaryIds.current.set(temporaryId, created.id);
            if (discardedTemporaryIds.current.has(temporaryId)) {
              void run(
                () => deleteResumeExpression(created.id),
                t("resumeVariants.saveSuccess"),
                "status",
                {
                  onError: () => mutateVersionGraph((current) => insertExpressionInGraph(
                    current,
                    resolveServerId(itemId),
                    { ...created, evidenceLinks: created.evidenceLinks ?? [] },
                    typeof created.sortOrder === "number" ? created.sortOrder : undefined,
                  )),
                },
              );
            } else {
              const pendingRow = versionRef.current ? expressionLocation(versionRef.current, temporaryId)?.expression ?? null : null;
              mutateVersionGraph((current) => replaceExpressionIdInGraph(current, temporaryId, created));
              const latest = versionRef.current ? expressionLocation(versionRef.current, created.id) : null;
              const desired = pendingRow ?? latest?.expression;
              if (desired?.hiddenAt) {
                void run(
                  () => setResumeContentHidden({ kind: "expression", id: created.id, hidden: true }),
                  t("resumeVariants.saveSuccess"),
                  "status",
                  { onError: () => mutateVersionGraph((current) => updateExpressionInGraph(current, created.id, (row) => ({ ...row, hiddenAt: null }))) },
                );
              }
              if (desired?.evidenceLinks.length) {
                void run(
                  () => replaceResumeExpressionEvidence({ expressionId: created.id, evidenceIds: desired.evidenceLinks.map((link) => link.careerEvidenceId) }),
                  t("resumeVariants.saveSuccess"),
                  "status",
                  { onError: () => mutateVersionGraph((current) => updateExpressionInGraph(current, created.id, (row) => ({ ...row, evidenceLinks: [], evidenceStatus: EVIDENCE_STATUS.UNLINKED }))) },
                );
              }
              if (latest) {
                const persistedIds = latest.item.expressions
                  .map((row) => resolveServerId(row.id))
                  .filter((id) => !isTemporaryResumeId(id));
                if (persistedIds.length > 1 && persistedIds[persistedIds.length - 1] !== created.id) {
                  void run(
                    (resolveId) => reorderResumeExpressions({
                      itemId: resolveId(latest.item.id),
                      orderedIds: persistedIds.map(resolveId),
                    }),
                    t("resumeVariants.saveSuccess"),
                  );
                }
              }
              if (latest && desired && (desired.kind !== created.kind || desired.content !== created.content)) {
                void persistExpressionContent(latest.expression, latest.item.id, desired.content, desired.kind);
              }
            }
            setLiveExpressions((current) => {
              const active = current[temporaryId];
              if (active === undefined) return current;
              const next = { ...current };
              if (active !== normalized && active.trim() !== normalized) next[created.id] = active;
              delete next[temporaryId];
              return next;
            });
          },
          onError: () => {
            pendingTemporaryExpressionCreates.current.delete(temporaryId);
            mutateVersionGraph((current) => removeExpressionFromGraph(current, temporaryId).graph);
            clearLiveExpression(temporaryId);
          },
        },
      );
    }
    return run(
      (resolveId) => updateResumeExpression({ expressionId: resolveId(expression.id), content: normalized, kind }),
      t("resumeVariants.saveSuccess"),
      "status",
      {
        onSuccess: () => clearLiveExpressionIfUnchanged(expression.id, normalized),
        onError: () => {
          mutateVersionGraph((current) => updateExpressionInGraph(current, expression.id, (row) => (
            row.content === normalized && row.kind === kind ? { ...row, content: previousContent, kind: previousKind } : row
          )));
          clearLiveExpressionIfUnchanged(expression.id, normalized);
        },
      },
    );
  };

  const deleteExpressionById = async (expressionId: string): Promise<boolean> => {
    const graph = versionRef.current;
    if (!graph) return false;
    const removal = removeExpressionFromGraph(graph, expressionId);
    if (!removal.removed || !removal.itemId) return false;
    replaceVersionGraph(removal.graph);
    clearLiveExpression(expressionId);
    setPasteSplits((current) => {
      if (!(expressionId in current)) return current;
      const next = { ...current };
      delete next[expressionId];
      return next;
    });
    if (isTemporaryResumeId(expressionId)) {
      discardedTemporaryIds.current.add(expressionId);
      return true;
    }
    return run(
      (resolveId) => deleteResumeExpression(resolveId(expressionId)),
      t("resumeVariants.saveSuccess"),
      "status",
      {
        onError: () => {
          if (removal.itemId && removal.removed) mutateVersionGraph((current) => insertExpressionInGraph(current, removal.itemId!, removal.removed!, removal.index));
        },
      },
    );
  };

  const insertExpressionAfter = (itemId: string, expressionId: string) => {
    const graph = versionRef.current;
    if (!graph) return;
    const location = expressionLocation(graph, expressionId);
    if (!location) return;
    const temporaryId = createTemporaryResumeId("expression");
    const row: ExpressionRow = {
      id: temporaryId,
      kind: location.expression.kind,
      content: "",
      sortOrder: location.index + 1,
      evidenceStatus: EVIDENCE_STATUS.UNLINKED,
      evidenceLinks: [],
    };
    mutateVersionGraph((current) => insertExpressionInGraph(current, itemId, row, location.index + 1));
    setLiveExpressions((current) => ({ ...current, [temporaryId]: "" }));
    focusExpression(temporaryId);
  };

  const addManualExpression = (item: ItemRow) => {
    const content = (expressionDrafts[item.id] ?? "").trim();
    if (!content) return;
    const temporaryId = createTemporaryResumeId("expression");
    const row: ExpressionRow = {
      id: temporaryId,
      kind: "BULLET",
      content,
      sortOrder: item.expressions.length,
      evidenceStatus: EVIDENCE_STATUS.UNLINKED,
      evidenceLinks: [],
    };
    mutateVersionGraph((current) => insertExpressionInGraph(current, item.id, row));
    setExpressionDrafts((current) => ({ ...current, [item.id]: "" }));
    setLiveExpressions((current) => ({ ...current, [temporaryId]: content }));
    void persistExpressionContent(row, item.id, content);
    focusExpression(temporaryId, true);
  };

  const handleExpressionBlur = (expression: ExpressionRow, itemId: string) => {
    const value = liveExpressions[expression.id] ?? expression.content;
    if (isTemporaryResumeId(expression.id)) {
      if (!value.trim()) return;
      if (value.trim() !== expression.content) void persistExpressionContent(expression, itemId, value);
      return;
    }
    if (value !== expression.content) void persistExpressionContent(expression, itemId, value);
  };

  const toggleExpressionKind = (expression: ExpressionRow) => {
    const nextKind = expression.kind === "BULLET" ? "BODY" : "BULLET";
    if (isTemporaryResumeId(expression.id)) {
      mutateVersionGraph((current) => updateExpressionInGraph(current, expression.id, (row) => ({ ...row, kind: nextKind })));
      return;
    }
    mutateVersionGraph((current) => updateExpressionInGraph(current, expression.id, (row) => ({ ...row, kind: nextKind })));
    void run(
      (resolveId) => updateResumeExpression({ expressionId: resolveId(expression.id), kind: nextKind }),
      t("resumeVariants.saveSuccess"),
      "status",
      { onError: () => mutateVersionGraph((current) => updateExpressionInGraph(current, expression.id, (row) => ({ ...row, kind: expression.kind }))) },
    );
  };

  const splitPastedExpression = (expression: ExpressionRow, itemId: string) => {
    const lines = pasteSplits[expression.id] ?? [];
    if (lines.length < 2) return;
    setPasteSplits((current) => {
      const next = { ...current };
      delete next[expression.id];
      return next;
    });
    setLiveExpressions((current) => ({ ...current, [expression.id]: lines[0] }));
    void persistExpressionContent(expression, itemId, lines[0]);
    const graph = versionRef.current;
    const location = graph ? expressionLocation(graph, expression.id) : null;
    let insertAt = location ? location.index + 1 : 0;
    let lastId = expression.id;
    for (const line of lines.slice(1)) {
      const temporaryId = createTemporaryResumeId("expression");
      const row: ExpressionRow = {
        id: temporaryId,
        kind: expression.kind,
        content: line,
        sortOrder: insertAt,
        evidenceStatus: EVIDENCE_STATUS.UNLINKED,
        evidenceLinks: [],
      };
      mutateVersionGraph((current) => insertExpressionInGraph(current, itemId, row, insertAt));
      setLiveExpressions((current) => ({ ...current, [temporaryId]: line }));
      void persistExpressionContent(row, itemId, line);
      insertAt += 1;
      lastId = temporaryId;
    }
    focusExpression(lastId, true);
  };

  const handleEmptyExpressionBackspace = (expression: ExpressionRow, itemId: string) => {
    const graph = versionRef.current;
    const location = graph ? expressionLocation(graph, expression.id) : null;
    const previous = location && location.index > 0 ? location.item.expressions[location.index - 1] : null;
    void deleteExpressionById(expression.id);
    if (previous) focusExpression(previous.id, true);
  };

  const flushDraft = async (): Promise<boolean> => {
    if (!versionRef.current || !editable) return true;
    if (headerSaveTimer.current) {
      clearTimeout(headerSaveTimer.current);
      headerSaveTimer.current = null;
    }
    const failureCheckpoint = mutationFailures.current;
    await waitForPendingSaves();
    const initialGraph = versionRef.current;
    if (!initialGraph) return true;
    const versionId = initialGraph.id;
    if (headerDirty.current) {
      const form = headerFormRef.current;
      if (!(await run(
        () => updateResumeHeaderSnapshot({ versionId, ...form, links: form.links.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) }),
        t("resumeVariants.saveSuccess"),
      ))) return false;
      headerDirty.current = false;
    }

    for (let pass = 0; pass < 5; pass += 1) {
      const graphToFlush = versionRef.current;
      if (!graphToFlush || graphToFlush.id !== versionId) return false;
      let flushedMutation = false;
      for (const section of graphToFlush.sections) {
        const title = liveTitles[section.id];
        if (title !== undefined && title !== section.title) {
          if (!title.trim()) { toastError(t("resumeVariants.sectionTitlePlaceholder"), undefined, { sticky: true }); return false; }
          if (!(await run(() => updateResumeSection({ sectionId: section.id, title }), t("resumeVariants.saveSuccess")))) return false;
          flushedMutation = true;
          setLiveTitles((current) => { if (current[section.id] !== title) return current; const next = { ...current }; delete next[section.id]; return next; });
        }
        for (const item of section.items) {
          const draftMeta = liveItemMeta[item.id];
          if (draftMeta !== undefined) {
            const normalizedMeta = normalizeResumeItemMeta(draftMeta);
            if (!sameResumeItemMeta(normalizedMeta, resolveResumeItemMeta(item))) {
              if (!(await saveItemMeta(item, normalizedMeta))) return false;
              flushedMutation = true;
            }
          }
          for (const expression of item.expressions) {
            const content = liveExpressions[expression.id];
            if (isTemporaryResumeId(expression.id) && !(content ?? expression.content).trim()) {
              mutateVersionGraph((current) => removeExpressionFromGraph(current, expression.id).graph);
              clearLiveExpression(expression.id);
              continue;
            }
            if (content !== undefined && content !== expression.content) {
              if (!(await persistExpressionContent(expression, item.id, content))) return false;
              flushedMutation = true;
              clearLiveExpressionIfUnchanged(expression.id, content);
            }
          }
        }
      }
      if (!flushedMutation) break;
    }
    await waitForPendingSaves();
    return mutationFailures.current === failureCheckpoint;
  };

  const openMaterialPicker = async (sectionId: string) => {
    const result = await listResumeCareerMaterials();
    if (!result.success) {
      toastError(result.message);
      return;
    }
    setMaterials((result.data as MaterialOption[]) ?? []);
    setMaterialSectionId(sectionId);
  };

  const saveHeader = async () => {
    if (!version || !editable) return;
    const revision = headerRevision.current;
    const form = headerFormRef.current;
    const ok = await run(
      () => updateResumeHeaderSnapshot({
        versionId: version.id,
        fullName: form.fullName,
        headline: form.headline,
        email: form.email,
        phone: form.phone,
        address: form.address,
        links: form.links
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean),
        targetRole: form.targetRole,
        wechatId: form.wechatId,
        currentCity: form.currentCity,
        graduationCohort: form.graduationCohort,
      }),
      t("resumeVariants.saveSuccess"),
    );
    if (ok && revision === headerRevision.current) headerDirty.current = false;
  };
  const scheduleHeaderSave = () => {
    if (headerSaveTimer.current) clearTimeout(headerSaveTimer.current);
    headerSaveTimer.current = setTimeout(() => {
      headerSaveTimer.current = null;
      void saveHeader();
    }, 800);
  };
  const saveHeaderNow = () => {
    if (headerSaveTimer.current) {
      clearTimeout(headerSaveTimer.current);
      headerSaveTimer.current = null;
    }
    if (!headerDirty.current) return;
    void saveHeader();
  };
  const syncHeader = async () => {
    if (!version || !editable) return;
    if (headerSaveTimer.current) {
      clearTimeout(headerSaveTimer.current);
      headerSaveTimer.current = null;
    }
    const ok = await run(() => syncResumeHeaderFromProfile(version.id), t("resumeVariants.saveSuccess"), "toast");
    if (ok) {
      headerDirty.current = false;
      await reloadSelected(version.id);
    }
  };
  const saveItemMeta = async (item: ItemRow, meta: ResumeItemMetaSnapshot) => {
    const normalized = normalizeResumeItemMeta(meta);
    const previousMeta = item.itemMetaSnapshot ?? null;
    const previousTitle = item.materialTitleSnapshot;
    const serialized = serializeResumeItemMetaSnapshot(normalized);
    mutateVersionGraph((current) => updateItemInGraph(current, item.id, (row) => ({
      ...row,
      itemMetaSnapshot: serialized,
      materialTitleSnapshot: resumeItemMetaMirrorTitle(normalized) ?? row.materialTitleSnapshot,
    })));
    return run(
      (resolveId) => updateResumeSectionItemMeta({ itemId: resolveId(item.id), meta: normalized }),
      t("resumeVariants.saveSuccess"),
      "status",
      {
        onSuccess: (data) => {
          const updated = data as ItemRow | undefined;
          if (!updated?.id) return;
          mutateVersionGraph((current) => updateItemInGraph(current, item.id, (row) => ({ ...row, ...updated })));
          setLiveItemMeta((current) => {
            const active = current[item.id];
            if (!active || !sameResumeItemMeta(normalizeResumeItemMeta(active), normalized)) return current;
            const next = { ...current };
            delete next[item.id];
            return next;
          });
        },
        onError: () => {
          mutateVersionGraph((current) => updateItemInGraph(current, item.id, (row) => ({
            ...row,
            itemMetaSnapshot: previousMeta,
            materialTitleSnapshot: previousTitle,
          })));
          setLiveItemMeta((current) => {
            const active = current[item.id];
            if (!active || !sameResumeItemMeta(normalizeResumeItemMeta(active), normalized)) return current;
            const next = { ...current };
            delete next[item.id];
            return next;
          });
        },
      },
    );
  };
  const applyCompactLayout = () => {
    updateLayoutConfig({ template: "compact-cn", density: "compact", marginMm: 10, pageTarget: 1 });
  };

  const addSection = async () => {
    if (!version) return;
    const title = sectionTitle.trim() || t("resumeVariants.sectionTitlePlaceholder");
    const ok = await run(
      () => createResumeSection({ versionId: version.id, title }),
      t("resumeVariants.saveSuccess"),
      "toast",
    );
    if (ok) {
      setSectionTitle("");
      await reloadSelected(version.id);
    }
  };

  const confirmAction = async () => {
    if (!confirm || !version) return;
    if (confirm.kind === "section") {
      const ok = await run(() => deleteResumeSection(confirm.id), t("resumeVariants.saveSuccess"), "toast");
      if (ok) await reloadSelected(version.id);
    } else if (confirm.kind === "item") {
      const ok = await run(() => deleteResumeSectionItem(confirm.id), t("resumeVariants.saveSuccess"), "toast");
      if (ok) await reloadSelected(version.id);
    } else if (confirm.kind === "version") {
      const ok = await run(() => deleteResumeVersion(confirm.id), t("resumeVariants.deleteVersionSuccess"), "toast");
      if (ok) await load();
    } else if (confirm.kind === "restore") {
      const ok = await run(() => restoreResumeSnapshotToWorkingDraft(confirm.id), t("resumeVariants.restoreSnapshotSuccess"), "toast");
      if (ok) await load();
    }
    setConfirm(null);
  };

  const saveSnapshot = async () => {
    if (!version || !editable) return;
    if (!(await flushDraft())) return;
    const seq = saveStatus.begin();
    const result = await saveResumeVersionCheckpoint({ versionId: version.id, label: snapshotLabel || null });
    if (!result.success) {
      saveStatus.finish(seq, false);
      toastError(result.message || t("resumeVariants.saveFailed"), undefined, { sticky: true });
      return;
    }
    saveStatus.finish(seq, true);
    toastSuccess(t("resumeVariants.snapshotSaved"));
    setSnapshotLabel("");
    const data = result.data as { workingDraftId?: string } | undefined;
    await load(data?.workingDraftId);
  };

  const updateLayoutConfig = (patch: Partial<ReturnType<typeof parseResumeLayoutConfig>>) => {
    const currentVersion = versionRef.current;
    if (!currentVersion || !editable) return;
    const previous = currentVersion.layoutConfig;
    const nextLayout = { ...parseResumeLayoutConfig(previous), ...patch };
    mutateVersionGraph((current) => ({ ...current, layoutConfig: serializeResumeLayoutConfig(previous, nextLayout) }));
    void run(
      () => updateResumeLayout({ versionId: currentVersion.id, ...patch }),
      t("resumeVariants.saveSuccess"),
      "status",
      { onError: () => mutateVersionGraph((current) => ({ ...current, layoutConfig: previous })) },
    );
  };

  const changeTargetJob = (jobId: string | null) => {
    if (!versionRef.current) return;
    const previous = targetJob;
    const next = jobId ?? "";
    setTargetJob(next);
    void run(
      () => updateResumeTargetJob({ versionId: versionRef.current!.id, jobId }),
      t("resumeVariants.saveSuccess"),
      "status",
      { onError: () => setTargetJob(previous) },
    );
  };

  const continueEditing = async () => {
    const seq = saveStatus.begin();
    const result = await ensureResumeWorkingDraft(variantId);
    if (!result.success) {
      saveStatus.finish(seq, false);
      toastError(result.message || t("resumeVariants.saveFailed"), undefined, { sticky: true });
      return;
    }
    saveStatus.finish(seq, true);
    toastSuccess(t("resumeVariants.continueEditingSuccess"));
    const data = result.data as { id?: string } | undefined;
    await load(data?.id);
  };

  if (loadError) {
    return (
      <div>
        <p className="text-sm text-muted-foreground">{t("resumeVariants.variantNotFound")}</p>
        <Link className="text-sm text-primary underline" href="/dashboard/profile/resumes">
          {t("resumeVariants.backToList")}
        </Link>
      </div>
    );
  }

  if (!version) {
    if (!workspaceReady) return <p className="text-sm text-muted-foreground">{t("common.loading")}</p>;
    return (
      <div className="space-y-3">
        <Link className="text-sm text-primary underline" href="/dashboard/profile/resumes">{t("resumeVariants.backToList")}</Link>
        <p className="text-sm text-muted-foreground">{t("resumeVariants.noVersions")}</p>
        <Button onClick={() => { void continueEditing(); }}>{t("resumeBuilder.blankDraft")}</Button>
      </div>
    );
  }
  const isArchived = Boolean(version.resumeVariant.archivedAt);
  const statusLocked = isArchived || version.submittedAttempts.length > 0 || version.status === "ARCHIVED";
  const workingDraftVersion = versions.find((row) => row.currentVersion && row.status === "DRAFT") ?? null;
  const isLegacyFrozenCurrent = !isArchived && !workingDraftVersion && (version.status === "FROZEN" || version.status === "SUBMITTED");
  const isViewingHistoricalSnapshot = !editable && Boolean(workingDraftVersion) && version.id !== workingDraftVersion?.id && (version.status === "FROZEN" || version.status === "SUBMITTED");
  const layout = parseResumeLayoutConfig(version.layoutConfig);
  const exportBaseName = resolveResumeExportFileBaseName({
    headerSnapshot: previewHeader,
    variantName,
    pattern: layout.exportFileNamePattern,
  });

  const evidenceMaterial = evidenceExpression?.materialId
    ? materials.find((row) => row.id === evidenceExpression.materialId) ??
      null
    : null;

  return (
    <div className="space-y-4">
      <ResumeWorkspaceToolbar
        variantName={variantName}
        nameEditable={false}
        onRename={() => undefined}
        targetJob={targetJob}
        jobs={jobs}
        targetDisabled={Boolean(version.resumeVariant.archivedAt)}
        onTargetJobChange={changeTargetJob}
        layout={layout}
        layoutEditable={editable}
        onLayoutChange={updateLayoutConfig}
        historyVersionNumber={version.versionNumber ?? versions.find((row) => row.id === version.id)?.versionNumber ?? 0}
        onOpenHistory={() => setHistoryOpen(true)}
        snapshotLabel={snapshotLabel}
        onSnapshotLabelChange={setSnapshotLabel}
        onSaveSnapshot={() => void saveSnapshot()}
        snapshotEditable={editable}
        exportControl={<ResumeExportControl key={version.id} versionId={version.id} status={version.status} beforeExport={flushDraft} onBusyChange={setExportBusy} archived={isArchived} fileBaseName={exportBaseName} />}
        statusAction={editable ? null : isLegacyFrozenCurrent ? (
          <Button size="sm" variant="outline" onClick={() => void continueEditing()}>{t("resumeVariants.continueEditing")}</Button>
        ) : !isArchived && (version.status === "FROZEN" || version.status === "SUBMITTED") ? (
          <Button size="sm" variant="outline" onClick={() => setConfirm({ kind: "restore", id: version.id })}>{t("resumeVariants.restoreToWorkingDraft")}</Button>
        ) : null}
        dangerAction={<Button size="sm" variant="destructive" disabled={statusLocked} onClick={() => setConfirm({ kind: "version", id: version.id })}>{t("resumeVariants.deleteVersion")}</Button>}
      />
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span>{t(statusKey(version.status))}{editable ? "" : ` · ${t("resumeVariants.readOnly")}`}</span>
        {version.submittedAttempts.length > 0 ? <span>{t("resumeVariants.statusLockedHint")}</span> : null}
      </div>

      {isViewingHistoricalSnapshot && workingDraftVersion ? (
        <div
          data-testid="historical-snapshot-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-blue-500/30 bg-blue-500/10 px-3 py-2 text-sm"
        >
          <span>{t("resumeVariants.viewingSnapshotBanner", { number: version.versionNumber ?? versions.find((row) => row.id === version.id)?.versionNumber ?? 0 })}</span>
          <Button size="sm" variant="outline" onClick={() => void load(workingDraftVersion.id)}>
            {t("resumeVariants.returnToWorkingDraft")}
          </Button>
        </div>
      ) : null}

      <ResumeBuilderDnd disabled={!editable} onSort={sortBuilder} onAttach={attachBuilder} onMoveItem={moveBuilderItem}>
      <div className="grid items-start gap-3 lg:grid-cols-[auto_minmax(0,1fr)]">
        <div className={libraryCollapsed ? "min-w-0 space-y-2 lg:sticky lg:top-4 lg:w-11" : "min-w-0 space-y-2 lg:sticky lg:top-4 lg:w-64"} data-testid="resume-workspace-left-rail">
          {!libraryCollapsed ? (
            <div className="flex rounded-lg border bg-muted/30 p-1 text-xs" role="tablist" aria-label={t("resumeVariants.leftRailTabs")}>
              <button
                type="button"
                role="tab"
                aria-selected={leftTab === "materials"}
                className={`flex-1 rounded-md px-2 py-1.5 ${leftTab === "materials" ? "bg-background font-medium shadow-sm" : "text-muted-foreground"}`}
                onClick={() => setLeftTab("materials")}
                data-testid="left-tab-materials"
              >
                {t("resumeVariants.leftTabMaterials")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={leftTab === "job"}
                disabled={!targetJob && leftTab !== "job"}
                title={!targetJob ? t("resumeVariants.leftTabJobDisabled") : undefined}
                className={`flex-1 rounded-md px-2 py-1.5 disabled:cursor-not-allowed disabled:opacity-50 ${leftTab === "job" ? "bg-background font-medium shadow-sm" : "text-muted-foreground"}`}
                onClick={() => setLeftTab("job")}
                data-testid="left-tab-job"
              >
                {t("resumeVariants.leftTabJob")}
              </button>
            </div>
          ) : null}
          {leftTab === "materials" ? (
            <ResumeMaterialLibrary
              materials={materials.filter((material) => material.type !== CAREER_MATERIAL_TYPE.EDUCATION)}
              sections={version.sections}
              disabled={!editable}
              collapsed={libraryCollapsed}
              onToggleCollapsed={setLibraryCollapsed}
              addedMaterialIds={new Set(version.sections.flatMap((section) => section.items.map((item) => item.careerMaterialItemId).filter((id): id is string => Boolean(id))))}
              onAdd={(source, sectionId) => void attachBuilder(source, { kind: "section", id: sectionId, parentId: version.id, orderedIds: [] })}
            />
          ) : targetJob ? (
            libraryCollapsed ? (
              <aside aria-label={t("resumeVariants.leftTabJob")}>
                <button
                  type="button"
                  className="flex h-72 w-11 flex-col items-center gap-3 rounded-lg border bg-card px-2 py-3 text-xs text-muted-foreground hover:bg-accent"
                  onClick={() => setLibraryCollapsed(false)}
                  data-testid="expand-target-job-compare"
                >
                  <span className="[writing-mode:vertical-rl]">{t("resumeVariants.leftTabJob")}</span>
                </button>
              </aside>
            ) : (
              <aside className="w-full min-w-0 space-y-3 overflow-x-hidden rounded-lg border p-3 lg:max-h-[calc(100vh-7rem)] lg:overflow-y-auto" aria-label={t("resumeVariants.leftTabJob")}>
                <div className="flex items-center justify-between gap-2">
                  <h2 className="font-medium">{t("resumeVariants.leftTabJob")}</h2>
                  <Button type="button" size="sm" variant="ghost" onClick={() => setLibraryCollapsed(true)}>
                    {t("resumeBuilder.collapseLibrary")}
                  </Button>
                </div>
                <ResumeTargetJobComparePanel jobOpportunityId={targetJob} />
              </aside>
            )
          ) : (
            <aside className="min-w-0 rounded-lg border p-3" data-testid="target-job-compare-unbound">
              <h2 className="font-medium">{t("resumeVariants.leftTabJob")}</h2>
              <p className="mt-2 text-sm text-muted-foreground">{t("resumeVariants.leftTabJobDisabled")}</p>
            </aside>
          )}
        </div>
        <div className="@container/editor min-w-0">
        <div className="flex min-w-0 flex-col items-stretch gap-3 lg:flex-row @max-2xl/editor:flex-col">
        <div className="min-w-0 flex-1 space-y-4">

          <Card>
            <CardHeader>
              <CardTitle className="text-base">{t("resumeVariants.headerTitle")}</CardTitle>
              <p className="text-sm text-muted-foreground">{t("resumeVariants.headerHint")}</p>
            </CardHeader>
            <CardContent className="grid gap-3 sm:grid-cols-2">
              {(
                [
                  ["fullName", "fieldFullName"],
                  ["headline", "fieldHeadline"],
                  ["email", "fieldEmail"],
                  ["phone", "fieldPhone"],
                  ["address", "fieldAddress"],
                  ["targetRole", "fieldTargetRole"],
                  ["wechatId", "fieldWechatId"],
                  ["currentCity", "fieldCurrentCity"],
                  ["graduationCohort", "fieldGraduationCohort"],
                ] as const
              ).map(([key, label]) => (
                <label key={key} className="text-sm">
                  <span className="mb-1 block text-muted-foreground">
                    {t(`resumeVariants.${label}`)}
                  </span>
                  <Input
                    value={headerForm[key]}
                    disabled={!editable}
                    onChange={(event) =>
                      { headerDirty.current = true; headerRevision.current += 1; setHeaderForm((current) => ({ ...current, [key]: event.target.value })); scheduleHeaderSave(); }
                    }
                    onBlur={saveHeaderNow}
                  />
                </label>
              ))}
              <label className="text-sm sm:col-span-2">
                <span className="mb-1 block text-muted-foreground">
                  {t("resumeVariants.fieldLinks")}
                </span>
                <Textarea
                  value={headerForm.links}
                  disabled={!editable}
                  onChange={(event) =>
                    { headerDirty.current = true; headerRevision.current += 1; setHeaderForm((current) => ({ ...current, links: event.target.value })); scheduleHeaderSave(); }
                  }
                  onBlur={saveHeaderNow}
                />
                <span className="mt-1 block text-xs text-muted-foreground">
                  {t("resumeVariants.fieldLinksHint")}
                </span>
              </label>
              {editable ? (
                <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
                  <Button size="sm" variant="outline" onClick={() => void syncHeader()}>
                    {t("resumeVariants.syncHeaderFromProfile")}
                  </Button>
                  <span className="text-xs text-muted-foreground">{t("resumeVariants.headerAutosaveHint")}</span>
                </div>
              ) : null}
            </CardContent>
          </Card>

          {editable ? (
            <div className="flex flex-wrap gap-2">
              <Input
                className="max-w-sm"
                value={sectionTitle}
                placeholder={t("resumeVariants.sectionTitlePlaceholder")}
                onChange={(event) => setSectionTitle(event.target.value)}
              />
              <Button onClick={() => void addSection()}>{t("resumeVariants.addSection")}</Button>
            </div>
          ) : null}

          {version.sections.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("resumeVariants.noSections")}</p>
          ) : (
            <BuilderSortableGroup ids={version.sections.map((s) => s.id)}>{version.sections.map((section, sectionIndex) => (
              <BuilderSortable key={section.id} disabled={!editable} hidden={Boolean(section.hiddenAt)} data={{ id: section.id, kind: "section", parentId: version.id, orderedIds: version.sections.map((s) => s.id) }}><Card>
                <CardHeader className="flex flex-col gap-2 space-y-0 p-4 pb-2">
                  {editable ? (
                    <Input
                      className="max-w-md font-medium"
                      value={liveTitles[section.id] ?? section.title}
                      onChange={(e) => setLiveTitles((current) => ({ ...current, [section.id]: e.target.value }))}
                      onBlur={(event) => {
                        const title = event.target.value.trim();
                        if (!title || title === section.title) return;
                        const previousTitle = section.title;
                        mutateVersionGraph((current) => updateSectionInGraph(current, section.id, (row) => ({ ...row, title })));
                        void run(
                          () => updateResumeSection({ sectionId: section.id, title }),
                          t("resumeVariants.saveSuccess"),
                          "status",
                          {
                            onSuccess: () => setLiveTitles((current) => { if (current[section.id]?.trim() !== title) return current; const next = { ...current }; delete next[section.id]; return next; }),
                            onError: () => {
                              mutateVersionGraph((current) => updateSectionInGraph(current, section.id, (row) => row.title === title ? { ...row, title: previousTitle } : row));
                              setLiveTitles((current) => {
                                if (current[section.id]?.trim() !== title) return current;
                                const next = { ...current };
                                delete next[section.id];
                                return next;
                              });
                            },
                          },
                        );
                      }}
                    />
                  ) : (
                    <CardTitle className="text-base">{section.title}</CardTitle>
                  )}
                  {editable ? (
                    <div className="flex flex-wrap gap-1">
                      {section.systemKind === "EDUCATION" ? (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => void applyBuilder(() => syncResumeEducationSection(section.id), {
                            onSuccess: async () => {
                              setLiveItemMeta((current) => {
                                const next = { ...current };
                                for (const row of section.items) delete next[row.id];
                                return next;
                              });
                              await refreshGraphSilently(version.id);
                            },
                          })}
                        >
                          {t("resumeBuilder.syncEducation")}
                        </Button>
                      ) : null}
                      {visibility("section", section.id, Boolean(section.hiddenAt))}
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={sectionIndex === 0}
                        onClick={() => {
                          const ordered = moveIds(
                            version.sections.map((row) => row.id),
                            sectionIndex,
                            -1,
                          );
                          if (!ordered) return;
                          void sortBuilder({ id: section.id, kind: "section", parentId: version.id, orderedIds: version.sections.map((row) => row.id) }, ordered);
                        }}
                      >
                        {t("resumeVariants.moveUp")}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={sectionIndex === version.sections.length - 1}
                        onClick={() => {
                          const ordered = moveIds(
                            version.sections.map((row) => row.id),
                            sectionIndex,
                            1,
                          );
                          if (!ordered) return;
                          void sortBuilder({ id: section.id, kind: "section", parentId: version.id, orderedIds: version.sections.map((row) => row.id) }, ordered);
                        }}
                      >
                        {t("resumeVariants.moveDown")}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setConfirm({ kind: "section", id: section.id })}
                      >
                        {t("resumeVariants.deleteSection")}
                      </Button>
                    </div>
                  ) : null}
                </CardHeader>
                <CardContent className="space-y-3 p-4 pt-2">
                  <BuilderSortableGroup ids={section.items.map((i) => i.id)}>{section.items.map((item, itemIndex) => (
                    <BuilderSortable key={item.id} disabled={!editable || section.systemKind === "EDUCATION"} hidden={Boolean(item.hiddenAt)} data={{ id: item.id, kind: "item", parentId: section.id, materialId: item.careerMaterialItemId, orderedIds: section.items.map((i) => i.id) }}><div className="rounded-md border p-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <p className="font-medium">
                            {item.materialTitleSnapshot ?? t("resumeVariants.manualItem")}
                          </p>
                          {item.careerMaterialItem ? (
                            <p className="text-xs text-muted-foreground">
                              {t(
                                `applicationProfile.materialType${item.careerMaterialItem.type}`,
                              )}
                            </p>
                          ) : null}
                        </div>
                        <div className="flex flex-wrap gap-1">
                          {item.careerMaterialItem ? (
                            <Button size="sm" variant="link" asChild>
                              <Link href="/dashboard/profile/application">
                                {t("resumeVariants.viewMaterial")}
                              </Link>
                            </Button>
                          ) : null}
                          {editable ? (
                            <>
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={itemIndex === 0}
                                onClick={() => {
                                  const ordered = moveIds(
                                    section.items.map((row) => row.id),
                                    itemIndex,
                                    -1,
                                  );
                                  if (!ordered) return;
                                  void sortBuilder({ id: item.id, kind: "item", parentId: section.id, materialId: item.careerMaterialItemId, orderedIds: section.items.map((row) => row.id) }, ordered);
                                }}
                              >
                                {t("resumeVariants.moveUp")}
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={itemIndex === section.items.length - 1}
                                onClick={() => {
                                  const ordered = moveIds(
                                    section.items.map((row) => row.id),
                                    itemIndex,
                                    1,
                                  );
                                  if (!ordered) return;
                                  void sortBuilder({ id: item.id, kind: "item", parentId: section.id, materialId: item.careerMaterialItemId, orderedIds: section.items.map((row) => row.id) }, ordered);
                                }}
                              >
                                {t("resumeVariants.moveDown")}
                              </Button>
                              {version.sections.length > 1 && section.systemKind !== "EDUCATION" ? (
                                <label className="text-xs">{t("resumeVariants.moveToSection")}
                                  <select aria-label={t("resumeVariants.moveToSection")} className="ml-1 rounded border bg-background p-1" value={section.id} onChange={(event) => {
                                    const targetSectionId = event.target.value;
                                    if (targetSectionId && targetSectionId !== section.id) void moveBuilderItem(item.id, targetSectionId, null);
                                  }}>
                                    {version.sections.map((row) => <option key={row.id} value={row.id}>{row.title}</option>)}
                                  </select>
                                </label>
                              ) : null}
                              {visibility("item", item.id, Boolean(item.hiddenAt))}
                              {item.careerMaterialItemId && (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  onClick={() => void applyBuilder(() => syncResumeMaterialTitle(item.id), {
                                    onSuccess: async () => {
                                      setLiveItemMeta((current) => {
                                        if (!(item.id in current)) return current;
                                        const next = { ...current };
                                        delete next[item.id];
                                        return next;
                                      });
                                      await refreshGraphSilently(version.id);
                                    },
                                  })}
                                >
                                  {t("resumeBuilder.syncTitle")}
                                </Button>
                              )}
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => setConfirm({ kind: "item", id: item.id })}
                              >
                                {t("resumeVariants.deleteItem")}
                              </Button>
                            </>
                          ) : null}
                        </div>
                      </div>

                      <ResumeItemMetaEditor
                        key={item.id}
                        itemId={item.id}
                        value={liveItemMeta[item.id] ?? resolveResumeItemMeta(item)}
                        savedMeta={resolveResumeItemMeta(item)}
                        editable={editable}
                        onChange={(next) => setLiveItemMeta((current) => ({ ...current, [item.id]: next }))}
                        onSave={(meta) => saveItemMeta(item, meta)}
                      />

                      <div className="mt-3 space-y-2">
                        {item.expressions.length === 0 ? (
                          <p className="text-sm text-muted-foreground">
                            {t("resumeVariants.noExpressions")}
                          </p>
                        ) : (
                          <BuilderSortableGroup ids={item.expressions.map((e) => e.id)}>{item.expressions.map((expression, expressionIndex) => (
                            <BuilderSortable key={expression.id} disabled={!editable || section.systemKind === "EDUCATION"} hidden={Boolean(expression.hiddenAt)} data={{ id: expression.id, kind: "expression", parentId: item.id, orderedIds: item.expressions.map((e) => e.id), label: expression.content }}>
                              <ResumeExpressionEditor
                                expression={expression}
                                value={liveExpressions[expression.id] ?? expression.content}
                                editable={editable}
                                pendingSplitCount={pasteSplits[expression.id]?.length ?? 0}
                                onValueChange={(value) => setLiveExpressions((current) => ({ ...current, [expression.id]: value }))}
                                onBlur={() => handleExpressionBlur(expression, item.id)}
                                onEnter={() => insertExpressionAfter(item.id, expression.id)}
                                onBackspaceEmpty={() => handleEmptyExpressionBackspace(expression, item.id)}
                                onPasteLines={(lines) => setPasteSplits((current) => ({ ...current, [expression.id]: lines }))}
                                onSplitPaste={() => splitPastedExpression(expression, item.id)}
                                onToggleKind={() => toggleExpressionKind(expression)}
                                onToggleHidden={() => void toggleVisibility("expression", expression.id, Boolean(expression.hiddenAt))}
                                onOpenEvidence={async () => {
                                  if (item.careerMaterialItemId && materials.length === 0) {
                                    const result = await listResumeCareerMaterials();
                                    if (result.success) setMaterials((result.data as MaterialOption[]) ?? []);
                                  }
                                  setEvidenceExpression({ expression, materialId: item.careerMaterialItemId });
                                  setSelectedEvidenceIds(expression.evidenceLinks.map((link) => link.careerEvidenceId));
                                }}
                                onDelete={() => void deleteExpressionById(expression.id)}
                                onBeforePolish={() => flushDraft()}
                                onApplyPolish={(content) => {
                                  setLiveExpressions((current) => ({ ...current, [expression.id]: content }));
                                  void persistExpressionContent(expression, item.id, content);
                                }}
                                registerRef={(node) => {
                                  if (node) expressionRefs.current.set(expression.id, node);
                                  else expressionRefs.current.delete(expression.id);
                                }}
                              />
                            </BuilderSortable>
                          ))}</BuilderSortableGroup>
                        )}
                        {editable ? (
                          <div className="flex flex-wrap gap-2">
                            <Input
                              className="max-w-xl"
                              value={expressionDrafts[item.id] ?? ""}
                              placeholder={t("resumeVariants.expressionPlaceholder")}
                              onChange={(event) =>
                                setExpressionDrafts((current) => ({
                                  ...current,
                                  [item.id]: event.target.value,
                                }))
                              }
                            />
                            <Button
                              size="sm"
                              onClick={() => {
                                const content = (expressionDrafts[item.id] ?? "").trim();
                                if (!content) return;
                                addManualExpression(item);
                              }}
                            >
                              {t("resumeVariants.addExpression")}
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    </div></BuilderSortable>
                  ))}</BuilderSortableGroup>

                  {editable ? (
                    <div className="flex flex-wrap gap-2">
                      {section.systemKind !== "EDUCATION" ? (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => void openMaterialPicker(section.id)}
                        >
                          {t("resumeVariants.addMaterial")}
                        </Button>
                      ) : null}
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          void run(
                            () => createResumeSectionItem({
                              sectionId: section.id,
                              itemKind: section.systemKind === "EDUCATION" ? "EDUCATION" : undefined,
                            }),
                            t("resumeVariants.saveSuccess"),
                            "toast",
                          ).then((ok) => {
                            if (ok) void reloadSelected(version.id);
                          });
                        }}
                      >
                        {t(section.systemKind === "EDUCATION" ? "resumeVariants.addEducationItem" : "resumeVariants.addManualItem")}
                      </Button>
                    </div>
                  ) : null}
                </CardContent>
              </Card></BuilderSortable>
            ))}</BuilderSortableGroup>
          )}
        </div>
        <ResumePreviewPane><ResumePagedPreview headerSnapshot={previewHeader} sections={previewSections} layoutConfig={version.layoutConfig} pageTarget={layout.pageTarget} onCompactLayout={editable ? applyCompactLayout : undefined} /></ResumePreviewPane>
        </div>
        </div>
      </div>
      </ResumeBuilderDnd>
      <Sheet open={historyOpen} onOpenChange={setHistoryOpen}>
        <SheetContent side="right" className="w-[95vw] overflow-y-auto sm:max-w-4xl">
          <SheetHeader>
            <SheetTitle>{t("resumeBuilder.historySnapshotsWithVersion", { number: version.versionNumber ?? 0 })}</SheetTitle>
          </SheetHeader>
          <div className="mt-4 grid gap-4 md:grid-cols-[190px_minmax(0,1fr)]">
            <div className="space-y-2" data-testid="resume-version-switcher">
              {[...versions].sort((a, b) => b.versionNumber - a.versionNumber).map((row) => {
                const time = row.frozenAt ?? row.createdAt ?? null;
                const submitted = (row.submittedAttempts?.length ?? 0) > 0 || row.status === "SUBMITTED";
                return (
                  <div key={row.id} className={`rounded-lg border p-2 text-sm ${row.id === version.id ? "border-primary bg-primary/5" : ""}`}>
                    <button type="button" className="w-full text-left" onClick={async () => { if (await flushDraft()) await load(row.id); }}>
                      <span className="flex items-center justify-between gap-2 font-medium">
                        <span>{t("resumeVariants.versionNumber", { number: row.versionNumber })}</span>
                        {submitted ? <span className="rounded-full bg-blue-500/10 px-1.5 py-0.5 text-[11px] text-blue-700 dark:text-blue-300">{t("resumeBuilder.submittedBadge")}</span> : null}
                      </span>
                      {row.label ? <span className="mt-1 block text-xs">{row.label}</span> : null}
                      <span className="mt-1 block text-xs text-muted-foreground">
                        {time ? new Date(time).toLocaleString() : t(statusKey(row.status))}
                        {row.currentVersion ? ` · ${t("resumeVariants.currentVersion")}` : ""}
                      </span>
                    </button>
                    {!row.currentVersion && !isArchived && (row.status === "FROZEN" || row.status === "SUBMITTED") ? (
                      <Button type="button" size="sm" variant="outline" className="mt-2 h-7 w-full text-xs" onClick={() => setConfirm({ kind: "restore", id: row.id })}>
                        {t("resumeVariants.restoreToWorkingDraft")}
                      </Button>
                    ) : null}
                  </div>
                );
              })}
            </div>
            <div className="min-w-0 space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <label className="text-sm">{t("resumeBuilder.compare")}
                  <select aria-label={t("resumeBuilder.compare")} className="ml-2 rounded border bg-background p-2" value={compareId} onChange={(event) => { setCompareId(event.target.value); setComparison(null); }}>
                    <option value="">—</option>
                    {versions.filter((row) => row.id !== version.id).map((row) => <option key={row.id} value={row.id}>v{row.versionNumber}</option>)}
                  </select>
                </label>
                <Button variant="outline" size="sm" disabled={!compareId} onClick={async () => {
                  if (!(await flushDraft())) return;
                  const result = await compareResumeVersions({ beforeId: compareId, afterId: version.id });
                  if (result.success) setComparison(result.data as typeof comparison);
                  else toastError(result.message);
                }}>{t("resumeBuilder.compare")}</Button>
              </div>
              {comparison ? (
                <div className="space-y-3">
                  <p className="text-xs text-muted-foreground">{t("resumeBuilder.auditHint")}</p>
                  <ResumeVersionDiffView changes={comparison.changes} before={comparison.before} after={comparison.after} />
                  <div className="grid gap-3 xl:grid-cols-2">
                    <ResumePreview headerSnapshot={comparison.before.headerSnapshot} sections={comparison.before.sections} layoutConfig={comparison.before.layoutConfig} />
                    <ResumePreview headerSnapshot={comparison.after.headerSnapshot} sections={comparison.after.sections} layoutConfig={comparison.after.layoutConfig} />
                  </div>
                </div>
              ) : <p className="text-sm text-muted-foreground">{t("resumeBuilder.selectSnapshotToCompare")}</p>}
            </div>
          </div>
        </SheetContent>
      </Sheet>

      {editable ? (
        <p className="text-xs text-muted-foreground">{t("resumeVariants.freezeHint")}</p>
      ) : version.status === "FROZEN" || version.status === "SUBMITTED" ? (
        <p className="text-xs text-muted-foreground">{t("resumeVariants.createNewDraftHint")}</p>
      ) : null}
      <p className="text-xs text-muted-foreground">{t("resumeVariants.staleEvidenceNote")}</p>

      <Dialog
        open={materialSectionId != null}
        onOpenChange={(open) => {
          if (!open) setMaterialSectionId(null);
        }}
      >
        <DialogContent className="max-h-[80vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t("resumeVariants.materialPickerTitle")}</DialogTitle>
          </DialogHeader>
          {groupedMaterials.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {t("resumeVariants.materialPickerEmpty")}
            </p>
          ) : (
            groupedMaterials.map(([type, list]) => (
              <div key={type} className="space-y-2">
                <h3 className="text-sm font-medium">
                  {t(`applicationProfile.materialType${type}`)}
                </h3>
                {list.map((material) => (
                  <button
                    key={material.id}
                    className="block w-full rounded-md border px-3 py-2 text-left text-sm hover:bg-accent"
                    onClick={() => {
                      if (!materialSectionId) return;
                      setMaterialSectionId(null);
                      void attachBuilder(
                        { kind: "material", materialId: material.id, label: material.title },
                        { kind: "section", id: materialSectionId, parentId: version.id, orderedIds: [] },
                      );
                    }}
                  >
                    {material.title}
                  </button>
                ))}
              </div>
            ))
          )}
        </DialogContent>
      </Dialog>

      <Dialog
        open={evidenceExpression != null}
        onOpenChange={(open) => {
          if (!open) setEvidenceExpression(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("resumeVariants.evidencePickerTitle")}</DialogTitle>
          </DialogHeader>
          {!evidenceExpression?.materialId ? (
            <p className="text-sm text-muted-foreground">
              {t("resumeVariants.evidencePickerManual")}
            </p>
          ) : !evidenceMaterial || evidenceMaterial.evidence.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {t("resumeVariants.evidencePickerEmpty")}
            </p>
          ) : (
            <div className="space-y-2">
              {evidenceMaterial.evidence.map((evidence) => {
                const checked = selectedEvidenceIds.includes(evidence.id);
                return (
                  <label key={evidence.id} className="flex items-start gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => {
                        setSelectedEvidenceIds((current) =>
                          checked
                            ? current.filter((id) => id !== evidence.id)
                            : [...current, evidence.id],
                        );
                      }}
                    />
                    <span>{evidence.content}</span>
                  </label>
                );
              })}
              <Button
                size="sm"
                onClick={() => {
                  if (!evidenceExpression) return;
                  const target = evidenceExpression.expression;
                  const previousLinks = target.evidenceLinks;
                  const previousStatus = target.evidenceStatus;
                  const nextLinks = selectedEvidenceIds.map((evidenceId) => ({ id: `tmp-evidence-link-${target.id}-${evidenceId}`, careerEvidenceId: evidenceId }));
                  mutateVersionGraph((current) => updateExpressionInGraph(current, target.id, (row) => ({
                    ...row,
                    evidenceLinks: nextLinks,
                    evidenceStatus: nextLinks.length ? EVIDENCE_STATUS.LINKED : EVIDENCE_STATUS.UNLINKED,
                  })));
                  setEvidenceExpression(null);
                  if (!isTemporaryResumeId(target.id)) {
                    void run(
                      (resolveId) => replaceResumeExpressionEvidence({
                        expressionId: resolveId(target.id),
                        evidenceIds: selectedEvidenceIds,
                      }),
                      t("resumeVariants.saveSuccess"),
                      "status",
                      {
                        onSuccess: (data) => {
                          const updated = data as ExpressionRow | undefined;
                          if (updated?.id) mutateVersionGraph((current) => updateExpressionInGraph(current, target.id, (row) => ({ ...row, ...updated })));
                        },
                        onError: () => mutateVersionGraph((current) => updateExpressionInGraph(current, target.id, (row) => ({ ...row, evidenceLinks: previousLinks, evidenceStatus: previousStatus }))),
                      },
                    );
                  }
                }}
              >
                {t("common.save")}
              </Button>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <DeleteAlertDialog
        pageTitle=""
        open={confirm != null}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
        onDelete={() => void confirmAction()}
        alertTitle={
          confirm?.kind === "restore"
            ? t("resumeVariants.restoreSnapshotConfirmTitle")
            : confirm?.kind === "section"
              ? t("resumeVariants.deleteSectionConfirm")
              : confirm?.kind === "version"
                ? t("resumeVariants.deleteVersionConfirm")
                : t("resumeVariants.deleteItemConfirm")
        }
        alertDescription={
          confirm?.kind === "restore"
            ? t("resumeVariants.restoreSnapshotConfirmDescription")
            : confirm?.kind === "version"
              ? t("resumeVariants.deleteVersionDescription")
              : t("resumeBuilder.deleteWarning")
        }
        actionLabel={
          confirm?.kind === "restore" ? t("resumeVariants.restoreToWorkingDraft") : t("common.delete")
        }
        actionVariant={confirm?.kind === "restore" ? "default" : "destructive"}
      />
    </div>
  );
}
