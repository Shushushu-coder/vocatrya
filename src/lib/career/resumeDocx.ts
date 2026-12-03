import { AlignmentType, Document, Packer, Paragraph, TabStopType, TextRun } from "docx";
import { parseResumeHeaderSnapshot } from "./resumeHeaderSnapshot";
import { parseResumeLayoutConfig, resumeLayoutTypography } from "./resumeLayoutConfig";
import { resolveResumeItemMeta } from "./resumeItemMeta";

type Source = {
  headerSnapshot: string | null;
  layoutConfig?: string | null;
  sections: {
    title: string;
    hiddenAt?: Date | string | null;
    items: {
      materialTitleSnapshot?: string | null;
      itemMetaSnapshot?: string | null;
      hiddenAt?: Date | string | null;
      expressions: { kind: string; content: string; hiddenAt?: Date | string | null }[];
    }[];
  }[];
};

const mmToTwips = (mm: number) => Math.round(mm * 56.7);

/** Only immutable, owned graphs from ResumeArtifactService may reach the generator. */
export async function buildResumeDocx(source: Source): Promise<Uint8Array> {
  const header = parseResumeHeaderSnapshot(source.headerSnapshot);
  const layout = parseResumeLayoutConfig(source.layoutConfig);
  const typography = resumeLayoutTypography(layout);
  const compact = layout.template === "compact-cn";
  const body = { font: "Microsoft YaHei", size: typography.docxFontHalfPoints };
  const run = (text: string, extra?: { bold?: boolean; size?: number; break?: number; color?: string }) =>
    new TextRun({ text, ...body, ...extra });
  const paragraphSpacing = layout.density === "compact" ? 40 : layout.density === "comfortable" ? 110 : 80;
  const contentWidthTwips = mmToTwips(210 - layout.marginMm * 2);
  const metaRightTab = Math.max(1000, contentWidthTwips - 40);
  const children: Paragraph[] = [];

  if (header.fullName) {
    children.push(new Paragraph({
      children: [run(header.fullName, { bold: true, size: compact ? 30 : 36 })],
      alignment: compact ? AlignmentType.CENTER : undefined,
      spacing: { after: compact ? 40 : 80 },
    }));
  }
  if (header.targetRole) {
    children.push(new Paragraph({
      children: [run(`求职意向：${header.targetRole}`, { bold: compact })],
      alignment: compact ? AlignmentType.CENTER : undefined,
      spacing: { after: 30 },
    }));
  }
  if (header.headline) {
    children.push(new Paragraph({
      children: [run(header.headline)],
      alignment: compact ? AlignmentType.CENTER : undefined,
      spacing: { after: 30 },
    }));
  }
  const contact = [
    header.email,
    header.phone,
    header.wechatId ? `微信：${header.wechatId}` : null,
    header.currentCity,
    header.address,
    header.graduationCohort,
  ].filter(Boolean).join(" · ");
  const links = header.links.map((link) => link.url).filter(Boolean).join(" · ");
  if (contact) children.push(new Paragraph({ children: [run(contact)], alignment: compact ? AlignmentType.CENTER : undefined }));
  if (links) children.push(new Paragraph({ children: [run(links)], alignment: compact ? AlignmentType.CENTER : undefined, spacing: { before: 40 } }));

  for (const section of source.sections) {
    if (section.hiddenAt) continue;
    children.push(new Paragraph({
      children: [run(compact ? section.title : section.title.toLocaleUpperCase(), { bold: true })],
      keepNext: true,
      spacing: { before: compact ? 120 : 200, after: compact ? 50 : 80 },
      border: compact ? { bottom: { color: "000000", space: 2, style: "single", size: 6 } } : undefined,
    }));
    for (const item of section.items) {
      if (item.hiddenAt) continue;
      const meta = resolveResumeItemMeta(item);
      const title = [meta.primaryTitle, meta.secondaryTitle].filter(Boolean).join(" · ");
      const right = [meta.dateRangeText, meta.locationText].filter(Boolean).join(" · ");
      if (title) {
        children.push(new Paragraph({
          children: right
            ? [run(title, { bold: true }), run(`\t${right}`)]
            : [run(title, { bold: true })],
          tabStops: right ? [{ type: TabStopType.RIGHT, position: metaRightTab }] : undefined,
          keepNext: true,
        }));
      }
      if (meta.summaryLine) {
        children.push(new Paragraph({
          children: [run(meta.summaryLine, { color: "555555" })],
          alignment: AlignmentType.JUSTIFIED,
          keepNext: true,
          spacing: { after: 20 },
        }));
      }
      for (const expression of item.expressions) {
        if (expression.hiddenAt || !expression.content.trim()) continue;
        const lines = expression.content.split(/\r?\n/);
        const runs = lines.flatMap((text, i) => [run(text, i > 0 ? { break: 1 } : undefined)]);
        children.push(new Paragraph({
          children: runs,
          ...(expression.kind === "BODY" ? {} : { bullet: { level: 0 } }),
          alignment: AlignmentType.JUSTIFIED,
          spacing: { after: paragraphSpacing },
        }));
      }
    }
  }
  return new Uint8Array(await Packer.toBuffer(new Document({
    styles: { default: { document: { run: body, paragraph: { spacing: { line: typography.docxLineTwentieths } } } } },
    sections: [{
      properties: {
        page: {
          size: { width: 11906, height: 16838 },
          margin: {
            top: mmToTwips(layout.marginMm),
            bottom: mmToTwips(layout.marginMm),
            left: mmToTwips(layout.marginMm),
            right: mmToTwips(layout.marginMm),
          },
        },
      },
      children,
    }],
  })));
}
