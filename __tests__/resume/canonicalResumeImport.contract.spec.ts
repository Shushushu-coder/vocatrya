// @vitest-environment node
import {
  extractImportValidationDiagnostic,
  importDate,
  ResumeImportValidationError,
  safeImportName,
  validateResumeImport,
  validateResumeImportWithReport,
  normalizeImportMatchText,
} from "@/lib/career/resumeImportContract";
import { canonicalImportJsonSchema } from "@/lib/ai/resume-import/canonicalSchema";
import { CANONICAL_IMPORT_PROMPT } from "@/lib/ai/resume-import/canonicalPrompt";
import { findUnsupportedSchemaKeys, validateStructuredValue } from "@/lib/ai/structured-output";
import { preprocessText } from "@/lib/ai/tools/preprocessing";
import { issueImportApproval, readImportApproval } from "@/lib/career/resumeImportApproval";
import {
  importFixture,
  importRawText,
  importItem,
  internshipBullet,
  projectBullet,
} from "../helpers/canonicalImportFixture";

function validationErrorFor(value: unknown, rawText = importRawText): unknown {
  try {
    validateResumeImport(value, rawText);
  } catch (error) {
    return error;
  }
  throw new Error("Expected import validation to fail");
}

it("accepts Chinese and mixed resume, continuous Chinese, exact metrics and partial dates", async () => {
  expect(validateResumeImport(importFixture, importRawText)).toEqual(importFixture);
  expect((await preprocessText(importRawText)).success).toBe(true);
  expect(importDate("2025.03")).toBeNull();
  expect(importDate("2025")).toBeNull();
  expect(importDate("Present")).toBeNull();
  expect(importDate("2025.03.12")?.toISOString()).toBe("2025-03-12T00:00:00.000Z");
  expect(importDate("2025-02-30")).toBeNull();
});
it("accepts English research, publication, award and unknown sections with missing fields", () => {
  const parsed = structuredClone(importFixture);
  parsed.profile = { fullName: null, headline: null, email: null, phone: null, address: null, linksData: null };
  parsed.profileSourceText = null;
  parsed.sections = [
    { title: "Research", items: [importItem("RESEARCH", "Study", "Study at University", { institution: "University" })] },
    { title: "Publications", items: [importItem("PUBLICATION", "Paper", "Paper in Journal", { venue: "Journal" })] },
    { title: "Awards", items: [importItem("AWARD", "Prize", "Prize from Institute", { issuer: "Institute" })] },
    { title: "Interests", items: [importItem("CUSTOM", "Reading", "Reading")] },
  ];
  const raw = parsed.sections.map((section) => `${section.title}\n${section.items[0].sourceText}`).join("\n");
  expect(validateResumeImport(parsed, raw).sections).toHaveLength(4);
});
it.each(["company", "date", "skill", "metric", "bullet", "profile", "unknown key", "missing fields", "evidence"])("rejects fabricated or malformed %s", (caseName) => {
  const value = structuredClone(importFixture);
  const item = value.sections[1].items[0];
  if (caseName === "company") item.structuredFields.organization = "不存在公司";
  if (caseName === "date") item.structuredFields.startDate = "2025.03.01";
  if (caseName === "skill") value.sections[3].items[0].structuredFields.skillName = "Redis";
  if (caseName === "metric") item.evidenceCandidates[0].content = "P95 从 480ms 降至 100ms";
  if (caseName === "bullet") item.expressions[1] = "大幅优化后端性能";
  if (caseName === "profile") value.profile.fullName = "张三";
  if (caseName === "unknown key") Object.assign(item, { companyId: "arbitrary" });
  if (caseName === "missing fields") delete (item.structuredFields as Partial<typeof item.structuredFields>).endDate;
  if (caseName === "evidence") item.evidenceCandidates[0].expressionIndex = 99;
  expect(() => validateResumeImport(value, importRawText)).toThrow();
});

it.each([
  [
    "profile field",
    (value: typeof importFixture) => { value.profile.fullName = "张三"; },
    "IMPORT_SOURCE_MISMATCH",
    { location: "profile_field", field: "fullName" },
  ],
  [
    "profile source block",
    (value: typeof importFixture) => { value.profileSourceText = "陈启明\n不在原文的联系方式"; },
    "IMPORT_SOURCE_MISMATCH",
    { location: "profile_source_block" },
  ],
  [
    "section title",
    (value: typeof importFixture) => { value.sections[0].title = "不存在模块"; },
    "IMPORT_SOURCE_MISMATCH",
    { location: "section_title", sectionIndex: 0 },
  ],
  [
    "item source",
    (value: typeof importFixture) => { value.sections[1].items[0].sourceText = `不在原文的经历\n${internshipBullet}`; },
    "IMPORT_SOURCE_MISMATCH",
    { location: "item_source", sectionIndex: 1, itemIndex: 0 },
  ],
  [
    "item title",
    (value: typeof importFixture) => { value.sections[1].items[0].title = "不存在标题"; },
    "IMPORT_SOURCE_MISMATCH",
    { location: "item_title", sectionIndex: 1, itemIndex: 0 },
  ],
  [
    "structured field",
    (value: typeof importFixture) => { value.sections[1].items[0].structuredFields.organization = "不存在公司"; },
    "IMPORT_SOURCE_MISMATCH",
    { location: "structured_field", field: "organization", sectionIndex: 1, itemIndex: 0 },
  ],
  [
    "expression",
    (value: typeof importFixture) => { value.sections[1].items[0].expressions[1] = "大幅优化后端性能"; },
    "IMPORT_SOURCE_MISMATCH",
    { location: "expression", sectionIndex: 1, itemIndex: 0, expressionIndex: 1 },
  ],
  [
    "evidence",
    (value: typeof importFixture) => { value.sections[1].items[0].evidenceCandidates[0].content = "P95 从 480ms 降至 100ms"; },
    "IMPORT_SOURCE_MISMATCH",
    { location: "evidence", sectionIndex: 1, itemIndex: 0, evidenceIndex: 0, expressionIndex: 1 },
  ],
] as const)("attaches positional %s diagnostics without exposing values", (_name, mutate, code, expected) => {
  const value = structuredClone(importFixture);
  mutate(value);
  const error = validationErrorFor(value);
  expect(error).toBeInstanceOf(ResumeImportValidationError);
  expect((error as Error).message).toBe(code);
  expect(extractImportValidationDiagnostic(error)).toMatchObject(expected);
  expect(JSON.stringify(extractImportValidationDiagnostic(error))).not.toMatch(/不存在|张三|100ms/);
});

it("attaches schema, item coverage and document coverage diagnostics", () => {
  const schemaError = validationErrorFor({ arbitrary: true });
  expect((schemaError as Error).message).toBe("IMPORT_SCHEMA_INVALID");
  expect(extractImportValidationDiagnostic(schemaError)).toEqual({ location: "schema" });

  const missingExpression = structuredClone(importFixture);
  missingExpression.sections[1].items[0].expressions.pop();
  const itemError = validationErrorFor(missingExpression);
  expect((itemError as Error).message).toBe("IMPORT_EXPRESSION_INCOMPLETE");
  expect(extractImportValidationDiagnostic(itemError)).toMatchObject({
    location: "item_expression_coverage",
    sectionIndex: 1,
    itemIndex: 0,
    requiredCoverageRatio: 0.8,
  });
  expect(extractImportValidationDiagnostic(itemError)?.coverageRatio).toBeLessThan(0.8);

  const missingDocument = structuredClone(importFixture);
  missingDocument.sections = [missingDocument.sections[0]];
  const documentError = validationErrorFor(missingDocument);
  expect((documentError as Error).message).toBe("IMPORT_SOURCE_INCOMPLETE");
  expect(extractImportValidationDiagnostic(documentError)).toMatchObject({
    location: "document_coverage",
    requiredCoverageRatio: 0.7,
  });
  expect(extractImportValidationDiagnostic(documentError)?.coverageRatio).toBeLessThan(0.7);
});

it("keeps legacy error messages while whitelisting diagnostic metadata", () => {
  const error = new ResumeImportValidationError("IMPORT_SOURCE_MISMATCH", {
    location: "profile_field",
    field: "fullName",
    sectionIndex: 0,
    secretFieldValue: "张三",
    sourceText: "原始简历正文",
  } as never);
  expect(error.message).toBe("IMPORT_SOURCE_MISMATCH");
  expect(error.diagnostic).toEqual({ location: "profile_field", field: "fullName", sectionIndex: 0 });
  expect(JSON.stringify(error.diagnostic)).not.toContain("张三");
});

it("rejects dropped expression wording and reordered sections", () => {
  const parsed = structuredClone(importFixture);
  parsed.sections[1].items[0].expressions.pop();
  expect(() => validateResumeImport(parsed, importRawText)).toThrow();
  parsed.sections.reverse();
  expect(() => validateResumeImport(parsed, importRawText)).toThrow();
});
it("rejects heavily omitted content (>30% dropped) while surfacing minor uncovered lines for review", () => {
  // Dropping >30% of substantive document text still hard-fails.
  const heavilyMissing = structuredClone(importFixture);
  heavilyMissing.sections = [heavilyMissing.sections[0]];
  expect(() => validateResumeImport(heavilyMissing, importRawText)).toThrow("IMPORT_SOURCE_INCOMPLETE");

  // Dropping a minor trailing note surfaces in uncoveredSegments instead of hard-failing.
  const rawWithMinorNote = `${importRawText}\n自我评价：热爱系统工程与技术分享\n第 1 页`;
  const report = validateResumeImportWithReport(importFixture, rawWithMinorNote);
  expect(report.parsed).toEqual(importFixture);
  expect(report.uncoveredSegments).toEqual(["自我评价：热爱系统工程与技术分享"]);
  expect(report.coverageRatio).toBeGreaterThanOrEqual(0.7);
});
it("tolerates punctuation width, dash variants, bullet prefixes and table pipes without weakening anti-fabrication", () => {
  const noisyRaw = [
    "陈启明",
    "synthetic@example.com | 13900000000",
    "教育经历",
    "某大学 | 计算机科学 | 2022—2026",
    "实习经历",
    "某科技公司 | 后端开发实习 | 2025.03—2025.06",
    `• ${internshipBullet.replace("，", ",")}`,
    "项目经历",
    "订单系统",
    `▪ ${projectBullet.replace("。", ".")}`,
    "技能",
    "TypeScript / Node.js / PostgreSQL",
  ].join("\n");
  const parsed = structuredClone(importFixture);
  parsed.profileSourceText = "陈启明\nsynthetic@example.com 13900000000";
  parsed.sections[0].items[0].sourceText = "某大学 计算机科学 2022-2026";
  parsed.sections[0].items[0].expressions = ["某大学 计算机科学 2022-2026"];
  parsed.sections[1].items[0].sourceText = `某科技公司 后端开发实习 2025.03-2025.06\n${internshipBullet}`;
  parsed.sections[1].items[0].expressions = [
    "某科技公司 后端开发实习 2025.03-2025.06",
    internshipBullet,
  ];
  const report = validateResumeImportWithReport(parsed, noisyRaw);
  expect(report.uncoveredSegments).toEqual([]);
  expect(report.coverageRatio).toBe(1);
});
describe("RI-03 basic information source boundaries", () => {
  it("accepts a profile field ending exactly where the first section starts", () => {
    expect(validateResumeImport(importFixture, importRawText)).toEqual(importFixture);
  });

  it("rejects digits stitched across separate source lines such as 20 + 21", () => {
    const parsed = structuredClone(importFixture);
    parsed.profile.address = "2021";
    const raw = importRawText.replace("教育经历", "20\n21\n教育经历");
    const error = validationErrorFor(parsed, raw);
    expect((error as Error).message).toBe("IMPORT_SOURCE_MISMATCH");
    expect(extractImportValidationDiagnostic(error)).toMatchObject({
      location: "profile_field",
      field: "address",
    });
  });

  it("rejects email and phone values stitched across separate source lines", () => {
    for (const [field, original, split] of [
      ["email", "synthetic@example.com", "synthetic@\nexample.com"],
      ["phone", "13900000000", "1390000\n0000"],
    ] as const) {
      const parsed = structuredClone(importFixture);
      const raw = importRawText.replace(original, split);
      const error = validationErrorFor(parsed, raw);
      expect((error as Error).message).toBe("IMPORT_SOURCE_MISMATCH");
      expect(extractImportValidationDiagnostic(error)).toMatchObject({
        location: "profile_field",
        field,
      });
    }
  });

  it("rejects a date stitched across separate source lines inside an experience", () => {
    const parsed = structuredClone(importFixture);
    const originalDate = "2025.03–2025.06";
    const splitDate = "2025.\n03–2025.06";
    parsed.sections[1].items[0].sourceText = parsed.sections[1].items[0].sourceText.replace(originalDate, splitDate);
    parsed.sections[1].items[0].expressions[0] = parsed.sections[1].items[0].expressions[0].replace(originalDate, splitDate);
    const raw = importRawText.replace(originalDate, splitDate);
    const error = validationErrorFor(parsed, raw);
    expect((error as Error).message).toBe("IMPORT_SOURCE_MISMATCH");
    expect(extractImportValidationDiagnostic(error)).toMatchObject({
      location: "item_source",
      sectionIndex: 1,
      itemIndex: 0,
    });
  });

  it("still accepts ordinary continuous text that legitimately wraps across lines", () => {
    const parsed = structuredClone(importFixture);
    parsed.profile.headline = "分布式系统工程师";
    parsed.profileSourceText = "陈启明\nsynthetic@example.com\n13900000000\n分布式\n系统工程师";
    const raw = importRawText.replace("教育经历", "分布式\n系统工程师\n教育经历");
    expect(validateResumeImport(parsed, raw)).toEqual(parsed);
  });

  it("does not let a repeated profile line reuse the same source position", () => {
    const parsed = structuredClone(importFixture);
    parsed.profileSourceText = "陈启明\nsynthetic@example.com\nsynthetic@example.com\n13900000000";
    const error = validationErrorFor(parsed, importRawText);
    expect((error as Error).message).toBe("IMPORT_SOURCE_MISMATCH");
    expect(extractImportValidationDiagnostic(error)).toMatchObject({ location: "profile_source_block" });
  });

  it("rejects two profile fields that reuse overlapping source characters", () => {
    const parsed = structuredClone(importFixture);
    parsed.profile.fullName = "synthetic@example.com";
    const error = validationErrorFor(parsed, importRawText);
    expect((error as Error).message).toBe("IMPORT_SOURCE_MISMATCH");
    expect(extractImportValidationDiagnostic(error)).toMatchObject({
      location: "profile_field",
      field: "email",
    });
  });

  it("rejects profile facts taken from a later module", () => {
    const parsed = structuredClone(importFixture);
    const rawWithoutHeaderName = importRawText.replace("陈启明\n", "");
    const raw = `${rawWithoutHeaderName}\n陈启明`;
    const error = validationErrorFor(parsed, raw);
    expect((error as Error).message).toBe("IMPORT_SOURCE_MISMATCH");
    expect(extractImportValidationDiagnostic(error)).toMatchObject({
      location: "profile_field",
      field: "fullName",
    });
  });

  it("accepts a reordered header only when each fallback fragment is a complete original line", () => {
    const raw = importRawText.replace(
      "陈启明\nsynthetic@example.com\n13900000000",
      "13900000000\nsynthetic@example.com\n陈启明",
    );
    expect(validateResumeImport(importFixture, raw)).toEqual(importFixture);
  });

  it("accepts a contact header merged into one extracted line without splitting facts", () => {
    const raw = importRawText.replace(
      "陈启明\nsynthetic@example.com\n13900000000",
      "陈启明 synthetic@example.com 13900000000",
    );
    expect(validateResumeImport(importFixture, raw)).toEqual(importFixture);
  });

  it("rejects a reordered header fragment carved out of a longer original line", () => {
    const raw = importRawText.replace(
      "synthetic@example.com",
      "邮箱 synthetic@example.com",
    );
    const error = validationErrorFor(importFixture, raw);
    expect((error as Error).message).toBe("IMPORT_SOURCE_MISMATCH");
    expect(extractImportValidationDiagnostic(error)).toMatchObject({ location: "profile_source_block" });
  });
});

describe("RI-04 contiguous experience ownership", () => {
  const emptyProfile = { fullName: null, headline: null, email: null, phone: null, address: null, linksData: null };
  const looseLinesExist = (block: string, raw: string) => {
    const normRaw = normalizeImportMatchText(raw);
    return block.split(/\r?\n/).every((line) => {
      const needle = normalizeImportMatchText(line);
      return !needle || normRaw.includes(needle);
    });
  };
  const ownershipFixture = () => {
    const aHeader = "Alpha Corp | Backend Engineer | 2020-2021";
    const aBullet1 = "Built alpha ordering APIs and hardened service reliability";
    const aBullet2 = "Added alpha audit logs and operational dashboards";
    const bHeader = "Beta Corp | Backend Engineer | 2021-2022";
    const bBullet = "Built beta settlement workflows and reconciliation tooling";
    return { aHeader, aBullet1, aBullet2, bHeader, bBullet };
  };

  it("rejects same-module cross-experience stitching that the legacy unordered line path would have accepted", () => {
    const { aHeader, aBullet1, aBullet2, bHeader, bBullet } = ownershipFixture();
    const stitched = importItem("EMPLOYMENT", "Backend Engineer", `${aHeader}\n${aBullet1}\n${bBullet}`, {
      organization: "Alpha Corp", role: "Backend Engineer", startDate: "2020", endDate: "2021",
    });
    const beta = importItem("EMPLOYMENT", "Backend Engineer", `${bHeader}\n${bBullet}`, {
      organization: "Beta Corp", role: "Backend Engineer", startDate: "2021", endDate: "2022",
    });
    const parsed = { profile: emptyProfile, profileSourceText: null, sections: [{ title: "工作经历", items: [stitched, beta] }] };
    const raw = `工作经历\n${aHeader}\n${aBullet1}\n${aBullet2}\n${bHeader}\n${bBullet}`;

    // Legacy proof: every stitched line exists somewhere and the omitted
    // substantive line is small enough that the old unordered lookup plus the
    // 70% document threshold would not have caught the attribution error.
    expect(looseLinesExist(stitched.sourceText, raw)).toBe(true);
    const legacyCovered = new Set([stitched.sourceText, beta.sourceText].flatMap((block) =>
      block.split("\n").map((line) => normalizeImportMatchText(line))));
    const substantive = [aHeader, aBullet1, aBullet2, bHeader, bBullet].map((line) => normalizeImportMatchText(line));
    expect(substantive.filter((line) => legacyCovered.has(line)).length / substantive.length).toBeGreaterThanOrEqual(0.7);

    const error = validationErrorFor(parsed, raw);
    expect((error as Error).message).toBe("IMPORT_SOURCE_MISMATCH");
    expect(extractImportValidationDiagnostic(error)).toMatchObject({
      location: "item_source", sectionIndex: 0, itemIndex: 0,
    });
  });

  it("rejects an item assembled across module boundaries", () => {
    const { aHeader, aBullet1, bHeader, bBullet } = ownershipFixture();
    const stitched = importItem("EMPLOYMENT", "Backend Engineer", `${aHeader}\n${bBullet}`, {
      organization: "Alpha Corp", role: "Backend Engineer",
    });
    const project = importItem("PROJECT", "Beta System", `${bHeader}\n${bBullet}`);
    const parsed = {
      profile: emptyProfile,
      profileSourceText: null,
      sections: [
        { title: "工作经历", items: [stitched] },
        { title: "项目经历", items: [project] },
      ],
    };
    const raw = `工作经历\n${aHeader}\n${aBullet1}\n项目经历\n${bHeader}\n${bBullet}`;
    const error = validationErrorFor(parsed, raw);
    expect((error as Error).message).toBe("IMPORT_SOURCE_MISMATCH");
    expect(extractImportValidationDiagnostic(error)).toMatchObject({
      location: "item_source", sectionIndex: 0, itemIndex: 0,
    });
  });

  it("rejects overlapping reuse of a later item's occupied source range", () => {
    const { aHeader, aBullet1, bHeader, bBullet } = ownershipFixture();
    const overinclusive = importItem("EMPLOYMENT", "Backend Engineer", `${aHeader}\n${aBullet1}\n${bHeader}`);
    const beta = importItem("EMPLOYMENT", "Backend Engineer", `${bHeader}\n${bBullet}`);
    const parsed = { profile: emptyProfile, profileSourceText: null, sections: [{ title: "工作经历", items: [overinclusive, beta] }] };
    const raw = `工作经历\n${aHeader}\n${aBullet1}\n${bHeader}\n${bBullet}`;
    const error = validationErrorFor(parsed, raw);
    expect((error as Error).message).toBe("IMPORT_SOURCE_MISMATCH");
    expect(extractImportValidationDiagnostic(error)).toMatchObject({
      location: "item_source", sectionIndex: 0, itemIndex: 0,
    });
  });

  it("rejects crossing another item heading even when a duplicate later copy exists", () => {
    const { aHeader, aBullet1, bHeader, bBullet } = ownershipFixture();
    const overinclusive = importItem("EMPLOYMENT", "Backend Engineer", `${aHeader}\n${aBullet1}\n${bHeader}\n${bBullet}`);
    const beta = importItem("EMPLOYMENT", "Backend Engineer", `${bHeader}\n${bBullet}`);
    const parsed = { profile: emptyProfile, profileSourceText: null, sections: [{ title: "工作经历", items: [overinclusive, beta] }] };
    const raw = `工作经历\n${aHeader}\n${aBullet1}\n${bHeader}\n${bBullet}\n${bHeader}\n${bBullet}`;
    const error = validationErrorFor(parsed, raw);
    expect((error as Error).message).toBe("IMPORT_SOURCE_MISMATCH");
    expect(extractImportValidationDiagnostic(error)).toMatchObject({
      location: "item_source", sectionIndex: 0, itemIndex: 0,
    });
  });

  it("rejects items listed against the source order inside one module", () => {
    const { aHeader, aBullet1, bHeader, bBullet } = ownershipFixture();
    const alpha = importItem("EMPLOYMENT", "Backend Engineer", `${aHeader}\n${aBullet1}`);
    const beta = importItem("EMPLOYMENT", "Backend Engineer", `${bHeader}\n${bBullet}`);
    const parsed = { profile: emptyProfile, profileSourceText: null, sections: [{ title: "工作经历", items: [beta, alpha] }] };
    const error = validationErrorFor(parsed, `工作经历\n${aHeader}\n${aBullet1}\n${bHeader}\n${bBullet}`);
    expect((error as Error).message).toBe("IMPORT_SOURCE_MISMATCH");
    expect(extractImportValidationDiagnostic(error)).toMatchObject({
      location: "item_source", sectionIndex: 0, itemIndex: 1,
    });
  });

  it("rejects skipping a substantive line inside an item but allows decorative lines", () => {
    const { aHeader, aBullet1, aBullet2 } = ownershipFixture();
    const skipped = importItem("EMPLOYMENT", "Backend Engineer", `${aHeader}\n${aBullet2}`);
    const parsed = { profile: emptyProfile, profileSourceText: null, sections: [{ title: "工作经历", items: [skipped] }] };
    expect(() => validateResumeImport(parsed, `工作经历\n${aHeader}\n${aBullet1}\n${aBullet2}`))
      .toThrow("IMPORT_SOURCE_MISMATCH");

    const withDecoration = importItem("EMPLOYMENT", "Backend Engineer", `${aHeader}\n${aBullet1}\n${aBullet2}`);
    const valid = { profile: emptyProfile, profileSourceText: null, sections: [{ title: "工作经历", items: [withDecoration] }] };
    expect(validateResumeImport(valid, `工作经历\n${aHeader}\n---\n${aBullet1}\n\n${aBullet2}`)).toEqual(valid);
  });

  it("assigns identical repeated item text by source position without rejecting normal duplication", () => {
    const source = "重复项目\n负责同一项 repeatable 工作";
    const first = importItem("PROJECT", "重复项目", source);
    const second = importItem("PROJECT", "重复项目", source);
    const parsed = { profile: emptyProfile, profileSourceText: null, sections: [{ title: "项目经历", items: [first, second] }] };
    const raw = `项目经历\n${source}\n${source}`;
    expect(validateResumeImport(parsed, raw)).toEqual(parsed);
  });

  it("rejects repeated item text when only one source occurrence is available", () => {
    const source = "重复项目\n负责同一项 repeatable 工作";
    const first = importItem("PROJECT", "重复项目", source);
    const second = importItem("PROJECT", "重复项目", source);
    const parsed = { profile: emptyProfile, profileSourceText: null, sections: [{ title: "项目经历", items: [first, second] }] };
    const error = validationErrorFor(parsed, `项目经历\n${source}`);
    expect((error as Error).message).toBe("IMPORT_SOURCE_MISMATCH");
    expect(extractImportValidationDiagnostic(error)).toMatchObject({
      location: "item_source", sectionIndex: 0, itemIndex: 1,
    });
  });

  it("rejects expressions cited in an order different from the item source", () => {
    const source = "订单系统\n先设计订单 API\n再提升服务稳定性";
    const item = { ...importItem("PROJECT", "订单系统", source), expressions: ["再提升服务稳定性", "先设计订单 API"], evidenceCandidates: [] };
    const parsed = { profile: emptyProfile, profileSourceText: null, sections: [{ title: "项目经历", items: [item] }] };
    const error = validationErrorFor(parsed, `项目经历\n${source}`);
    expect((error as Error).message).toBe("IMPORT_SOURCE_MISMATCH");
    expect(extractImportValidationDiagnostic(error)).toMatchObject({
      location: "expression", sectionIndex: 0, itemIndex: 0, expressionIndex: 1,
    });
  });
});

describe("RI-09 deterministic validation thresholds", () => {
  const emptyProfile = { fullName: null, headline: null, email: null, phone: null, address: null, linksData: null };
  const simpleItem = (source: string, expressions: string[]) => ({
    ...importItem("CUSTOM", source[0], source),
    expressions,
    evidenceCandidates: [],
  });

  it("accepts exactly 70% document coverage and rejects one substantive character below it", () => {
    const item = simpleItem("AAAAAA", ["AAAAAA"]);
    const parsed = { profile: emptyProfile, profileSourceText: null, sections: [{ title: "S", items: [item] }] };
    const passing = validateResumeImportWithReport(parsed, "S\nAAAAAA\nxxx");
    expect(passing.coverageRatio).toBeCloseTo(0.7);
    expect(passing.uncoveredSegments).toEqual(["xxx"]);
    expect(() => validateResumeImport(parsed, "S\nAAAAAA\nxxxx")).toThrow("IMPORT_SOURCE_INCOMPLETE");
  });

  it("accepts exactly 80% item expression coverage and rejects below-threshold omission", () => {
    const passingItem = simpleItem("ABCDEFGHIJ", ["ABCDEFGH"]);
    const passing = { profile: emptyProfile, profileSourceText: null, sections: [{ title: "S", items: [passingItem] }] };
    expect(validateResumeImport(passing, "S\nABCDEFGHIJ")).toEqual(passing);

    const failingItem = simpleItem("ABCDEFGHIJ", ["ABCDEFG"]);
    const failing = { profile: emptyProfile, profileSourceText: null, sections: [{ title: "S", items: [failingItem] }] };
    const error = validationErrorFor(failing, "S\nABCDEFGHIJ");
    expect((error as Error).message).toBe("IMPORT_EXPRESSION_INCOMPLETE");
    expect(extractImportValidationDiagnostic(error)).toMatchObject({
      location: "item_expression_coverage",
      coverageRatio: 0.7,
      requiredCoverageRatio: 0.8,
    });
  });
});

it("keeps the canonical prompt explicit about source order, contiguous evidence, and null-for-missing boundaries", () => {
  expect(CANONICAL_IMPORT_PROMPT).toContain("original document order");
  expect(CANONICAL_IMPORT_PROMPT).toContain("same order as the source");
  expect(CANONICAL_IMPORT_PROMPT).toContain("never combine disjoint fragments");
  expect(CANONICAL_IMPORT_PROMPT).toContain("Missing fields must be null");
  expect(CANONICAL_IMPORT_PROMPT).toContain("do not guess");
});

it("uses equivalent strict schema inside the verified runtime subset", () => {
  const schema = canonicalImportJsonSchema();
  expect(findUnsupportedSchemaKeys(schema)).toEqual([]);
  expect(validateStructuredValue(importFixture, schema)).toEqual([]);
});
it("sanitizes file names without persisting client paths", () => {
  expect(safeImportName("C:\\Users\\test\\陈启明-简历.pdf")).toBe("陈启明-简历");
  expect(safeImportName("../../<resume>.docx")).toBe("resume");
});
it("binds approvals to the owner and exact draft, and expires them", () => {
  const token = issueImportApproval({ userId: "owner", name: "Synthetic", rawText: importRawText, parsed: importFixture, resolvedConnectionId: "c", resolvedModel: "m" });
  expect(readImportApproval(token, "owner").parsed).toEqual(importFixture);
  expect(() => readImportApproval(token, "other")).toThrow();
  expect(() => readImportApproval(token.replace(/.$/, "!"), "owner")).toThrow();
  const now = Date.now();
  const spy = vi.spyOn(Date, "now").mockReturnValue(now + 31 * 60 * 1000);
  expect(() => readImportApproval(token, "owner")).toThrow();
  spy.mockRestore();
});
