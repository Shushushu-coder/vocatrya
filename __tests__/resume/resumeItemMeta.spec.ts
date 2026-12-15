import {
  buildImportedDisplayBody,
  buildResumeItemMetaFromImport,
  buildResumeItemMetaFromMaterial,
  parseResumeItemMetaSnapshot,
  resolveResumeItemMeta,
  resumeItemMetaMirrorTitle,
  serializeResumeItemMetaSnapshot,
  splitMaterialNotesIntoBullets,
} from "@/lib/career/resumeItemMeta";
import { importItem } from "../helpers/canonicalImportFixture";

describe("resume item meta snapshot", () => {
  it("sanitizes unknown data, serializes the five-tuple and mirrors the legacy title", () => {
    const meta = {
      primaryTitle: "  某大学  ",
      secondaryTitle: "硕士 · 计算机科学",
      dateRangeText: "2022.09 – 2025.06",
      locationText: "上海",
      summaryLine: "GPA 3.9/4.0 · 专业前 5%",
      ignored: "dropped",
    };
    const serialized = serializeResumeItemMetaSnapshot(meta);
    expect(parseResumeItemMetaSnapshot(serialized)).toEqual({
      primaryTitle: "某大学",
      secondaryTitle: "硕士 · 计算机科学",
      dateRangeText: "2022.09 – 2025.06",
      locationText: "上海",
      summaryLine: "GPA 3.9/4.0 · 专业前 5%",
    });
    expect(JSON.parse(serialized)).not.toHaveProperty("ignored");
    expect(resumeItemMetaMirrorTitle(parseResumeItemMetaSnapshot(serialized))).toBe("某大学 · 硕士 · 计算机科学");
    expect(parseResumeItemMetaSnapshot("not-json")).toEqual({
      primaryTitle: null,
      secondaryTitle: null,
      dateRangeText: null,
      locationText: null,
      summaryLine: null,
    });
  });

  it("falls back to the legacy flat material title for pre-Phase-2 rows", () => {
    expect(resolveResumeItemMeta({ itemMetaSnapshot: null, materialTitleSnapshot: "旧标题" })).toMatchObject({
      primaryTitle: "旧标题",
      secondaryTitle: null,
    });
  });

  it("maps every career material family into the structured five-tuple", () => {
    const startDate = new Date(Date.UTC(2024, 0, 1));
    const common = { title: "素材标题", startDate, isCurrent: true };
    const cases = [
      ["EDUCATION", { educationDetail: { institution: "某大学", degree: "硕士", fieldOfStudy: "计算机科学", locationText: "上海", gpaValue: 3.9, gpaScale: 4, rankText: "专业前 5%" } }, { primaryTitle: "某大学", secondaryTitle: "硕士 · 计算机科学", locationText: "上海", summaryLine: "GPA 3.9/4 · 专业前 5%" }],
      ["INTERNSHIP", { internshipDetail: { organizationName: "科技公司", roleTitle: "后端实习", locationText: "北京", department: "平台部" } }, { primaryTitle: "科技公司", secondaryTitle: "后端实习", locationText: "北京 · 平台部" }],
      ["EMPLOYMENT", { employmentDetail: { organizationName: "雇主", roleTitle: "工程师", locationText: "深圳" } }, { primaryTitle: "雇主", secondaryTitle: "工程师", locationText: "深圳" }],
      ["PROJECT", { projectDetail: { roleTitle: "负责人", organizationName: "实验室", techStack: "TypeScript, SQLite" } }, { primaryTitle: "素材标题", secondaryTitle: "负责人", summaryLine: "技术栈：TypeScript, SQLite" }],
      ["RESEARCH", { researchDetail: { institution: "研究院", roleTitle: "研究助理", field: "数据库" } }, { primaryTitle: "研究院", secondaryTitle: "研究助理", summaryLine: "数据库" }],
      ["PUBLICATION", { publicationDetail: { venue: "SIGMOD", authors: "张三", venueLevel: "CCF-A" } }, { primaryTitle: "素材标题", secondaryTitle: "SIGMOD", locationText: "CCF-A", summaryLine: "张三" }],
      ["COMPETITION", { competitionDetail: { organizer: "组委会", awardLevel: "一等奖", result: "冠军" } }, { primaryTitle: "素材标题", secondaryTitle: "组委会", summaryLine: "一等奖 · 冠军" }],
      ["CAMPUS_ACTIVITY", { campusActivityDetail: { organizationName: "学生会", roleTitle: "主席" } }, { primaryTitle: "学生会", secondaryTitle: "主席" }],
      ["AWARD", { awardDetail: { issuer: "教育部", awardLevel: "国家级" } }, { primaryTitle: "素材标题", secondaryTitle: "教育部", summaryLine: "国家级" }],
      ["SKILL", { skillDetail: { skillName: "TypeScript", proficiency: "熟练" } }, { primaryTitle: "TypeScript", secondaryTitle: "熟练" }],
      ["CERTIFICATION", { certificationDetail: { organization: "AWS", credentialId: "cert-1" } }, { primaryTitle: "素材标题", secondaryTitle: "AWS", summaryLine: "cert-1" }],
      ["LANGUAGE", { languageDetail: { language: "英语", examOrLevel: "CET-6", score: "560" } }, { primaryTitle: "英语", secondaryTitle: "CET-6", summaryLine: "成绩：560" }],
      ["CUSTOM", { customDetail: {} }, { primaryTitle: "素材标题", secondaryTitle: null }],
    ] as const;
    for (const [type, details, expected] of cases) {
      const meta = buildResumeItemMetaFromMaterial({ type, ...common, ...details });
      expect({ type, meta }).toMatchObject({ type, meta: { ...expected, dateRangeText: "2024.01 – 至今" } });
    }
  });

  it("maps imported partial dates and education facts without lossy DateTime coercion", () => {
    const item = importItem("EDUCATION", "某大学", "某大学 / 计算机科学 / 2022–2026\nGPA 3.92/4.0，专业前 5%", {
      institution: "某大学",
      fieldOfStudy: "计算机科学",
      startDate: "2022",
      endDate: "2026",
    });
    expect(buildResumeItemMetaFromImport(item)).toMatchObject({
      primaryTitle: "某大学",
      secondaryTitle: "计算机科学",
      dateRangeText: "2022 – 2026",
      summaryLine: "GPA 3.92/4.0，专业前 5%",
    });
  });

  it("dedupes imported education headings while preserving unique school features in field order variants", () => {
    const item = importItem("EDUCATION", "某大学", "某大学 硕士 计算机科学 2022.9-2026.6", {
      institution: "某大学",
      degree: "硕士",
      fieldOfStudy: "计算机科学",
      startDate: "2022.09",
      endDate: "2026.06",
    });
    const meta = buildResumeItemMetaFromImport(item);

    expect(buildImportedDisplayBody(
      "2022.9-2026.6 某大学 硕士 计算机科学 QS前100 211工程",
      item,
      meta,
      true,
    )).toBe("QS前100 211工程");
    expect(buildImportedDisplayBody(
      "计算机科学 / 硕士 / 某大学 / 2022.09 – 2026.06 / QS前100",
      item,
      meta,
      true,
    )).toBe("QS前100");
    expect(buildImportedDisplayBody(
      "某大学 硕士 计算机科学 2022.09 – 2026.06",
      item,
      meta,
      true,
    )).toBe("");
  });

  it("dedupes education summary lines and keeps non-duplicated research direction or ambiguous text", () => {
    const item = importItem("EDUCATION", "某大学", "某大学 硕士 计算机科学 2022.9-2026.6", {
      institution: "某大学",
      degree: "硕士",
      fieldOfStudy: "计算机科学",
      startDate: "2022.09",
      endDate: "2026.06",
    });
    const meta = {
      ...buildResumeItemMetaFromImport(item),
      summaryLine: "课程：数据结构、操作系统 · 雅思 7.0 · 专业排名 前 5%",
    };
    const summaryLine = "课程：数据结构、操作系统 · 雅思 7.0 · 专业排名 前 5%";

    expect(buildImportedDisplayBody(summaryLine, item, meta, false)).toBe("");
    expect(buildImportedDisplayBody(
      `${summaryLine} · 研究方向：分布式系统`,
      item,
      meta,
      false,
    )).toBe("研究方向：分布式系统");
    const ambiguous = "专业排名 前 5% 与 专业排名 前 5% 的表述差异";
    expect(buildImportedDisplayBody(ambiguous, item, meta, false)).toBe(ambiguous);
    const legitimateBody = "研究方向：分布式系统\n在某大学实验室完成课题";
    expect(buildImportedDisplayBody(legitimateBody, item, meta, false)).toBe(legitimateBody);
  });

  it("dedupes project title, role and padded or present dates without crossing into another project", () => {
    const item = importItem("PROJECT", "订单系统", "订单系统 后端负责人 2025.3至今", {
      role: "后端负责人",
      startDate: "2025.3",
      endDate: "至今",
    });
    const meta = buildResumeItemMetaFromImport(item);
    expect(meta.dateRangeText).toBe("2025.03 – 至今");

    expect(buildImportedDisplayBody(
      "订单系统 后端负责人 2025.3至今 项目定位：订单中台",
      item,
      meta,
      true,
    )).toBe("项目定位：订单中台");

    const otherItem = importItem("PROJECT", "库存系统", "库存系统 后端负责人 2025.3至今", {
      role: "后端负责人",
      startDate: "2025.3",
      endDate: "至今",
    });
    const otherMeta = buildResumeItemMetaFromImport(otherItem);
    const otherProjectHeader = "订单系统 后端负责人 2025.3至今";
    expect(buildImportedDisplayBody(otherProjectHeader, otherItem, otherMeta, true)).toBe(otherProjectHeader);
  });

  it("dedupes project tech-stack summaries while preserving positioning, contributions, metrics and later project names", () => {
    const item = importItem("PROJECT", "订单系统", "订单系统 后端负责人 2025.3-2025.6", {
      role: "后端负责人",
      startDate: "2025.3",
      endDate: "2025.6",
    });
    const meta = {
      ...buildResumeItemMetaFromImport(item),
      summaryLine: "技术栈：TypeScript, PostgreSQL",
    };

    expect(buildImportedDisplayBody("技术栈：TypeScript, PostgreSQL", item, meta, false)).toBe("");
    expect(buildImportedDisplayBody(
      "技术栈：TypeScript, PostgreSQL；项目定位：订单中台",
      item,
      meta,
      false,
    )).toBe("项目定位：订单中台");
    expect(buildImportedDisplayBody(
      "技术栈：TypeScript, PostgreSQL。项目定位：订单中台",
      item,
      meta,
      false,
    )).toBe("项目定位：订单中台");
    expect(buildImportedDisplayBody(
      "技术栈：TypeScript, PostgreSQL。使用 .NET 开发内部工具",
      item,
      meta,
      false,
    )).toBe("使用 .NET 开发内部工具");
    const bullets = "负责订单查询接口，P95 从 480ms 降至 120ms\n订单系统上线后支撑日均三千订单";
    expect(buildImportedDisplayBody(bullets, item, meta, false)).toBe(bullets);
  });

  it("keeps the legacy exact-heading behavior for internship and other non-education/project imports", () => {
    const item = importItem("INTERNSHIP", "后端开发实习", "某科技公司 / 后端开发实习 / 2025.03–2025.06\n负责接口开发", {
      organization: "某科技公司",
      role: "后端开发实习",
      startDate: "2025.03",
      endDate: "2025.06",
    });
    const meta = buildResumeItemMetaFromImport(item);
    expect(buildImportedDisplayBody(item.sourceText, item, meta, true)).toBe("负责接口开发");
  });

  it("splits notes into natural bullet fallbacks and strips list markers", () => {
    expect(splitMaterialNotesIntoBullets("- 第一段\n第二段\n\n• 第三段")).toEqual(["第一段", "第二段", "第三段"]);
    expect(splitMaterialNotesIntoBullets("第一段\n\n第二段")).toEqual(["第一段", "第二段"]);
    expect(splitMaterialNotesIntoBullets("  ")).toEqual([]);
  });
});
