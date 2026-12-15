import "server-only";

import path from "node:path";
import React from "react";
import {
  Document,
  Ellipse,
  Font,
  Line,
  Page,
  Polygon,
  Rect,
  StyleSheet,
  Svg,
  Text,
  View,
  renderToBuffer,
} from "@react-pdf/renderer";
import { buildSlideScene, type DeckSceneCopy, type LayoutScene, type SceneColorRole, type SceneConnector, type SceneShape } from "./layout";
import type { DeckTheme } from "./themes";
import type { DeckSlide } from "./schema";

const PDF_FONT_FAMILY = "VocatryaDeckHan";
let fontsRegistered = false;

function registerDeckPdfFonts(): void {
  if (fontsRegistered) return;
  const fontRoot = path.resolve(process.cwd(), "public", "fonts", "deck-pdf");
  Font.register({
    family: PDF_FONT_FAMILY,
    fonts: [
      {
        src: path.join(fontRoot, "NotoSansSC-Deck-400.ttf"),
        fontWeight: "normal",
      },
      {
        src: path.join(fontRoot, "NotoSansSC-Deck-700.ttf"),
        fontWeight: "bold",
      },
    ],
  });
  fontsRegistered = true;
}

function color(theme: DeckTheme, role: SceneColorRole): string {
  if (role === "transparent") return "transparent";
  return theme.colors[role] ?? theme.colors.text;
}

function shapeElement(shape: SceneShape, theme: DeckTheme): React.ReactNode {
  const stroke = color(theme, shape.lineRole);
  const fill = color(theme, shape.fillRole);
  const common = {
    fill,
    stroke,
    strokeWidth: shape.lineRole === "transparent" ? 0 : shape.lineWidth ?? 1,
  } as const;
  if (shape.kind === "ellipse") {
    return (
      <Ellipse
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
    const points = `${x + w / 2},${y} ${x + w},${y + h / 2} ${x + w / 2},${y + h} ${x},${y + h / 2}`;
    return <Polygon key={shape.id} {...common} points={points} />;
  }
  return (
    <Rect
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

function arrowHead(connector: SceneConnector, theme: DeckTheme): React.ReactNode {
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
  const points = `${end.x},${end.y} ${baseX + px * arrowWidth},${baseY + py * arrowWidth} ${baseX - px * arrowWidth},${baseY - py * arrowWidth}`;
  return <Polygon key={`${connector.id}-head`} points={points} fill={color(theme, connector.colorRole)} stroke="none" />;
}

function connectorElements(connector: SceneConnector, theme: DeckTheme): React.ReactNode[] {
  const elements: React.ReactNode[] = [];
  for (let index = 0; index < connector.points.length - 1; index += 1) {
    const start = connector.points[index];
    const end = connector.points[index + 1];
    elements.push(
      <Line
        key={`${connector.id}-${index}`}
        x1={start.x}
        y1={start.y}
        x2={end.x}
        y2={end.y}
        stroke={color(theme, connector.colorRole)}
        strokeWidth={connector.width}
        strokeDasharray={connector.dashed ? "5 4" : undefined}
      />,
    );
  }
  const head = arrowHead(connector, theme);
  if (head) elements.push(head);
  return elements;
}

const styles = StyleSheet.create({
  page: {
    position: "relative",
  },
  textBox: {
    position: "absolute",
    display: "flex",
    flexDirection: "column",
  },
  text: {
    width: "100%",
  },
});

function textElement(text: LayoutScene["texts"][number], theme: DeckTheme): React.ReactNode {
  const justifyContent = text.valign === "middle" ? "center" : text.valign === "bottom" ? "flex-end" : "flex-start";
  return (
    <View
      key={text.id}
      style={[
        styles.textBox,
        {
          left: text.box.x,
          top: text.box.y,
          width: text.box.w,
          height: text.box.h,
          justifyContent,
        },
      ]}
    >
      <Text
        style={[
          styles.text,
          {
            fontFamily: PDF_FONT_FAMILY,
            fontSize: text.fontSize,
            lineHeight: text.lineHeight,
            fontWeight: text.fontWeight === "bold" ? "bold" : "normal",
            color: color(theme, text.colorRole),
            textAlign: text.align,
          },
        ]}
      >
        {text.text}
      </Text>
    </View>
  );
}

export async function exportDeckToPdf(input: {
  title: string;
  slides: DeckSlide[];
  theme: DeckTheme;
  copy: DeckSceneCopy;
}): Promise<Buffer> {
  registerDeckPdfFonts();
  const scenes = input.slides.map((slide, index) =>
    buildSlideScene(slide, input.theme, input.copy, index + 1, input.slides.length),
  );
  const document = (
    <Document title={input.title} author="Vocatrya" creator="Vocatrya" producer="Vocatrya">
      {scenes.map((scene, index) => (
        <Page key={index} size={[scene.width, scene.height]} style={[styles.page, { backgroundColor: input.theme.colors.pageBackground }]}>
          <Svg width={scene.width} height={scene.height} viewBox={`0 0 ${scene.width} ${scene.height}`}>
            {scene.shapes.map((shape) => shapeElement(shape, input.theme))}
            {scene.connectors.flatMap((connector) => connectorElements(connector, input.theme))}
          </Svg>
          {scene.texts.map((text) => textElement(text, input.theme))}
        </Page>
      ))}
    </Document>
  );
  return renderToBuffer(document);
}
