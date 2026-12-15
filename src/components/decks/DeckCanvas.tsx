"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  buildSlideScene,
  type DeckSceneCopy,
  type SceneColorRole,
  type SceneConnector,
  type SceneShape,
  type SceneText,
} from "@/lib/decks/layout";
import { deckSlideTextMaxLength, type DeckSlide, type SwimlaneSopSlide } from "@/lib/decks/schema";
import type { DeckTheme } from "@/lib/decks/themes";
import { cn } from "@/lib/utils";

function color(theme: DeckTheme, role: SceneColorRole): string {
  if (role === "transparent") return "transparent";
  return theme.colors[role] ?? theme.colors.text;
}

function shapeNode(shape: SceneShape, theme: DeckTheme) {
  const stroke = color(theme, shape.lineRole);
  const fill = color(theme, shape.fillRole);
  const common = {
    fill,
    stroke,
    strokeWidth: shape.lineRole === "transparent" ? 0 : shape.lineWidth ?? 1,
  };
  if (shape.kind === "ellipse") {
    return (
      <ellipse
        key={shape.id}
        {...common}
        cx={shape.box.x + shape.box.w / 2}
        cy={shape.box.y + shape.box.h / 2}
        rx={shape.box.w / 2}
        ry={shape.box.h / 2}
      />
    );
  }
  if (shape.kind === "diamond") {
    const { x, y, w, h } = shape.box;
    return (
      <polygon
        key={shape.id}
        {...common}
        points={`${x + w / 2},${y} ${x + w},${y + h / 2} ${x + w / 2},${y + h} ${x},${y + h / 2}`}
      />
    );
  }
  return (
    <rect
      key={shape.id}
      {...common}
      x={shape.box.x}
      y={shape.box.y}
      width={shape.box.w}
      height={shape.box.h}
      rx={shape.kind === "roundRect" ? 10 : 0}
      ry={shape.kind === "roundRect" ? 10 : 0}
    />
  );
}

function arrowHeadPoints(connector: SceneConnector): string | null {
  if (!connector.arrowEnd || connector.points.length < 2) return null;
  const start = connector.points[connector.points.length - 2];
  const end = connector.points[connector.points.length - 1];
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = Math.hypot(dx, dy);
  if (!length) return null;
  const ux = dx / length;
  const uy = dy / length;
  const arrowLength = 9 + connector.width * 1.5;
  const arrowWidth = 5 + connector.width * 1.2;
  const baseX = end.x - ux * arrowLength;
  const baseY = end.y - uy * arrowLength;
  const px = -uy;
  const py = ux;
  return `${end.x},${end.y} ${baseX + px * arrowWidth},${baseY + py * arrowWidth} ${baseX - px * arrowWidth},${baseY - py * arrowWidth}`;
}

function connectorNodes(connector: SceneConnector, theme: DeckTheme) {
  const nodes: React.ReactNode[] = [];
  for (let index = 0; index < connector.points.length - 1; index += 1) {
    const start = connector.points[index];
    const end = connector.points[index + 1];
    nodes.push(
      <line
        key={`${connector.id}-${index}`}
        x1={start.x}
        y1={start.y}
        x2={end.x}
        y2={end.y}
        stroke={color(theme, connector.colorRole)}
        strokeWidth={connector.width}
        strokeDasharray={connector.dashed ? "5 4" : undefined}
        strokeLinecap="round"
      />,
    );
  }
  const arrow = arrowHeadPoints(connector);
  if (arrow) {
    nodes.push(
      <polygon
        key={`${connector.id}-head`}
        points={arrow}
        fill={color(theme, connector.colorRole)}
        stroke="none"
      />,
    );
  }
  return nodes;
}

function EditableCanvasText({
  spec,
  theme,
  fontFamily,
  editable,
  placeholder,
  onCommit,
}: {
  spec: SceneText;
  theme: DeckTheme;
  fontFamily: string;
  editable: boolean;
  placeholder: string;
  onCommit: (path: string, value: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(spec.text);
  const canEdit = editable && spec.editable && Boolean(spec.path);

  useEffect(() => {
    if (!editing) setDraft(spec.text);
  }, [editing, spec.text]);

  const sharedStyle: React.CSSProperties = {
    left: spec.box.x,
    top: spec.box.y,
    width: spec.box.w,
    height: spec.box.h,
    color: color(theme, spec.colorRole),
    fontFamily,
    fontSize: spec.fontSize,
    fontWeight: spec.fontWeight === "bold" ? 700 : spec.fontWeight === "medium" ? 500 : 400,
    lineHeight: spec.lineHeight,
    textAlign: spec.align,
  };

  if (editing && canEdit) {
    return (
      <textarea
        autoFocus
        value={draft}
        aria-label={spec.id}
        maxLength={spec.path ? deckSlideTextMaxLength(spec.path) : 240}
        className="absolute z-20 resize-none overflow-hidden rounded-sm border border-primary/70 bg-white/90 px-1 outline-none shadow-sm"
        style={sharedStyle}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => {
          if (spec.path && draft !== spec.text) onCommit(spec.path, draft);
          setEditing(false);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            setDraft(spec.text);
            setEditing(false);
          }
          if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
            event.preventDefault();
            event.currentTarget.blur();
          }
        }}
      />
    );
  }

  const vertical = spec.valign === "middle" ? "center" : spec.valign === "bottom" ? "flex-end" : "flex-start";
  return (
    <div
      role={canEdit ? "textbox" : undefined}
      tabIndex={canEdit ? 0 : undefined}
      aria-label={canEdit ? spec.id : undefined}
      className={cn(
        "absolute z-10 flex overflow-hidden whitespace-pre-wrap break-words px-0.5",
        canEdit && "cursor-text rounded-sm outline-1 outline-transparent transition-colors hover:outline-primary/35 focus-visible:outline-primary",
      )}
      style={{ ...sharedStyle, alignItems: vertical }}
      onClick={() => {
        if (canEdit) {
          setDraft(spec.text);
          setEditing(true);
        }
      }}
      onKeyDown={(event) => {
        if (canEdit && event.key === "Enter") {
          event.preventDefault();
          setDraft(spec.text);
          setEditing(true);
        }
      }}
    >
      <div className="w-full">
        {spec.text || (canEdit ? <span className="opacity-35">{placeholder}</span> : "")}
      </div>
    </div>
  );
}

function swimlaneGrid(theme: DeckTheme, laneCount: number, columnCount: number) {
  const c = theme.canvas;
  const gridX = c.marginX;
  const gridY = c.contentY + 2;
  const gridW = c.width - c.marginX * 2;
  const gridH = c.contentHeight - 8;
  const leftLabelW = 112;
  const headerH = 44;
  return {
    gridX,
    gridY,
    gridW,
    gridH,
    leftLabelW,
    headerH,
    laneH: (gridH - headerH) / laneCount,
    colW: (gridW - leftLabelW) / columnCount,
  };
}

type DragTarget = { nodeIndex: number; laneIndex: number; colIndex: number };

export function DeckCanvas({
  slide,
  theme,
  copy,
  page = 1,
  total = 1,
  editable = true,
  emptyPlaceholder,
  dragNodeLabel,
  onEditText,
  onMoveSwimlaneNode,
}: {
  slide: DeckSlide;
  theme: DeckTheme;
  copy: DeckSceneCopy;
  page?: number;
  total?: number;
  editable?: boolean;
  emptyPlaceholder: string;
  dragNodeLabel?: string;
  onEditText?: (path: string, value: string) => void;
  onMoveSwimlaneNode?: (nodeIndex: number, laneId: string, colIndex: number) => void;
}) {
  const outerRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragTarget | null>(null);
  const [scale, setScale] = useState(0.75);
  const [dragTarget, setDragTarget] = useState<DragTarget | null>(null);
  const scene = useMemo(() => buildSlideScene(slide, theme, copy, page, total), [slide, theme, copy, page, total]);

  useEffect(() => {
    const element = outerRef.current;
    if (!element) return;
    const update = () => setScale(element.clientWidth / scene.width || 1);
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [scene.width]);

  const computeDragTarget = (event: React.PointerEvent, nodeIndex: number): DragTarget | null => {
    if (slide.layout !== "swimlane_sop") return null;
    const rect = outerRef.current?.getBoundingClientRect();
    if (!rect) return null;
    const x = (event.clientX - rect.left) / scale;
    const y = (event.clientY - rect.top) / scale;
    const grid = swimlaneGrid(theme, slide.lanes.length, slide.columns.length);
    const colIndex = Math.max(
      0,
      Math.min(slide.columns.length - 1, Math.floor((x - grid.gridX - grid.leftLabelW) / grid.colW)),
    );
    const laneIndex = Math.max(
      0,
      Math.min(slide.lanes.length - 1, Math.floor((y - grid.gridY - grid.headerH) / grid.laneH)),
    );
    return { nodeIndex, laneIndex, colIndex };
  };

  const nodeOverlays: React.ReactNode[] = [];
  let targetPreview: React.ReactNode = null;
  if (slide.layout === "swimlane_sop" && editable && onMoveSwimlaneNode) {
    const typedSlide = slide as SwimlaneSopSlide;
    const grid = swimlaneGrid(theme, typedSlide.lanes.length, typedSlide.columns.length);
    if (dragTarget) {
      targetPreview = (
        <div
          className="pointer-events-none absolute z-20 rounded-md border-2 border-dashed border-primary/70 bg-primary/10"
          style={{
            left: grid.gridX + grid.leftLabelW + dragTarget.colIndex * grid.colW + 3,
            top: grid.gridY + grid.headerH + dragTarget.laneIndex * grid.laneH + 3,
            width: grid.colW - 6,
            height: grid.laneH - 6,
          }}
        />
      );
    }
    for (const shape of scene.shapes) {
      const match = /^swimlane-node-(\d+)$/.exec(shape.id);
      if (!match) continue;
      const nodeIndex = Number(match[1]);
      nodeOverlays.push(
        <div
          key={`drag-${shape.id}`}
          className="absolute z-30 cursor-grab rounded-l-md border-l-2 border-primary/25 bg-primary/5 transition-colors hover:border-primary/80 hover:bg-primary/10 active:cursor-grabbing"
          style={{
            left: shape.box.x,
            top: shape.box.y,
            width: 12,
            height: shape.box.h,
          }}
          title={dragNodeLabel}
          aria-label={dragNodeLabel}
          onPointerDown={(event) => {
            if (event.button !== undefined && event.button !== 0) return;
            event.preventDefault();
            event.stopPropagation();
            event.currentTarget.setPointerCapture?.(event.pointerId);
            const target = computeDragTarget(event, nodeIndex);
            dragRef.current = target;
            setDragTarget(target);
          }}
          onPointerMove={(event) => {
            if (!dragRef.current || dragRef.current.nodeIndex !== nodeIndex) return;
            const target = computeDragTarget(event, nodeIndex);
            dragRef.current = target;
            setDragTarget(target);
          }}
          onPointerUp={(event) => {
            if (!dragRef.current || dragRef.current.nodeIndex !== nodeIndex) return;
            const target = computeDragTarget(event, nodeIndex) ?? dragRef.current;
            dragRef.current = null;
            setDragTarget(null);
            const lane = typedSlide.lanes[target.laneIndex];
            if (lane) onMoveSwimlaneNode(nodeIndex, lane.id, target.colIndex);
          }}
          onPointerCancel={() => {
            dragRef.current = null;
            setDragTarget(null);
          }}
        />,
      );
    }
  }

  return (
    <div
      ref={outerRef}
      data-testid="deck-canvas"
      className="relative aspect-[16/9] w-full select-none overflow-hidden rounded-lg border shadow-sm"
      style={{ backgroundColor: theme.colors.pageBackground }}
    >
      <div
        className="absolute left-0 top-0"
        style={{
          width: scene.width,
          height: scene.height,
          transform: `scale(${scale})`,
          transformOrigin: "top left",
        }}
      >
        <svg
          className="absolute inset-0"
          width={scene.width}
          height={scene.height}
          viewBox={`0 0 ${scene.width} ${scene.height}`}
        >
          {scene.shapes.map((shape) => shapeNode(shape, theme))}
          {scene.connectors.flatMap((connector) => connectorNodes(connector, theme))}
        </svg>
        {scene.texts.map((text) => (
          <EditableCanvasText
            key={text.id}
            spec={text}
            theme={theme}
            fontFamily={theme.fonts.presentation}
            editable={editable}
            placeholder={emptyPlaceholder}
            onCommit={(path, value) => onEditText?.(path, value)}
          />
        ))}
        {targetPreview}
        {nodeOverlays}
      </div>
    </div>
  );
}
