"use client";

import { useState, type ReactNode, type SyntheticEvent } from "react";
import {
  DndContext,
  DragOverlay,
  useDraggable,
  closestCenter,
  pointerWithin,
  PointerSensor,
  KeyboardSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
  type Collision,
  type DroppableContainer,
} from "@dnd-kit/core";
import { useSortable, SortableContext, verticalListSortingStrategy, sortableKeyboardCoordinates, arrayMove } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Check, GripVertical, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { useI18n } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export type BuilderDrop = { kind: "section" | "item" | "expression"; id: string; parentId: string; orderedIds: string[]; materialId?: string | null; label?: string };
export type LibraryDrag = { kind: "material"; materialId: string; evidenceId?: string; label?: string };
type ActiveDrag = BuilderDrop | LibraryDrag;

export function shouldMapMaterialItemHitToSection(source: ActiveDrag | undefined, target: BuilderDrop | undefined): boolean {
  return source?.kind === "material" && !source.evidenceId && target?.kind === "item";
}

export function builderDropFromCollision(collision: Collision): BuilderDrop | undefined {
  const data = collision.data as { droppableContainer?: DroppableContainer; current?: BuilderDrop } | undefined;
  const target = (data?.droppableContainer?.data?.current ?? data?.current) as BuilderDrop | undefined;
  return target && ["section", "item", "expression"].includes(target.kind) ? target : undefined;
}

export function mapMaterialItemCollisionToSection(source: ActiveDrag | undefined, collisions: Collision[], containers: DroppableContainer[]): Collision | null {
  const itemHit = collisions.find((collision) => builderDropFromCollision(collision)?.kind === "item");
  const itemTarget = itemHit ? builderDropFromCollision(itemHit) : undefined;
  if (!shouldMapMaterialItemHitToSection(source, itemTarget) || !itemTarget) return null;
  const sectionCollision = collisions.find((collision) => {
    const target = builderDropFromCollision(collision);
    return target?.kind === "section" && target.id === itemTarget.parentId;
  });
  if (sectionCollision) return sectionCollision;
  const sectionContainer = containers.find((container) => {
    const target = container.data.current as BuilderDrop | undefined;
    return target?.kind === "section" && target.id === itemTarget.parentId;
  });
  return sectionContainer ? { id: sectionContainer.id, data: { droppableContainer: sectionContainer, value: 0 } } : null;
}

export function ResumeBuilderDnd({ children, disabled, onSort, onAttach, onMoveItem }: { children: ReactNode; disabled: boolean; onSort: (target: BuilderDrop, ids: string[]) => Promise<void>; onAttach: (source: LibraryDrag, target: BuilderDrop) => Promise<void>; onMoveItem: (itemId: string, targetSectionId: string, beforeItemId: string | null) => Promise<void> }) {
  const candidatesFor = (source: ActiveDrag | undefined, target: BuilderDrop | undefined) => {
    if (!source || !target) return false;
    if (source.kind === "material") return target.kind === "section" || Boolean(source.evidenceId && target.kind === "item" && target.materialId === source.materialId);
    if (source.kind === "item") {
      if (target.kind === "item") return true;
      return target.kind === "section" && target.id !== source.parentId;
    }
    return target.kind === source.kind && target.parentId === source.parentId;
  };
  const keyboardCoordinates: typeof sortableKeyboardCoordinates = (event, args) => {
    const source = args.context.active?.data.current as ActiveDrag | undefined;
    if (source?.kind === "material" && ["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(event.code)) {
      event.preventDefault();
      const targets = args.context.droppableContainers.getEnabled().filter((c) => candidatesFor(source, c.data.current as BuilderDrop | undefined) && args.context.droppableRects.has(c.id));
      const current = targets.findIndex((c) => c.id === args.context.over?.id);
      const forward = event.code === "ArrowDown" || event.code === "ArrowRight";
      const index = current < 0 ? (forward ? 0 : targets.length - 1) : Math.max(0, Math.min(targets.length - 1, current + (forward ? 1 : -1)));
      const rect = targets[index] && args.context.droppableRects.get(targets[index].id);
      const active = args.context.collisionRect;
      if (rect && active) return { x: rect.left + (rect.width - active.width) / 2, y: rect.top + (rect.height - active.height) / 2 };
      return;
    }
    const containers = new Proxy(args.context.droppableContainers, {
      get(target, key) {
        if (key === "getEnabled") return () => target.getEnabled().filter((c) => candidatesFor(source, c.data.current as BuilderDrop | undefined));
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return sortableKeyboardCoordinates(event, { ...args, context: { ...args.context, droppableContainers: containers } });
  };
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }), useSensor(KeyboardSensor, { coordinateGetter: keyboardCoordinates }));
  const [busy, setBusy] = useState(false);
  const [activeDrag, setActiveDrag] = useState<ActiveDrag | null>(null);
  const collision = (args: Parameters<typeof closestCenter>[0]) => {
    const source = args.active.data.current as ActiveDrag | undefined;
    const candidates = args.droppableContainers.filter((c) => candidatesFor(source, c.data.current as BuilderDrop | undefined));
    if (args.pointerCoordinates) {
      if (source?.kind === "material" && !source.evidenceId) {
        const itemContainers = args.droppableContainers.filter((container) => (container.data.current as BuilderDrop | undefined)?.kind === "item" && container.id !== args.active.id);
        const itemHits = pointerWithin({ ...args, droppableContainers: itemContainers });
        const mappedSectionHit = mapMaterialItemCollisionToSection(source, itemHits, args.droppableContainers);
        if (mappedSectionHit) return [mappedSectionHit];
      }
      const underPointer = pointerWithin({ ...args, droppableContainers: candidates.filter((c) => c.id !== args.active.id) });
      if (underPointer.length) {
        const itemHit = underPointer.find((collision) => builderDropFromCollision(collision)?.kind === "item");
        if (itemHit) return [itemHit];
        return underPointer;
      }
    }
    return closestCenter({ ...args, droppableContainers: candidates });
  };
  const end = async ({ active, over }: DragEndEvent) => {
    if (disabled || busy || !over || active.id === over.id) return;
    const source = active.data.current as ActiveDrag | undefined;
    const target = over.data.current as BuilderDrop | undefined;
    if (!source || !target || !["section", "item", "expression"].includes(target.kind)) return;
    setBusy(true);
    try {
      if (source.kind === "material") await onAttach(source, target);
      else if (source.kind === "item" && target.kind === "item" && source.parentId !== target.parentId) await onMoveItem(source.id, target.parentId, target.id);
      else if (source.kind === "item" && target.kind === "section" && source.parentId !== target.id) await onMoveItem(source.id, target.id, null);
      else if (source.kind === target.kind && source.parentId === target.parentId) {
        const from = source.orderedIds.indexOf(source.id), to = source.orderedIds.indexOf(target.id);
        if (from >= 0 && to >= 0) await onSort(source, arrayMove(source.orderedIds, from, to));
      }
    } finally { setBusy(false); }
  };
  const start = (event: DragStartEvent) => {
    setActiveDrag((event.active.data.current as ActiveDrag | undefined) ?? null);
  };
  const clearActive = () => setActiveDrag(null);
  return (
    <DndContext sensors={sensors} collisionDetection={collision} onDragStart={start} onDragEnd={(event) => { clearActive(); void end(event); }} onDragCancel={clearActive}>
      <div aria-busy={busy}>{children}</div>
      <DragOverlay dropAnimation={null}>
        {activeDrag ? (
          <div data-testid="resume-drag-overlay" className="max-w-xs rounded-md border bg-background/95 px-3 py-2 text-sm shadow-xl">
            <span className="line-clamp-3">{activeDrag.label ?? (activeDrag.kind === "material" ? activeDrag.materialId : activeDrag.id)}</span>
          </div>
        ) : null}
      </DragOverlay>
    </DndContext>
  );
}

export function BuilderSortableGroup({ ids, children }: { ids: string[]; children: ReactNode }) {
  return <SortableContext items={ids} strategy={verticalListSortingStrategy}>{children}</SortableContext>;
}

export function BuilderSortable({ data, disabled, hidden, children }: { data: BuilderDrop; disabled: boolean; hidden?: boolean; children: ReactNode }) {
  const { t } = useI18n();
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isOver } = useSortable({ id: data.id, data, disabled });
  const sectionDropTarget = isOver && data.kind === "section";
  return (
    <div
      data-resume-sortable={data.id}
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={`relative min-w-0 ${hidden ? "opacity-60" : ""} ${isOver && data.kind !== "section" ? "ring-2 ring-primary" : ""} ${sectionDropTarget ? "rounded-lg outline-2 outline-dashed outline-primary/70 outline-offset-4 bg-primary/5" : ""}`}
    >
      {sectionDropTarget ? <span className="pointer-events-none absolute -top-3 right-3 z-20 rounded-full bg-primary px-2 py-0.5 text-xs text-primary-foreground">{t("resumeBuilder.dropHere")}</span> : null}
      <div className="flex min-w-0 items-start gap-1">
        {!disabled && (
          <button
            ref={setActivatorNodeRef}
            type="button"
            {...attributes}
            {...listeners}
            aria-label={t("resumeBuilder.dragHandle")}
            data-drag-handle-kind={data.kind}
            className="mt-2 shrink-0 rounded bg-background p-1 text-muted-foreground hover:bg-accent hover:text-foreground touch-none"
          >
            <GripVertical className="h-4 w-4" />
          </button>
        )}
        <div className="min-w-0 flex-1">{children}</div>
      </div>
    </div>
  );
}

function stopDragControl(event: SyntheticEvent) {
  event.stopPropagation();
}

function LibraryEntry({ label, data, disabled, added, onAdd }: { label: string; data: LibraryDrag; disabled: boolean; added?: boolean; onAdd: () => void }) {
  const { t } = useI18n();
  const dragData = { ...data, label };
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id: `library:${data.materialId}:${data.evidenceId ?? "all"}`, data: dragData, disabled });
  return (
    <div
      ref={setNodeRef}
      {...attributes}
      {...listeners}
      data-testid={`library-entry-${data.materialId}${data.evidenceId ? `-${data.evidenceId}` : ""}`}
      className={`flex items-start gap-2 rounded border bg-background p-2 select-none ${disabled ? "" : "cursor-grab active:cursor-grabbing"} ${isDragging ? "opacity-40" : ""}`}
    >
      <GripVertical className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-xs">{label}</span>
      {added ? (
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/10 px-1.5 py-0.5 text-[11px] text-emerald-700 dark:text-emerald-300">
          <Check className="h-3 w-3" />{t("resumeBuilder.addedToDraft")}
        </span>
      ) : null}
      <Button size="sm" variant="ghost" disabled={disabled} onClick={onAdd} onPointerDown={stopDragControl} onKeyDown={stopDragControl}>{t("resumeBuilder.add")}</Button>
    </div>
  );
}

export function ResumeMaterialLibrary({ materials, sections, disabled, onAdd, collapsed = false, onToggleCollapsed, addedMaterialIds }: {
  materials: { id: string; title: string; type: string; summary?: string; evidence: { id: string; content: string }[] }[];
  sections: { id: string; title: string }[];
  disabled: boolean;
  onAdd: (source: LibraryDrag, sectionId: string) => void;
  collapsed?: boolean;
  onToggleCollapsed?: (collapsed: boolean) => void;
  addedMaterialIds?: Set<string>;
}) {
  const { t } = useI18n();
  const [search, setSearch] = useState("");
  const [target, setTarget] = useState("");
  const selected = sections.some((s) => s.id === target) ? target : sections[0]?.id ?? "";
  const libraryMaterials = materials.filter((material) => material.type !== "EDUCATION");
  const matches = libraryMaterials.filter((m) => `${m.title} ${m.evidence.map((e) => e.content).join(" ")}`.toLocaleLowerCase().includes(search.toLocaleLowerCase()));
  const groups = [...new Set(matches.map((m) => m.type))];

  if (collapsed) {
    return (
      <aside className="xl:sticky xl:top-4" aria-label={t("resumeBuilder.library")}>
        <button
          type="button"
          aria-label={t("resumeBuilder.expandLibrary")}
          className="flex h-72 w-11 flex-col items-center gap-3 rounded-lg border bg-card px-2 py-3 text-xs text-muted-foreground hover:bg-accent"
          onClick={() => onToggleCollapsed?.(false)}
        >
          <PanelLeftOpen className="h-4 w-4" />
          <span className="[writing-mode:vertical-rl]">{t("resumeBuilder.library")}</span>
        </button>
      </aside>
    );
  }

  return (
    <aside className="min-w-0 space-y-3 rounded-lg border p-3 xl:sticky xl:top-4 xl:max-h-[85vh] xl:overflow-y-auto" aria-label={t("resumeBuilder.library")}>
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-medium">{t("resumeBuilder.library")}</h2>
        <Button type="button" size="icon" variant="ghost" aria-label={t("resumeBuilder.collapseLibrary")} onClick={() => onToggleCollapsed?.(true)}>
          <PanelLeftClose className="h-4 w-4" />
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{t("resumeBuilder.libraryHint")}</p>
      <Input aria-label={t("resumeBuilder.search")} placeholder={t("resumeBuilder.search")} value={search} onChange={(e) => setSearch(e.target.value)} />
      <label className="block text-xs">{t("resumeBuilder.targetSection")}<select className="mt-1 w-full rounded border bg-background p-2" value={selected} disabled={disabled || !sections.length} onChange={(e) => setTarget(e.target.value)}>{sections.map((s) => <option key={s.id} value={s.id}>{s.title}</option>)}</select></label>
      {!matches.length && <p className="text-sm text-muted-foreground">{t("resumeVariants.materialPickerEmpty")}</p>}
      {groups.map((type) => <div key={type} className="space-y-2"><h3 className="text-sm font-medium">{t(`applicationProfile.materialType${type}`)}</h3>{matches.filter((m) => m.type === type).map((m) => <div key={m.id} className="space-y-1">
        <LibraryEntry label={m.summary || m.title} disabled={disabled || !selected} added={addedMaterialIds?.has(m.id)} data={{ kind: "material", materialId: m.id, label: m.summary || m.title }} onAdd={() => onAdd({ kind: "material", materialId: m.id }, selected)} />
        <details className="ml-3"><summary className="cursor-pointer text-xs" onPointerDown={stopDragControl} onKeyDown={stopDragControl}>{t("resumeBuilder.evidence", { count: m.evidence.length })}</summary><div className="mt-1 space-y-1">{m.evidence.map((e) => <LibraryEntry key={e.id} label={e.content} disabled={disabled || !selected} data={{ kind: "material", materialId: m.id, evidenceId: e.id, label: e.content }} onAdd={() => onAdd({ kind: "material", materialId: m.id, evidenceId: e.id }, selected)} />)}</div></details>
      </div>)}</div>)}
    </aside>
  );
}
