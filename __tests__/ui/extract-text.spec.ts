import { describe, it, expect, vi, beforeEach } from "vitest";
import JSZip from "jszip";
import {
  sniffFileType,
  extractText,
  htmlToStructuredResumeText,
  PDF_MAGIC,
  ZIP_MAGIC,
} from "@/lib/ai/import/extract-text";
import { APP_CONSTANTS } from "@/lib/constants";

// Hoist mock fns so they're available in the vi.mock factory
const {
  mockGetDocumentProxy,
  mockPdfExtractText,
  mockMammothExtractRawText,
  mockMammothConvertToHtml,
} = vi.hoisted(() => ({
  mockGetDocumentProxy: vi.fn(),
  mockPdfExtractText: vi.fn(),
  mockMammothExtractRawText: vi.fn(),
  mockMammothConvertToHtml: vi.fn(),
}));

vi.mock("unpdf", () => ({
  getDocumentProxy: mockGetDocumentProxy,
  extractText: mockPdfExtractText,
}));

vi.mock("mammoth", () => ({
  convertToHtml: mockMammothConvertToHtml,
  extractRawText: mockMammothExtractRawText,
}));

// Minimal valid ZIP buffer (no CD entries) — passes preflightZip bomb checks
function makeDocxBuf(): Buffer {
  // [4 bytes ZIP magic] [22 bytes EOCD]
  const buf = Buffer.alloc(26);
  ZIP_MAGIC.copy(buf, 0);
  const eocd = 4; // buf.length - 22 = 4
  buf.writeUInt32LE(0x06054b50, eocd); // EOCD signature
  buf.writeUInt16LE(0, eocd + 4);  // disk number
  buf.writeUInt16LE(0, eocd + 6);  // disk with CD start
  buf.writeUInt16LE(0, eocd + 8);  // entries on disk
  buf.writeUInt16LE(0, eocd + 10); // total entries
  buf.writeUInt32LE(0, eocd + 12); // CD size
  buf.writeUInt32LE(0, eocd + 16); // CD offset (0 → no CD sig at 0, loop exits)
  buf.writeUInt16LE(0, eocd + 20); // comment length
  return buf;
}

// ZIP buffer with N real central-directory entries (each claiming uncompressedSize bytes)
function makeDocxBufWithEntries(n: number, uncompressedSizeEach = 0): Buffer {
  const CD_ENTRY = 46; // min CD entry size (no filename/extra/comment)
  const cdSize = n * CD_ENTRY;
  const buf = Buffer.alloc(4 + cdSize + 22); // magic + CD + EOCD
  ZIP_MAGIC.copy(buf, 0);

  const cdOffset = 4;
  for (let i = 0; i < n; i++) {
    const off = cdOffset + i * CD_ENTRY;
    buf.writeUInt32LE(0x02014b50, off);            // CD signature
    buf.writeUInt32LE(uncompressedSizeEach, off + 24); // uncompressed size
  }

  const eocdOffset = 4 + cdSize;
  buf.writeUInt32LE(0x06054b50, eocdOffset);
  buf.writeUInt16LE(n, eocdOffset + 8);  // entries on disk
  buf.writeUInt16LE(n, eocdOffset + 10); // total entries
  buf.writeUInt32LE(cdSize, eocdOffset + 12);
  buf.writeUInt32LE(cdOffset, eocdOffset + 16); // CD starts at offset 4
  return buf;
}

function makeDocxBufWithDocumentXml(documentXml: string): Buffer {
  const xml = Buffer.from(documentXml, "utf8");
  const name = Buffer.from("word/document.xml", "utf8");
  const lfh = Buffer.alloc(30 + name.length);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(0, 8); // stored
  lfh.writeUInt32LE(xml.length, 18);
  lfh.writeUInt32LE(xml.length, 22);
  lfh.writeUInt16LE(name.length, 26);
  name.copy(lfh, 30);

  const cdOffset = lfh.length + xml.length;
  const cd = Buffer.alloc(46 + name.length);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(0, 10); // stored
  cd.writeUInt32LE(xml.length, 20);
  cd.writeUInt32LE(xml.length, 24);
  cd.writeUInt16LE(name.length, 28);
  cd.writeUInt32LE(0, 42); // local header offset
  name.copy(cd, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  return Buffer.concat([lfh, xml, cd, eocd]);
}

function makePdfBuf(): Buffer {
  const buf = Buffer.alloc(8);
  PDF_MAGIC.copy(buf);
  return buf;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockMammothConvertToHtml.mockResolvedValue({ value: "", messages: [] });
});

// --- sniffFileType ---

describe("sniffFileType", () => {
  it("identifies PDF by magic bytes", () => {
    const buf = Buffer.alloc(8);
    PDF_MAGIC.copy(buf);
    expect(sniffFileType(buf)).toBe("pdf");
  });

  it("identifies DOCX by ZIP magic bytes", () => {
    const buf = Buffer.alloc(8);
    ZIP_MAGIC.copy(buf);
    expect(sniffFileType(buf)).toBe("docx");
  });

  it("returns null for unknown format", () => {
    expect(sniffFileType(Buffer.from([0x00, 0x01, 0x02, 0x03]))).toBeNull();
  });

  it("returns null for empty buffer", () => {
    expect(sniffFileType(Buffer.alloc(0))).toBeNull();
  });

  it("returns null for buffer shorter than 4 bytes", () => {
    expect(sniffFileType(Buffer.from([0x25, 0x50]))).toBeNull();
  });

  it("does not confuse a near-match with PDF (4th byte differs)", () => {
    expect(sniffFileType(Buffer.from([0x25, 0x50, 0x44, 0x00]))).toBeNull();
  });
});

// --- extractText — unsupported format ---

describe("extractText — unsupported format", () => {
  it("returns UNSUPPORTED_FORMAT for an unknown file type", async () => {
    const result = await extractText(Buffer.from([0xde, 0xad, 0xbe, 0xef]));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("UNSUPPORTED_FORMAT");
      expect(result.error.message).toMatch(/pdf|word/i);
    }
  });
});

// --- extractText — PDF ---

describe("extractText — PDF", () => {
  it("returns extracted text for a valid single-page PDF", async () => {
    mockGetDocumentProxy.mockResolvedValue({ numPages: 1 });
    mockPdfExtractText.mockResolvedValue({ text: ["Hello world resume content"] });

    const result = await extractText(makePdfBuf());
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.text).toContain("Hello world resume content");
      expect(result.data.truncated).toBe(false);
    }
  });

  it("sets truncated=true when PDF exceeds max pages", async () => {
    const over = APP_CONSTANTS.RESUME_IMPORT_MAX_PDF_PAGES + 2;
    mockGetDocumentProxy.mockResolvedValue({ numPages: over });
    mockPdfExtractText.mockResolvedValue({
      text: Array(over).fill("Page content."),
    });

    const result = await extractText(makePdfBuf());
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.truncated).toBe(true);
    }
  });

  it("sets truncated=true and slices text when extracted chars exceed limit", async () => {
    mockGetDocumentProxy.mockResolvedValue({ numPages: 1 });
    mockPdfExtractText.mockResolvedValue({
      text: ["a".repeat(APP_CONSTANTS.RESUME_IMPORT_MAX_EXTRACTED_CHARS + 500)],
    });

    const result = await extractText(makePdfBuf());
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.truncated).toBe(true);
      expect(result.data.text.length).toBe(APP_CONSTANTS.RESUME_IMPORT_MAX_EXTRACTED_CHARS);
    }
  });

  it("returns NO_TEXT when PDF yields only whitespace", async () => {
    mockGetDocumentProxy.mockResolvedValue({ numPages: 1 });
    mockPdfExtractText.mockResolvedValue({ text: ["   "] });

    const result = await extractText(makePdfBuf());
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("NO_TEXT");
    }
  });

  it("returns ENCRYPTED when error message contains 'password'", async () => {
    mockGetDocumentProxy.mockRejectedValue(new Error("password required to decrypt"));

    const result = await extractText(makePdfBuf());
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("ENCRYPTED");
    }
  });

  it("returns ENCRYPTED when error message contains 'encrypt'", async () => {
    mockGetDocumentProxy.mockRejectedValue(new Error("encrypted document"));

    const result = await extractText(makePdfBuf());
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("ENCRYPTED");
    }
  });

  it("returns EXTRACTION_FAILED for generic PDF errors", async () => {
    mockGetDocumentProxy.mockRejectedValue(new Error("corrupted file"));

    const result = await extractText(makePdfBuf());
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("EXTRACTION_FAILED");
      expect(result.error.message).toContain("corrupted file");
    }
  });
});

// --- extractText — DOCX ---

describe("extractText — DOCX", () => {
  it("returns extracted text for a valid DOCX", async () => {
    mockMammothExtractRawText.mockResolvedValue({
      value: "John Doe\nSenior Engineer\n8 years experience building systems",
      messages: [],
    });

    const result = await extractText(makeDocxBuf());
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.text).toContain("John Doe");
      expect(result.data.truncated).toBe(false);
    }
  });

  it("returns NO_TEXT when DOCX yields only whitespace", async () => {
    mockMammothExtractRawText.mockResolvedValue({ value: "   ", messages: [] });

    const result = await extractText(makeDocxBuf());
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("NO_TEXT");
    }
  });

  it("sets truncated=true and slices text when DOCX exceeds char limit", async () => {
    mockMammothExtractRawText.mockResolvedValue({
      value: "b".repeat(APP_CONSTANTS.RESUME_IMPORT_MAX_EXTRACTED_CHARS + 200),
      messages: [],
    });

    const result = await extractText(makeDocxBuf());
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.truncated).toBe(true);
      expect(result.data.text.length).toBe(APP_CONSTANTS.RESUME_IMPORT_MAX_EXTRACTED_CHARS);
    }
  });

  it("returns DECOMPRESSION_BOMB when ZIP has too many CD entries", async () => {
    const tooMany = APP_CONSTANTS.RESUME_IMPORT_MAX_DOCX_ENTRIES + 1;
    const result = await extractText(makeDocxBufWithEntries(tooMany));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("DECOMPRESSION_BOMB");
    }
  });

  it("returns DECOMPRESSION_BOMB when uncompressed size exceeds limit", async () => {
    // 10 entries × 15 MB = 150 MB > 100 MB limit
    const result = await extractText(makeDocxBufWithEntries(10, 15 * 1024 * 1024));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("DECOMPRESSION_BOMB");
    }
  });

  it("returns EXTRACTION_FAILED for a buffer with ZIP magic but no valid EOCD", async () => {
    const buf = Buffer.alloc(10);
    ZIP_MAGIC.copy(buf);
    // No EOCD → preflightZip throws

    const result = await extractText(buf);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("EXTRACTION_FAILED");
    }
  });

  it("prefers mammoth.convertToHtml to preserve table rows, headings, and lists", async () => {
    mockMammothConvertToHtml.mockResolvedValue({
      value:
        "<h1>教育经历</h1><table><tr><td>2022.09 – 2026.06</td><td>某大学</td><td>计算机科学</td></tr></table><ul><li>GPA 3.9/4.0 &amp; 专业前5%</li></ul>",
      messages: [],
    });

    const result = await extractText(makeDocxBuf());
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.text).toContain("教育经历");
      expect(result.data.text).toContain("2022.09 – 2026.06 | 某大学 | 计算机科学");
      expect(result.data.text).toContain("GPA 3.9/4.0 & 专业前5%");
    }
    expect(mockMammothExtractRawText).not.toHaveBeenCalled();
  });

  it("recovers missing Word floating textbox paragraphs from word/document.xml", async () => {
    const zipBuf = makeDocxBufWithDocumentXml(
      '<w:document><w:body><w:p><w:r><w:t>主体内容</w:t></w:r></w:p><w:txbxContent><w:p><w:r><w:t>浮动文本框头部：林夏</w:t></w:r></w:p><w:p><w:r><w:t>主体内容</w:t></w:r></w:p></w:txbxContent></w:body></w:document>',
    );
    mockMammothConvertToHtml.mockResolvedValue({
      value: "<p>主体内容</p>",
      messages: [],
    });

    const result = await extractText(zipBuf);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.text).toContain("主体内容");
      expect(result.data.text).toContain("浮动文本框头部：林夏");
      // Duplicate paragraph already extracted by mammoth is not appended twice
      expect(result.data.text.match(/主体内容/g)).toHaveLength(1);
    }
  });

  const txbx = (text: string) =>
    `<w:txbxContent><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:txbxContent>`;
  const positionedAlternateTextbox = ({
    text,
    x,
    y,
    horizontalReference = "margin",
    verticalReference = "margin",
    useAlign = false,
  }: {
    text: string;
    x: number;
    y: number;
    horizontalReference?: string;
    verticalReference?: string;
    useAlign?: boolean;
  }) => {
    const horizontal = useAlign ? "<wp:align>left</wp:align>" : `<wp:posOffset>${x}</wp:posOffset>`;
    const vertical = useAlign ? "<wp:align>top</wp:align>" : `<wp:posOffset>${y}</wp:posOffset>`;
    return `<mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wp:anchor>` +
      `<wp:positionH relativeFrom="${horizontalReference}">${horizontal}</wp:positionH>` +
      `<wp:positionV relativeFrom="${verticalReference}">${vertical}</wp:positionV>` +
      `<wps:txbx>${txbx(text)}</wps:txbx>` +
      `</wp:anchor></w:drawing></mc:Choice><mc:Fallback><w:pict><v:textbox>${txbx(text)}</v:textbox></w:pict></mc:Fallback></mc:AlternateContent>`;
  };
  const extractTextFromDocumentXml = async (bodyXml: string, mainHtml = "<p>主体内容</p>") => {
    mockMammothConvertToHtml.mockResolvedValue({ value: mainHtml, messages: [] });
    const result = await extractText(makeDocxBufWithDocumentXml(
      `<w:document><w:body><w:p><w:r><w:t>主体内容</w:t></w:r></w:p>${bodyXml}</w:body></w:document>`,
    ));
    expect(result.success).toBe(true);
    if (!result.success) throw new Error("expected extraction to succeed");
    return result.data.text;
  };
  const occurrences = (text: string, needle: string) => text.split(needle).length - 1;

  it("deduplicates paired mc:AlternateContent Choice/Fallback copies of the same textbox", async () => {
    const text = await extractTextFromDocumentXml(positionedAlternateTextbox({
      text: "姓名：林夏", x: 100, y: 100,
    }));
    expect(occurrences(text, "姓名：林夏")).toBe(1);
  });

  it("orders comparable basic-info floating textboxes top-to-bottom then left-to-right", async () => {
    const text = await extractTextFromDocumentXml([
      positionedAlternateTextbox({ text: "电话：10000000000", x: 500, y: 200 }),
      positionedAlternateTextbox({ text: "林夏", x: 100, y: 100 }),
    ].join(""));
    expect(text.indexOf("林夏")).toBeGreaterThanOrEqual(0);
    expect(text.indexOf("林夏")).toBeLessThan(text.indexOf("电话：10000000000"));
  });

  it("recovers and sorts textboxes from a compressed DOCX document.xml entry", async () => {
    const zip = new JSZip();
    zip.file("word/document.xml", `<w:document><w:body><w:p><w:r><w:t>主体内容</w:t></w:r></w:p>${[
      positionedAlternateTextbox({ text: "电话：10000000000", x: 500, y: 200 }),
      positionedAlternateTextbox({ text: "林夏", x: 100, y: 100 }),
    ].join("")}</w:body></w:document>`);
    mockMammothConvertToHtml.mockResolvedValue({ value: "<p>主体内容</p>", messages: [] });
    const result = await extractText(await zip.generateAsync({ type: "nodebuffer" }));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.text.indexOf("林夏")).toBeLessThan(result.data.text.indexOf("电话：10000000000"));
    }
  });

  it("keeps XML order when any floating textbox uses align positioning", async () => {
    const text = await extractTextFromDocumentXml([
      positionedAlternateTextbox({ text: "电话：10000000000", x: 500, y: 200, useAlign: true }),
      positionedAlternateTextbox({ text: "林夏", x: 100, y: 100 }),
    ].join(""));
    expect(text.indexOf("电话：10000000000")).toBeLessThan(text.indexOf("林夏"));
  });

  it("keeps XML order when anchor reference systems are not comparable", async () => {
    const text = await extractTextFromDocumentXml([
      positionedAlternateTextbox({ text: "电话：10000000000", x: 500, y: 200, verticalReference: "page" }),
      positionedAlternateTextbox({ text: "林夏", x: 100, y: 100 }),
    ].join(""));
    expect(text.indexOf("电话：10000000000")).toBeLessThan(text.indexOf("林夏"));
  });

  it("keeps XML order when any floating textbox has no usable position", async () => {
    const text = await extractTextFromDocumentXml([
      txbx("电话：10000000000"),
      positionedAlternateTextbox({ text: "林夏", x: 100, y: 100 }),
    ].join(""));
    expect(text.indexOf("电话：10000000000")).toBeLessThan(text.indexOf("林夏"));
  });

  it("keeps XML order when dated module entries merely look numeric", async () => {
    const text = await extractTextFromDocumentXml([
      positionedAlternateTextbox({ text: "2018-2022", x: 500, y: 200 }),
      positionedAlternateTextbox({ text: "示例大学", x: 100, y: 100 }),
    ].join(""));
    expect(text.indexOf("2018-2022")).toBeLessThan(text.indexOf("示例大学"));
  });

  it("keeps XML order when contact and skill/module textboxes are mixed", async () => {
    const text = await extractTextFromDocumentXml([
      positionedAlternateTextbox({ text: "电话：10000000000", x: 500, y: 200 }),
      positionedAlternateTextbox({ text: "TypeScript", x: 100, y: 100 }),
    ].join(""));
    expect(text.indexOf("电话：10000000000")).toBeLessThan(text.indexOf("TypeScript"));
  });

  it("keeps XML order when the textbox group crosses module content", async () => {
    const text = await extractTextFromDocumentXml([
      positionedAlternateTextbox({ text: "电话：10000000000", x: 500, y: 200 }),
      positionedAlternateTextbox({ text: "教育经历", x: 100, y: 100 }),
    ].join(""));
    expect(text.indexOf("电话：10000000000")).toBeLessThan(text.indexOf("教育经历"));
  });

  it("preserves legitimate repeated textbox content at distinct positions", async () => {
    const text = await extractTextFromDocumentXml([
      positionedAlternateTextbox({ text: "重复标签", x: 100, y: 100 }),
      positionedAlternateTextbox({ text: "重复标签", x: 100, y: 300 }),
    ].join(""));
    expect(occurrences(text, "重复标签")).toBe(2);
  });

  it("recovers the missing occurrence when mammoth extracted only one legitimate duplicate", async () => {
    const text = await extractTextFromDocumentXml([
      positionedAlternateTextbox({ text: "重复标签", x: 100, y: 100 }),
      positionedAlternateTextbox({ text: "重复标签", x: 100, y: 300 }),
    ].join(""), "<p>重复标签</p>");
    expect(occurrences(text, "重复标签")).toBe(2);
  });

  it("does not strip a standalone phone line as if it were a PDF page number", async () => {
    mockGetDocumentProxy.mockResolvedValue({ numPages: 1 });
    mockPdfExtractText.mockResolvedValue({ text: ["10000000000\n- 1 -\n第 2 页\nPlain text"] });
    const result = await extractText(makePdfBuf());
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.text).toContain("10000000000");
      expect(result.data.text).not.toContain("- 1 -");
      expect(result.data.text).not.toContain("第 2 页");
    }
  });

  it("htmlToStructuredResumeText decodes entities and cleans empty cells", () => {
    const out = htmlToStructuredResumeText(
      "<table><tr><td>AI&nbsp;产品实习生</td><td></td><td>2025.06&#8211;2025.09</td></tr></table>",
    );
    expect(out).toBe("AI 产品实习生 | 2025.06–2025.09");
  });
});
