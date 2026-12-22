import {
  BACKUP_FORMAT_VERSION,
  ManifestSchema,
  BackupDataSchema,
} from "@/lib/backup/schema";
import { INSERT_ORDER } from "@/lib/backup/ordering";

const validManifest = {
  formatVersion: 3,
  containsSensitiveData: false,
  appVersion: "1.1.16",
  exportedAt: "2026-08-14T10:00:00.000Z",
  sourceEmail: "a@b.com",
  counts: { Job: 3, Resume: 1 },
};

describe("manifest schema", () => {
  it("pins new backups at format version 21", () => {
    expect(BACKUP_FORMAT_VERSION).toBe(21);
  });

  it("accepts a well-formed v3 manifest", () => {
    expect(ManifestSchema.parse(validManifest).appVersion).toBe("1.1.16");
  });

  it("still accepts well-formed v1 and v2 manifests", () => {
    expect(
      ManifestSchema.parse({ ...validManifest, formatVersion: 1 }).formatVersion,
    ).toBe(1);
    expect(
      ManifestSchema.parse({
        formatVersion: 2,
        appVersion: "1.1.16",
        exportedAt: "2026-08-14T10:00:00.000Z",
        sourceEmail: "a@b.com",
        counts: { Job: 3 },
      }).formatVersion,
    ).toBe(2);
  });

  it("rejects an unsupported future formatVersion", () => {
    const res = ManifestSchema.safeParse({ ...validManifest, formatVersion: 99 });
    expect(res.success).toBe(false);
  });

  it("rejects a manifest missing required fields", () => {
    const { sourceEmail, ...rest } = validManifest;
    expect(ManifestSchema.safeParse(rest).success).toBe(false);
  });
});

describe("data schema", () => {
  it("defaults every model group to an empty array", () => {
    const parsed = BackupDataSchema.parse({});
    for (const model of INSERT_ORDER) {
      expect(parsed[model]).toEqual([]);
    }
    expect(parsed._JobToTag).toEqual([]);
    expect(parsed._QuestionToTag).toEqual([]);
    expect(parsed.jobStatuses).toEqual([]);
    expect(parsed.user).toEqual({ defaultResumeId: null, defaultResumeVariantId: null });
  });

  it("coerces ISO date strings back to Date objects", () => {
    const parsed = BackupDataSchema.parse({
      Job: [
        {
          id: "j1",
          jobUrl: null,
          description: "d",
          jobType: "full-time",
          workplaceType: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          applied: false,
          appliedDate: null,
          dueDate: null,
          statusValue: "new",
          jobTitleId: "t1",
          companyId: "c1",
          jobSourceId: null,
          salaryRange: null,
          locationId: null,
          resumeId: null,
          coverLetterId: null,
          automationId: null,
          matchScore: null,
          matchData: null,
          discoveryStatus: null,
          discoveredAt: null,
          createdVia: null,
          descriptionCompleteness: null,
        },
      ],
    });
    expect(parsed.Job[0].createdAt).toBeInstanceOf(Date);
  });

  it("rejects a Job carrying statusId instead of statusValue", () => {
    const res = BackupDataSchema.safeParse({
      Job: [{ id: "j1", statusId: "s1", description: "d" }],
    });
    expect(res.success).toBe(false);
  });

  it("parses the join-table groups as id pairs", () => {
    const parsed = BackupDataSchema.parse({
      _JobToTag: [{ jobId: "j1", tagId: "t1" }],
      _QuestionToTag: [{ questionId: "q1", tagId: "t1" }],
    });
    expect(parsed._JobToTag).toEqual([{ jobId: "j1", tagId: "t1" }]);
    expect(parsed._QuestionToTag[0].questionId).toBe("q1");
  });

  it("carries jobStatuses as label/value pairs", () => {
    const parsed = BackupDataSchema.parse({
      jobStatuses: [{ label: "New", value: "new" }],
    });
    expect(parsed.jobStatuses[0].value).toBe("new");
  });

  it("keeps CareerSkillDetail.tagId optional and nullable for pre-v6 rows", () => {
    const row = {
      id: "d1",
      materialItemId: "m1",
      skillName: "TS",
      proficiency: null,
      structuredData: "{}",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    // A v1-v5 row has no tagId key at all; a v6 row may carry null or an id.
    expect(BackupDataSchema.parse({ CareerSkillDetail: [row] })
      .CareerSkillDetail[0].tagId).toBeUndefined();
    const parsed = BackupDataSchema.parse({
      CareerSkillDetail: [{ ...row, tagId: null }, { ...row, id: "d2", tagId: "t9" }],
    });
    expect(parsed.CareerSkillDetail[0].tagId).toBeNull();
    expect(parsed.CareerSkillDetail[1].tagId).toBe("t9");
  });

  it("round-trips question folder ownership metadata and v19 question ordering fields", () => {
    const parsed = BackupDataSchema.parse({
      QuestionFolder: [{
        id: "folder-1",
        name: "一面",
        nameKey: "一面",
        createdAt: "2026-12-11T00:00:00.000Z",
        updatedAt: "2026-12-11T00:00:00.000Z",
      }],
      Question: [{
        id: "q1",
        question: "自我介绍",
        answer: null,
        createdAt: "2026-12-11T00:00:00.000Z",
        updatedAt: "2026-12-11T00:00:00.000Z",
        createdVia: null,
        sourceKind: "USER",
        category: null,
        locale: "zh",
        isActive: false,
        deletedAt: "2026-12-11T01:00:00.000Z",
        presetBankKey: null,
        presetItemKey: null,
        folderId: "folder-1",
        folderSortOrder: 3,
      }],
    });
    expect(parsed.QuestionFolder[0].name).toBe("一面");
    expect(parsed.Question[0].folderId).toBe("folder-1");
    expect(parsed.Question[0].folderSortOrder).toBe(3);
    expect(parsed.Question[0].deletedAt).toBeInstanceOf(Date);
  });

  it("keeps v18 question rows loadable when folder and interview metadata are absent", () => {
    const parsed = BackupDataSchema.parse({
      Question: [{
        id: "q1",
        question: "自我介绍",
        answer: null,
        createdAt: "2026-12-11T00:00:00.000Z",
        updatedAt: "2026-12-11T00:00:00.000Z",
        createdVia: null,
      }],
    });
    expect(parsed.Question[0].folderId).toBeUndefined();
    expect(parsed.Question[0].folderSortOrder).toBeUndefined();
    expect(parsed.Question[0].deletedAt).toBeUndefined();
  });

  it("accepts legacy nullable interview locale metadata without dropping it", () => {
    const parsed = BackupDataSchema.parse({
      Question: [{
        id: "q1",
        question: "自我介绍",
        answer: null,
        createdAt: "2026-12-11T00:00:00.000Z",
        updatedAt: "2026-12-11T00:00:00.000Z",
        createdVia: null,
        locale: null,
      }],
    });
    expect(parsed.Question[0].locale).toBeNull();
  });

  it("rejects folder rows whose name or derived key violates the frozen naming invariant", () => {
    const validRow = {
      id: "folder-1",
      name: "Behavioral",
      nameKey: "behavioral",
      createdAt: "2026-12-11T00:00:00.000Z",
      updatedAt: "2026-12-11T00:00:00.000Z",
    };

    expect(() => BackupDataSchema.parse({
      QuestionFolder: [{ ...validRow, nameKey: "tampered-key" }],
    })).toThrow();
    expect(() => BackupDataSchema.parse({
      QuestionFolder: [{ ...validRow, name: "  Behavioral  " }],
    })).toThrow();
    expect(() => BackupDataSchema.parse({
      QuestionFolder: [{ ...validRow, name: "bad\u0007name" }],
    })).toThrow();
  });

  it("carries v20 presentation deck rows including weak source metadata", () => {
    const parsed = BackupDataSchema.parse({
      PresentationDeck: [{
        id: "deck-1",
        title: "项目答辩",
        category: "PROJECT",
        themeId: "slate-navy",
        slidesJson: "[]",
        sourceType: "CAREER_MATERIAL",
        sourceId: "material-1",
        pinnedAt: "2026-12-15T01:00:00.000Z",
        archivedAt: null,
        createdAt: "2026-12-15T00:00:00.000Z",
        updatedAt: "2026-12-15T00:00:00.000Z",
      }],
    });
    expect(parsed.PresentationDeck[0].slidesJson).toBe("[]");
    expect(parsed.PresentationDeck[0].pinnedAt).toBeInstanceOf(Date);
    expect(parsed.PresentationDeck[0].sourceId).toBe("material-1");
  });

  it("carries v21 consulting note rows and rejects a non-DateOnly consultedOn", () => {
    const parsed = BackupDataSchema.parse({
      CareerConsultingNote: [{
        id: "note-1",
        title: "Coffee chat",
        consultedOn: "2026-12-20",
        advisorName: "张学长",
        advisorBackground: "前大厂数据负责人",
        tagsJson: "[\"Coffee Chat\"]",
        highlightsJson: "[\"看重业务 sense\"]",
        content: "正文",
        pinnedAt: null,
        archivedAt: null,
        createdAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-20T00:00:00.000Z",
      }],
    });
    expect(parsed.CareerConsultingNote[0].consultedOn).toBe("2026-12-20");
    expect(parsed.CareerConsultingNote[0].tagsJson).toBe("[\"Coffee Chat\"]");

    expect(() => BackupDataSchema.parse({
      CareerConsultingNote: [{
        id: "note-2",
        title: "Bad date",
        consultedOn: "2026-02-30",
        advisorName: "",
        advisorBackground: "",
        tagsJson: "[]",
        highlightsJson: "[]",
        content: "x",
        pinnedAt: null,
        archivedAt: null,
        createdAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-20T00:00:00.000Z",
      }],
    })).toThrow();
  });
});
