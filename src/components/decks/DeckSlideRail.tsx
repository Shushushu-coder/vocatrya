"use client";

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
import { GripVertical } from "lucide-react";
import { moveItem, type DeckSlide } from "@/lib/decks/schema";
import { cn } from "@/lib/utils";

function SortableSlideButton({
  slide,
  index,
  active,
  layoutLabel,
  reorderLabel,
  onSelect,
}: {
  slide: DeckSlide;
  index: number;
  active: boolean;
  layoutLabel: string;
  reorderLabel: string;
  onSelect: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: slide.id });
  return (
    <div
      ref={setNodeRef}
      className={cn(
        "flex items-center gap-1 rounded-md border bg-card p-1 transition-colors",
        active ? "border-primary bg-primary/5" : "hover:border-primary/40",
        isDragging && "z-10 opacity-80 shadow-md",
      )}
      style={{ transform: CSS.Transform.toString(transform), transition: transition ?? undefined }}
    >
      <button
        type="button"
        className="cursor-grab rounded-sm p-1 text-muted-foreground hover:bg-accent active:cursor-grabbing"
        aria-label={`${reorderLabel} ${index + 1}`}
        {...attributes}
        {...listeners}
      >
        <GripVertical className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        className="min-w-0 flex-1 rounded-sm px-1.5 py-1 text-left"
        onClick={onSelect}
      >
        <div className="flex items-center gap-1.5">
          <span className="w-5 shrink-0 text-[11px] font-medium text-muted-foreground">{index + 1}</span>
          <span className="truncate text-xs font-medium">{slide.title || layoutLabel}</span>
        </div>
        <div className="mt-0.5 truncate pl-6 text-[10px] text-muted-foreground">{layoutLabel}</div>
      </button>
    </div>
  );
}

export function DeckSlideRail({
  slides,
  activeSlideId,
  layoutLabel,
  reorderLabel,
  onSelect,
  onReorder,
}: {
  slides: DeckSlide[];
  activeSlideId: string;
  layoutLabel: (layout: DeckSlide["layout"]) => string;
  reorderLabel: string;
  onSelect: (slideId: string) => void;
  onReorder: (slides: DeckSlide[]) => void;
}) {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 8 } }));

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const from = slides.findIndex((slide) => slide.id === active.id);
    const to = slides.findIndex((slide) => slide.id === over.id);
    if (from < 0 || to < 0) return;
    onReorder(moveItem(slides, from, to));
  };

  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
      <SortableContext items={slides.map((slide) => slide.id)} strategy={verticalListSortingStrategy}>
        <div className="flex flex-col gap-1.5" data-testid="deck-slide-rail">
          {slides.map((slide, index) => (
            <SortableSlideButton
              key={slide.id}
              slide={slide}
              index={index}
              active={slide.id === activeSlideId}
              layoutLabel={layoutLabel(slide.layout)}
              reorderLabel={reorderLabel}
              onSelect={() => onSelect(slide.id)}
            />
          ))}
        </div>
      </SortableContext>
    </DndContext>
  );
}
