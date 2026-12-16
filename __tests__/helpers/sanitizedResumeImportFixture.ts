import JSZip from "jszip";
import type { ParsedResumeImport, ResumeImportItem } from "@/lib/career/resumeImportContract";

const emptyFields: ResumeImportItem["structuredFields"] = {
  organization: null,
  role: null,
  institution: null,
  degree: null,
  fieldOfStudy: null,
  location: null,
  startDate: null,
  endDate: null,
  url: null,
  venue: null,
  authors: null,
  issuer: null,
  skillName: null,
  proficiency: null,
};

function syntheticItem(
  type: ResumeImportItem["type"],
  title: string,
  sourceText: string,
  fields: Partial<ResumeImportItem["structuredFields"]> = {},
): ResumeImportItem {
  const expressions = sourceText.split("\n");
  return {
    type,
    title,
    sourceText,
    structuredFields: { ...emptyFields, ...fields },
    expressions,
    evidenceCandidates: expressions.slice(1).map((content, index) => ({
      content,
      kind: "ACTION",
      expressionIndex: index + 1,
    })),
    uncertainty: null,
  };
}

/**
 * Deterministic, fully fictional AC01a fixture. The reserved example.com
 * address and invalid all-zero-style phone prefix are intentional: this file
 * must never carry a real person, employer, school, credential, or resume.
 */
export const sanitizedResumeLines = [
  "林夏",
  "synthetic@example.com",
  "10000000000",
  "后端工程师",
  "教育经历",
  "示例大学 | 软件工程 | 2018-2022",
  "主修分布式系统与数据库",
  "项目经历",
  "订单系统 | 后端负责人 | 2021-2022",
  "设计订单 API 并提升服务稳定性",
  "技能",
  "TypeScript | Node.js | PostgreSQL",
] as const;

export const sanitizedResumeRawText = sanitizedResumeLines.join("\n");

/** ASCII counterpart used to exercise the real PDF parser without embedded font complexity. */
export const sanitizedEnglishResumeLines = [
  "Alex Example",
  "alex@example.com",
  "1000000000",
  "Backend Engineer",
  "Education",
  "Example University | Computer Science | 2018-2022",
  "Studied distributed systems and databases",
  "Projects",
  "Order System | Backend Lead | 2021-2022",
  "Designed order APIs and improved service reliability",
  "Skills",
  "TypeScript | Node.js | PostgreSQL",
] as const;

export const sanitizedEnglishResumeRawText = sanitizedEnglishResumeLines.join("\n");

/**
 * Synthetic model-shaped response, not a provider capture. It is kept separate
 * from any future real redacted recording so AC01a provenance stays explicit.
 */
export const sanitizedSyntheticImport: ParsedResumeImport = {
  profile: {
    fullName: "林夏",
    headline: "后端工程师",
    email: "synthetic@example.com",
    phone: "10000000000",
    address: null,
    linksData: null,
  },
  profileSourceText: "林夏\nsynthetic@example.com\n10000000000\n后端工程师",
  sections: [
    {
      title: "教育经历",
      items: [syntheticItem(
        "EDUCATION",
        "示例大学",
        "示例大学 | 软件工程 | 2018-2022\n主修分布式系统与数据库",
        { institution: "示例大学", fieldOfStudy: "软件工程", startDate: "2018", endDate: "2022" },
      )],
    },
    {
      title: "项目经历",
      items: [syntheticItem(
        "PROJECT",
        "订单系统",
        "订单系统 | 后端负责人 | 2021-2022\n设计订单 API 并提升服务稳定性",
        { role: "后端负责人", startDate: "2021", endDate: "2022" },
      )],
    },
    {
      title: "技能",
      items: [syntheticItem(
        "SKILL",
        "TypeScript",
        "TypeScript | Node.js | PostgreSQL",
        { skillName: "TypeScript" },
      )],
    },
  ],
};

/** English counterpart of the synthetic model-shaped response above. */
export const sanitizedEnglishSyntheticImport: ParsedResumeImport = {
  profile: {
    fullName: "Alex Example",
    headline: "Backend Engineer",
    email: "alex@example.com",
    phone: "1000000000",
    address: null,
    linksData: null,
  },
  profileSourceText: "Alex Example\nalex@example.com\n1000000000\nBackend Engineer",
  sections: [
    {
      title: "Education",
      items: [syntheticItem(
        "EDUCATION",
        "Example University",
        "Example University | Computer Science | 2018-2022\nStudied distributed systems and databases",
        { institution: "Example University", fieldOfStudy: "Computer Science", startDate: "2018", endDate: "2022" },
      )],
    },
    {
      title: "Projects",
      items: [syntheticItem(
        "PROJECT",
        "Order System",
        "Order System | Backend Lead | 2021-2022\nDesigned order APIs and improved service reliability",
        { role: "Backend Lead", startDate: "2021", endDate: "2022" },
      )],
    },
    {
      title: "Skills",
      items: [syntheticItem(
        "SKILL",
        "TypeScript",
        "TypeScript | Node.js | PostgreSQL",
        { skillName: "TypeScript" },
      )],
    },
  ],
};

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function paragraph(line: string): string {
  return `<w:p><w:r><w:t>${xmlEscape(line)}</w:t></w:r></w:p>`;
}

/** Build a minimal valid DOCX in memory; no external or personal document is needed. */
export async function buildSanitizedResumeDocx(lines: readonly string[] = sanitizedResumeLines): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      "</Types>",
  );
  zip.file(
    "_rels/.rels",
    '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      "</Relationships>",
  );
  zip.file(
    "word/document.xml",
    '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      lines.map(paragraph).join("") +
      "</w:body></w:document>",
  );
  return zip.generateAsync({ type: "nodebuffer" });
}

/** Minimal one-page Helvetica PDF with correct xref offsets for real parser regression. */
export function buildSanitizedResumePdf(lines: readonly string[] = sanitizedEnglishResumeLines): Buffer {
  if (lines.some((line) => /[^\x20-\x7e]/.test(line))) {
    throw new Error("sanitized PDF fixture only supports printable ASCII lines");
  }
  const escapePdfText = (value: string) => value.replace(/[()\\]/g, "\\$&");
  const content = `BT /F1 12 Tf 72 760 Td ${lines
    .map((line, index) => `${index > 0 ? "0 -16 Td " : ""}(${escapePdfText(line)}) Tj`)
    .join(" ")} ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}
