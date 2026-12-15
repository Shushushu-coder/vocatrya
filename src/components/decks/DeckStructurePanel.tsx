"use client";

import type { ReactNode } from "react";
import {
  DndContext,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { GripVertical, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import {
  moveItem,
  type DecisionTreeSlide,
  type DeckSlide,
  type RetroCompareSlide,
  type StageFlowSlide,
  type StarOverviewSlide,
  type SwimlaneSopSlide,
} from "@/lib/decks/schema";
import { cn } from "@/lib/utils";

type Translate = (key: string, params?: Record<string, string | number>) => string;

function makeId(prefix: string): string {
  return `${prefix}-${globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)}`;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2 rounded-md border p-3">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

function SortableRows({
  ids,
  onReorder,
  children,
}: {
  ids: string[];
  onReorder: (from: number, to: number) => void;
  children: ReactNode;
}) {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 8 } }));
  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const from = ids.indexOf(String(active.id));
    const to = ids.indexOf(String(over.id));
    if (from >= 0 && to >= 0) onReorder(from, to);
  };
  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
      <SortableContext items={ids} strategy={verticalListSortingStrategy}>
        <div className="space-y-1.5">{children}</div>
      </SortableContext>
    </DndContext>
  );
}

function SortableRow({
  id,
  label,
  children,
  className,
}: {
  id: string;
  label: string;
  children: ReactNode;
  className?: string;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id });
  return (
    <div
      ref={setNodeRef}
      className={cn("flex items-start gap-1 rounded-md border bg-card p-1", isDragging && "z-10 opacity-80 shadow-md", className)}
      style={{ transform: CSS.Transform.toString(transform), transition: transition ?? undefined }}
    >
      <button
        type="button"
        aria-label={label}
        className="mt-1 cursor-grab rounded-sm p-1 text-muted-foreground hover:bg-accent active:cursor-grabbing"
        {...attributes}
        {...listeners}
      >
        <GripVertical className="h-3.5 w-3.5" />
      </button>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

function TextArrayEditor({
  title,
  items,
  min,
  max,
  addLabel,
  removeLabel,
  inputLabel,
  reorderLabel,
  onChange,
}: {
  title: string;
  items: string[];
  min: number;
  max: number;
  addLabel: string;
  removeLabel: string;
  inputLabel: (index: number) => string;
  reorderLabel: string;
  onChange: (items: string[]) => void;
}) {
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <Label className="text-xs font-medium">{title}</Label>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 px-2 text-xs"
          disabled={items.length >= max}
          onClick={() => onChange([...items, ""])}
        >
          <Plus className="h-3 w-3" />
          {addLabel}
        </Button>
      </div>
      <SortableRows
        ids={items.map((_, index) => `${title}-${index}`)}
        onReorder={(from, to) => onChange(moveItem(items, from, to))}
      >
        {items.map((item, index) => (
          <SortableRow key={`${title}-${index}`} id={`${title}-${index}`} label={reorderLabel}>
            <div className="flex items-center gap-1">
              <Input
                value={item}
                aria-label={inputLabel(index)}
                className="h-8 text-xs"
                maxLength={240}
                onChange={(event) => onChange(items.map((entry, entryIndex) => (entryIndex === index ? event.target.value : entry)))}
              />
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="h-8 w-8 shrink-0"
                disabled={items.length <= min}
                aria-label={removeLabel}
                onClick={() => onChange(items.filter((_, entryIndex) => entryIndex !== index))}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </div>
          </SortableRow>
        ))}
      </SortableRows>
    </div>
  );
}

function StarEditor({
  slide,
  t,
  onChange,
}: {
  slide: StarOverviewSlide;
  t: Translate;
  onChange: (slide: StarOverviewSlide) => void;
}) {
  const arrayLabels = {
    min: 2,
    max: 4,
    addLabel: t("decks.structure.addItem"),
    removeLabel: t("decks.structure.removeItem"),
    reorderLabel: t("decks.structure.reorderItem"),
  };
  return (
    <>
      <Section title={t("decks.canvas.contextTitle")}>
        <TextArrayEditor
          {...arrayLabels}
          title={t("decks.structure.contextItems")}
          items={slide.contextItems}
          inputLabel={(index) => `${t("decks.structure.contextItems")} ${index + 1}`}
          onChange={(contextItems) => onChange({ ...slide, contextItems })}
        />
      </Section>
      <Section title={t("decks.canvas.solutionTitle")}>
        <TextArrayEditor
          {...arrayLabels}
          title={t("decks.structure.solutionHighlights")}
          items={slide.solutionHighlights}
          inputLabel={(index) => `${t("decks.structure.solutionHighlights")} ${index + 1}`}
          onChange={(solutionHighlights) => onChange({ ...slide, solutionHighlights })}
        />
      </Section>
      <Section title={t("decks.canvas.resultsTitle")}>
        <div className="space-y-2">
          {slide.metrics.map((metric, index) => (
            <div key={metric.id} className="space-y-1 rounded-md border p-2">
              <div className="flex items-center gap-1">
                <Input
                  value={metric.value}
                  aria-label={`${t("decks.structure.metricValue")} ${index + 1}`}
                  className="h-8 text-xs"
                  maxLength={80}
                  onChange={(event) =>
                    onChange({
                      ...slide,
                      metrics: slide.metrics.map((entry, entryIndex) =>
                        entryIndex === index ? { ...entry, value: event.target.value } : entry,
                      ),
                    })
                  }
                />
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="h-8 w-8"
                  disabled={slide.metrics.length <= 2}
                  aria-label={t("decks.structure.removeItem")}
                  onClick={() => onChange({ ...slide, metrics: slide.metrics.filter((_, entryIndex) => entryIndex !== index) })}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
              <Input
                value={metric.label}
                aria-label={`${t("decks.structure.metricLabel")} ${index + 1}`}
                className="h-8 text-xs"
                maxLength={120}
                placeholder={t("decks.structure.metricLabel")}
                onChange={(event) =>
                  onChange({
                    ...slide,
                    metrics: slide.metrics.map((entry, entryIndex) =>
                      entryIndex === index ? { ...entry, label: event.target.value } : entry,
                    ),
                  })
                }
              />
              <Input
                value={metric.note ?? ""}
                aria-label={`${t("decks.structure.metricNote")} ${index + 1}`}
                className="h-8 text-xs"
                maxLength={240}
                placeholder={t("decks.structure.metricNote")}
                onChange={(event) =>
                  onChange({
                    ...slide,
                    metrics: slide.metrics.map((entry, entryIndex) =>
                      entryIndex === index ? { ...entry, note: event.target.value } : entry,
                    ),
                  })
                }
              />
            </div>
          ))}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 px-2 text-xs"
            disabled={slide.metrics.length >= 4}
            onClick={() => onChange({ ...slide, metrics: [...slide.metrics, { id: makeId("metric"), value: "", label: "" }] })}
          >
            <Plus className="h-3 w-3" />
            {t("decks.structure.addMetric")}
          </Button>
        </div>
      </Section>
    </>
  );
}

function StageEditor({
  slide,
  t,
  onChange,
}: {
  slide: StageFlowSlide;
  t: Translate;
  onChange: (slide: StageFlowSlide) => void;
}) {
  const updateStage = (index: number, patch: Partial<StageFlowSlide["stages"][number]>) => {
    onChange({
      ...slide,
      stages: slide.stages.map((stage, stageIndex) => (stageIndex === index ? { ...stage, ...patch } : stage)),
    });
  };
  return (
    <Section title={t("decks.structure.stages")}>
      <div className="space-y-2">
        <SortableRows
          ids={slide.stages.map((stage) => stage.id)}
          onReorder={(from, to) => onChange({ ...slide, stages: moveItem(slide.stages, from, to) })}
        >
          {slide.stages.map((stage, index) => (
            <SortableRow key={stage.id} id={stage.id} label={t("decks.structure.reorderItem")}>
              <div className="space-y-1.5 pb-1">
                <div className="flex items-center gap-1">
                  <Input
                    value={stage.title}
                    aria-label={`${t("decks.structure.stageTitle")} ${index + 1}`}
                    className="h-8 text-xs"
                    maxLength={120}
                    placeholder={t("decks.structure.stageTitle")}
                    onChange={(event) => updateStage(index, { title: event.target.value })}
                  />
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="h-8 w-8"
                    disabled={slide.stages.length <= 3}
                    aria-label={t("decks.structure.removeItem")}
                    onClick={() => onChange({ ...slide, stages: slide.stages.filter((_, stageIndex) => stageIndex !== index) })}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
                <Textarea
                  value={stage.summary}
                  aria-label={`${t("decks.structure.stageSummary")} ${index + 1}`}
                  className="min-h-16 text-xs"
                  maxLength={500}
                  placeholder={t("decks.structure.stageSummary")}
                  onChange={(event) => updateStage(index, { summary: event.target.value })}
                />
                <Input
                  value={stage.deliverable ?? ""}
                  aria-label={`${t("decks.structure.deliverable")} ${index + 1}`}
                  className="h-8 text-xs"
                  maxLength={240}
                  placeholder={t("decks.structure.deliverable")}
                  onChange={(event) => updateStage(index, { deliverable: event.target.value })}
                />
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={stage.isKeyMilestone}
                    onChange={(event) => updateStage(index, { isKeyMilestone: event.target.checked })}
                  />
                  {t("decks.canvas.keyMilestoneLabel")}
                </label>
              </div>
            </SortableRow>
          ))}
        </SortableRows>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 px-2 text-xs"
          disabled={slide.stages.length >= 6}
          onClick={() =>
            onChange({
              ...slide,
              stages: [...slide.stages, { id: makeId("stage"), title: "", summary: "", isKeyMilestone: false }],
            })
          }
        >
          <Plus className="h-3 w-3" />
          {t("decks.structure.addStage")}
        </Button>
      </div>
    </Section>
  );
}

function SwimlaneEditor({
  slide,
  t,
  onChange,
}: {
  slide: SwimlaneSopSlide;
  t: Translate;
  onChange: (slide: SwimlaneSopSlide) => void;
}) {
  const pruneEdges = (nodes: SwimlaneSopSlide["nodes"]) => {
    const ids = new Set(nodes.map((node) => node.id));
    return nodes.map((node) => ({ ...node, nextIds: node.nextIds.filter((id) => ids.has(id) && id !== node.id) }));
  };
  const reorderColumns = (from: number, to: number) => {
    const reordered = moveItem(slide.columns, from, to);
    const indexByOldPosition = new Map<number, number>();
    reordered.forEach((column, newIndex) => {
      indexByOldPosition.set(slide.columns.findIndex((entry) => entry.id === column.id), newIndex);
    });
    onChange({
      ...slide,
      columns: reordered,
      nodes: slide.nodes.map((node) => ({ ...node, colIndex: indexByOldPosition.get(node.colIndex) ?? node.colIndex })),
    });
  };
  const removeLane = (index: number) => {
    const removed = slide.lanes[index];
    const lanes = slide.lanes.filter((_, laneIndex) => laneIndex !== index);
    const fallbackLaneId = lanes[0]?.id ?? removed.id;
    onChange({
      ...slide,
      lanes,
      nodes: slide.nodes.map((node) => (node.laneId === removed.id ? { ...node, laneId: fallbackLaneId } : node)),
    });
  };
  const removeColumn = (index: number) => {
    const columns = slide.columns.filter((_, columnIndex) => columnIndex !== index);
    const fallbackIndex = Math.max(0, index - 1);
    onChange({
      ...slide,
      columns,
      nodes: slide.nodes.map((node) => {
        if (node.colIndex === index) return { ...node, colIndex: fallbackIndex };
        if (node.colIndex > index) return { ...node, colIndex: node.colIndex - 1 };
        return node;
      }),
    });
  };
  const updateNode = (index: number, patch: Partial<SwimlaneSopSlide["nodes"][number]>) => {
    onChange({
      ...slide,
      nodes: slide.nodes.map((node, nodeIndex) => (nodeIndex === index ? { ...node, ...patch } : node)),
    });
  };

  return (
    <>
      <Section title={t("decks.structure.lanes")}>
        <SortableRows ids={slide.lanes.map((lane) => lane.id)} onReorder={(from, to) => onChange({ ...slide, lanes: moveItem(slide.lanes, from, to) })}>
          {slide.lanes.map((lane, index) => (
            <SortableRow key={lane.id} id={lane.id} label={t("decks.structure.reorderItem")}>
              <div className="flex items-center gap-1">
                <Input
                  value={lane.title}
                  aria-label={`${t("decks.structure.laneTitle")} ${index + 1}`}
                  className="h-8 text-xs"
                  maxLength={120}
                  onChange={(event) =>
                    onChange({
                      ...slide,
                      lanes: slide.lanes.map((entry, laneIndex) => (laneIndex === index ? { ...entry, title: event.target.value } : entry)),
                    })
                  }
                />
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="h-8 w-8"
                  disabled={slide.lanes.length <= 2}
                  aria-label={t("decks.structure.removeItem")}
                  onClick={() => removeLane(index)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            </SortableRow>
          ))}
        </SortableRows>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="mt-2 h-7 px-2 text-xs"
          disabled={slide.lanes.length >= 4}
          onClick={() => onChange({ ...slide, lanes: [...slide.lanes, { id: makeId("lane"), title: "" }] })}
        >
          <Plus className="h-3 w-3" />
          {t("decks.structure.addLane")}
        </Button>
      </Section>

      <Section title={t("decks.structure.columns")}>
        <SortableRows ids={slide.columns.map((column) => column.id)} onReorder={reorderColumns}>
          {slide.columns.map((column, index) => (
            <SortableRow key={column.id} id={column.id} label={t("decks.structure.reorderItem")}>
              <div className="flex items-center gap-1">
                <Input
                  value={column.title}
                  aria-label={`${t("decks.structure.columnTitle")} ${index + 1}`}
                  className="h-8 text-xs"
                  maxLength={120}
                  onChange={(event) =>
                    onChange({
                      ...slide,
                      columns: slide.columns.map((entry, columnIndex) => (columnIndex === index ? { ...entry, title: event.target.value } : entry)),
                    })
                  }
                />
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="h-8 w-8"
                  disabled={slide.columns.length <= 3}
                  aria-label={t("decks.structure.removeItem")}
                  onClick={() => removeColumn(index)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            </SortableRow>
          ))}
        </SortableRows>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="mt-2 h-7 px-2 text-xs"
          disabled={slide.columns.length >= 5}
          onClick={() => onChange({ ...slide, columns: [...slide.columns, { id: makeId("column"), title: "" }] })}
        >
          <Plus className="h-3 w-3" />
          {t("decks.structure.addColumn")}
        </Button>
      </Section>

      <Section title={t("decks.structure.nodes")}>
        <div className="space-y-2">
          {slide.nodes.map((node, index) => (
            <div key={node.id} className="space-y-1.5 rounded-md border p-2">
              <div className="flex items-center gap-1">
                <Input
                  value={node.title}
                  aria-label={`${t("decks.structure.nodeTitle")} ${index + 1}`}
                  className="h-8 text-xs"
                  maxLength={120}
                  placeholder={t("decks.structure.nodeTitle")}
                  onChange={(event) => updateNode(index, { title: event.target.value })}
                />
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="h-8 w-8"
                  disabled={slide.nodes.length <= 1}
                  aria-label={t("decks.structure.removeItem")}
                  onClick={() => onChange({ ...slide, nodes: pruneEdges(slide.nodes.filter((_, nodeIndex) => nodeIndex !== index)) })}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
              <div className="grid grid-cols-2 gap-1">
                <Select value={node.laneId} onValueChange={(laneId) => updateNode(index, { laneId })}>
                  <SelectTrigger className="h-8 text-xs" aria-label={t("decks.structure.nodeLane")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {slide.lanes.map((lane, laneIndex) => (
                      <SelectItem key={lane.id} value={lane.id}>{lane.title || `${t("decks.structure.laneTitle")} ${laneIndex + 1}`}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select value={String(node.colIndex)} onValueChange={(value) => updateNode(index, { colIndex: Number(value) })}>
                  <SelectTrigger className="h-8 text-xs" aria-label={t("decks.structure.nodeColumn")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {slide.columns.map((column, columnIndex) => (
                      <SelectItem key={column.id} value={String(columnIndex)}>{column.title || `${t("decks.structure.columnTitle")} ${columnIndex + 1}`}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <Input
                value={node.detail ?? ""}
                aria-label={`${t("decks.structure.nodeDetail")} ${index + 1}`}
                className="h-8 text-xs"
                maxLength={500}
                placeholder={t("decks.structure.nodeDetail")}
                onChange={(event) => updateNode(index, { detail: event.target.value })}
              />
              <details className="rounded-md border px-2 py-1 text-xs">
                <summary className="cursor-pointer text-muted-foreground">{t("decks.structure.nodeConnections")}</summary>
                <div className="mt-1 space-y-1">
                  {slide.nodes.filter((target) => target.id !== node.id).map((target) => (
                    <label key={target.id} className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={node.nextIds.includes(target.id)}
                        onChange={(event) =>
                          updateNode(index, {
                            nextIds: event.target.checked
                              ? [...node.nextIds, target.id]
                              : node.nextIds.filter((id) => id !== target.id),
                          })
                        }
                      />
                      <span className="truncate">{target.title || target.id}</span>
                    </label>
                  ))}
                </div>
              </details>
            </div>
          ))}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 px-2 text-xs"
            disabled={slide.nodes.length >= 30}
            onClick={() =>
              onChange({
                ...slide,
                nodes: [
                  ...slide.nodes,
                  { id: makeId("node"), laneId: slide.lanes[0].id, colIndex: 0, title: "", detail: "", nextIds: [] },
                ],
              })
            }
          >
            <Plus className="h-3 w-3" />
            {t("decks.structure.addNode")}
          </Button>
        </div>
      </Section>
    </>
  );
}

function DecisionEditor({
  slide,
  t,
  onChange,
}: {
  slide: DecisionTreeSlide;
  t: Translate;
  onChange: (slide: DecisionTreeSlide) => void;
}) {
  const updateBranch = (index: number, patch: Partial<DecisionTreeSlide["branches"][number]>) => {
    onChange({
      ...slide,
      branches: slide.branches.map((branch, branchIndex) => (branchIndex === index ? { ...branch, ...patch } : branch)),
    });
  };
  return (
    <>
      <Section title={t("decks.structure.decision")}> 
        <div className="space-y-2">
          <Textarea
            value={slide.trigger}
            aria-label={t("decks.canvas.triggerLabel")}
            className="min-h-14 text-xs"
            maxLength={240}
            placeholder={t("decks.canvas.triggerLabel")}
            onChange={(event) => onChange({ ...slide, trigger: event.target.value })}
          />
          <Textarea
            value={slide.condition}
            aria-label={t("decks.structure.condition")}
            className="min-h-14 text-xs"
            maxLength={240}
            placeholder={t("decks.structure.condition")}
            onChange={(event) => onChange({ ...slide, condition: event.target.value })}
          />
        </div>
      </Section>
      <Section title={t("decks.structure.branches")}>
        <SortableRows ids={slide.branches.map((branch) => branch.id)} onReorder={(from, to) => onChange({ ...slide, branches: moveItem(slide.branches, from, to) })}>
          {slide.branches.map((branch, index) => (
            <SortableRow key={branch.id} id={branch.id} label={t("decks.structure.reorderItem")}>
              <div className="space-y-1.5 pb-1">
                <div className="flex items-center gap-1">
                  <Input
                    value={branch.conditionLabel}
                    aria-label={`${t("decks.structure.branchLabel")} ${index + 1}`}
                    className="h-8 w-24 text-xs"
                    placeholder={t("decks.structure.branchLabel")}
                    maxLength={80}
                    onChange={(event) => updateBranch(index, { conditionLabel: event.target.value })}
                  />
                  <Input
                    value={branch.actionTitle}
                    aria-label={`${t("decks.structure.branchAction")} ${index + 1}`}
                    className="h-8 text-xs"
                    maxLength={120}
                    placeholder={t("decks.structure.branchAction")}
                    onChange={(event) => updateBranch(index, { actionTitle: event.target.value })}
                  />
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="h-8 w-8"
                    disabled={slide.branches.length <= 2}
                    aria-label={t("decks.structure.removeItem")}
                    onClick={() => onChange({ ...slide, branches: slide.branches.filter((_, branchIndex) => branchIndex !== index) })}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
                <TextArrayEditor
                  title={`${t("decks.structure.branchSteps")} ${index + 1}`}
                  items={branch.steps}
                  min={1}
                  max={6}
                  addLabel={t("decks.structure.addStep")}
                  removeLabel={t("decks.structure.removeItem")}
                  reorderLabel={t("decks.structure.reorderItem")}
                  inputLabel={(stepIndex) => `${t("decks.structure.branchSteps")} ${index + 1}.${stepIndex + 1}`}
                  onChange={(steps) => updateBranch(index, { steps })}
                />
              </div>
            </SortableRow>
          ))}
        </SortableRows>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="mt-2 h-7 px-2 text-xs"
          disabled={slide.branches.length >= 4}
          onClick={() =>
            onChange({
              ...slide,
              branches: [...slide.branches, { id: makeId("branch"), conditionLabel: "", actionTitle: "", steps: [""] }],
            })
          }
        >
          <Plus className="h-3 w-3" />
          {t("decks.structure.addBranch")}
        </Button>
      </Section>
    </>
  );
}

function RetroEditor({
  slide,
  t,
  onChange,
}: {
  slide: RetroCompareSlide;
  t: Translate;
  onChange: (slide: RetroCompareSlide) => void;
}) {
  const common = {
    min: 2,
    max: 4,
    addLabel: t("decks.structure.addItem"),
    removeLabel: t("decks.structure.removeItem"),
    reorderLabel: t("decks.structure.reorderItem"),
  };
  return (
    <>
      <Section title={t("decks.canvas.beforeTitle")}>
        <TextArrayEditor
          {...common}
          title={t("decks.canvas.beforeTitle")}
          items={slide.beforeItems}
          inputLabel={(index) => `${t("decks.canvas.beforeTitle")} ${index + 1}`}
          onChange={(beforeItems) => onChange({ ...slide, beforeItems })}
        />
      </Section>
      <Section title={t("decks.canvas.rootCauseTitle")}>
        <TextArrayEditor
          {...common}
          title={t("decks.canvas.rootCauseTitle")}
          items={slide.rootCauses}
          inputLabel={(index) => `${t("decks.canvas.rootCauseTitle")} ${index + 1}`}
          onChange={(rootCauses) => onChange({ ...slide, rootCauses })}
        />
      </Section>
      <Section title={t("decks.canvas.afterTitle")}>
        <TextArrayEditor
          {...common}
          title={t("decks.canvas.afterTitle")}
          items={slide.afterSopItems}
          inputLabel={(index) => `${t("decks.canvas.afterTitle")} ${index + 1}`}
          onChange={(afterSopItems) => onChange({ ...slide, afterSopItems })}
        />
      </Section>
    </>
  );
}

export function DeckStructurePanel({
  slide,
  t,
  onChange,
}: {
  slide: DeckSlide;
  t: Translate;
  onChange: (slide: DeckSlide) => void;
}) {
  if (slide.layout === "star_overview") return <StarEditor slide={slide} t={t} onChange={onChange} />;
  if (slide.layout === "stage_flow") return <StageEditor slide={slide} t={t} onChange={onChange} />;
  if (slide.layout === "swimlane_sop") return <SwimlaneEditor slide={slide} t={t} onChange={onChange} />;
  if (slide.layout === "decision_tree") return <DecisionEditor slide={slide} t={t} onChange={onChange} />;
  return <RetroEditor slide={slide} t={t} onChange={onChange} />;
}
