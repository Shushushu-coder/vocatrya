import { describe, expect, it } from "vitest";
import { extractText } from "@/lib/ai/import/extract-text";
import { issueImportApproval, readImportApproval } from "@/lib/career/resumeImportApproval";
import {
  extractImportValidationCode,
  extractImportValidationDiagnostic,
  validateResumeImport,
  validateResumeImportWithReport,
} from "@/lib/career/resumeImportContract";
import {
  buildSanitizedResumeDocx,
  buildSanitizedResumePdf,
  sanitizedEnglishSyntheticImport,
  sanitizedEnglishResumeLines,
  sanitizedEnglishResumeRawText,
  sanitizedSyntheticImport,
  sanitizedResumeRawText,
} from "../helpers/sanitizedResumeImportFixture";

function validationFailure(value: unknown, rawText: string): unknown {
  try {
    validateResumeImport(value, rawText);
    return null;
  } catch (error) {
    return error;
  }
}

describe("RI-09 AC01a sanitized DOCX and synthetic-response offline regression", () => {
  it("extracts the sanitized DOCX deterministically and validates the synthetic model response at full coverage", async () => {
    const docx = await buildSanitizedResumeDocx();
    const extracted = await extractText(docx);
    expect(extracted.success).toBe(true);
    if (!extracted.success) return;
    expect(extracted.data.text).toBe(sanitizedResumeRawText);

    const report = validateResumeImportWithReport(sanitizedSyntheticImport, extracted.data.text);
    expect(report.parsed).toEqual(sanitizedSyntheticImport);
    expect(report.coverageRatio).toBe(1);
    expect(report.uncoveredSegments).toEqual([]);
  });

  it("produces the same reading order from real sanitized PDF and DOCX fixtures and validates both", async () => {
    const [pdfExtracted, docxExtracted] = await Promise.all([
      extractText(buildSanitizedResumePdf()),
      extractText(await buildSanitizedResumeDocx(sanitizedEnglishResumeLines)),
    ]);
    expect(pdfExtracted.success).toBe(true);
    expect(docxExtracted.success).toBe(true);
    if (!pdfExtracted.success || !docxExtracted.success) return;
    expect(pdfExtracted.data.text).toBe(sanitizedEnglishResumeRawText);
    expect(docxExtracted.data.text).toBe(sanitizedEnglishResumeRawText);

    for (const rawText of [pdfExtracted.data.text, docxExtracted.data.text]) {
      const report = validateResumeImportWithReport(sanitizedEnglishSyntheticImport, rawText);
      expect(report.coverageRatio).toBe(1);
      expect(report.uncoveredSegments).toEqual([]);
    }
  });

  it("rejects fabricated entities, altered dates or numbers, and wrong item ownership in the synthetic model response", async () => {
    const extracted = await extractText(await buildSanitizedResumeDocx());
    expect(extracted.success).toBe(true);
    if (!extracted.success) return;
    const rawText = extracted.data.text;

    const fabricatedEntity = structuredClone(sanitizedSyntheticImport);
    fabricatedEntity.sections[0].items[0].structuredFields.institution = "虚构大学";
    let error = validationFailure(fabricatedEntity, rawText);
    expect(extractImportValidationCode(error)).toBe("IMPORT_SOURCE_MISMATCH");
    expect(extractImportValidationDiagnostic(error)).toMatchObject({
      location: "structured_field",
      field: "institution",
      sectionIndex: 0,
      itemIndex: 0,
    });

    const alteredDate = structuredClone(sanitizedSyntheticImport);
    alteredDate.sections[1].items[0].structuredFields.startDate = "2023";
    error = validationFailure(alteredDate, rawText);
    expect(extractImportValidationCode(error)).toBe("IMPORT_SOURCE_MISMATCH");
    expect(extractImportValidationDiagnostic(error)).toMatchObject({
      location: "structured_field",
      field: "startDate",
      sectionIndex: 1,
      itemIndex: 0,
    });

    const alteredNumber = structuredClone(sanitizedSyntheticImport);
    alteredNumber.sections[1].items[0].expressions[1] = "设计订单 API 并提升服务稳定性 99%";
    error = validationFailure(alteredNumber, rawText);
    expect(extractImportValidationCode(error)).toBe("IMPORT_SOURCE_MISMATCH");
    expect(extractImportValidationDiagnostic(error)).toMatchObject({
      location: "expression",
      sectionIndex: 1,
      itemIndex: 0,
      expressionIndex: 1,
    });

    const wrongOwnership = structuredClone(sanitizedSyntheticImport);
    wrongOwnership.sections[1].items[0].sourceText =
      "主修分布式系统与数据库\n订单系统 | 后端负责人 | 2021-2022\n设计订单 API 并提升服务稳定性";
    wrongOwnership.sections[1].items[0].expressions = wrongOwnership.sections[1].items[0].sourceText.split("\n");
    error = validationFailure(wrongOwnership, rawText);
    expect(extractImportValidationCode(error)).toBe("IMPORT_SOURCE_MISMATCH");
    expect(extractImportValidationDiagnostic(error)).toMatchObject({
      location: "item_source",
      sectionIndex: 1,
      itemIndex: 0,
    });
  });

  it("still reports IMPORT_SOURCE_ORDER for real PDF and DOCX files with reversed module order", async () => {
    const reorderedLines = [
      "Alex Example",
      "alex@example.com",
      "1000000000",
      "Backend Engineer",
      "Projects",
      "Order System | Backend Lead | 2021-2022",
      "Designed order APIs and improved service reliability",
      "Education",
      "Example University | Computer Science | 2018-2022",
      "Studied distributed systems and databases",
      "Skills",
      "TypeScript | Node.js | PostgreSQL",
    ];
    const extractions = [
      await extractText(buildSanitizedResumePdf(reorderedLines)),
      await extractText(await buildSanitizedResumeDocx(reorderedLines)),
    ];
    for (const extracted of extractions) {
      expect(extracted.success).toBe(true);
      if (!extracted.success) continue;
      const error = validationFailure(sanitizedEnglishSyntheticImport, extracted.data.text);
      expect(extractImportValidationCode(error)).toBe("IMPORT_SOURCE_ORDER");
      expect(extractImportValidationDiagnostic(error)).toMatchObject({
        location: "section_title",
        sectionIndex: 1,
      });
    }
  });

  it("reuses the exact signed preview source and rejects payload tampering", () => {
    const token = issueImportApproval({
      userId: "offline-user",
      name: "sanitized-docx",
      rawText: sanitizedResumeRawText,
      parsed: sanitizedSyntheticImport,
      resolvedConnectionId: "offline-connection",
      resolvedModel: "offline-model",
    }, "offline-request");

    const approved = readImportApproval(token, "offline-user");
    expect(approved.rawText).toBe(sanitizedResumeRawText);
    expect(approved.parsed).toEqual(sanitizedSyntheticImport);

    const [payload, mac] = token.split(".");
    const tampered = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { rawText: string };
    tampered.rawText = tampered.rawText.replace("林夏", "篡改姓名");
    const tamperedPayload = Buffer.from(JSON.stringify(tampered), "utf8").toString("base64url");
    expect(() => readImportApproval(`${tamperedPayload}.${mac}`, "offline-user"))
      .toThrow("IMPORT_APPROVAL_INVALID");
  });
});
