// @vitest-environment node
import fs from "fs";
import { PrismaClient } from "@prisma/client";
import {
  ConsultingNotesServiceError,
  createCareerConsultingNote,
  getCareerConsultingNote,
  listCareerConsultingAdvisorSuggestions,
  listCareerConsultingNotes,
  setCareerConsultingNoteArchived,
  setCareerConsultingNotePinned,
  updateCareerConsultingNote,
} from "@/lib/consultingNotes/service";
import { seedAccount } from "../helpers/backupTestDb";

const ctx = await vi.hoisted(async () => {
  const helpers = await import("../helpers/backupTestDb");
  const { url, dir } = helpers.makeTestDbUrl();
  helpers.pushSchema(url);
  return { url, dir };
});

vi.mock("@/lib/db", async () => {
  const { PrismaClient } = await import("@prisma/client");
  return {
    default: new PrismaClient({ datasources: { db: { url: ctx.url } } }),
  };
});

const prisma = new PrismaClient({ datasources: { db: { url: ctx.url } } });

afterAll(async () => {
  await prisma.$disconnect();
  try {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  } catch {
    // Windows can retain a short-lived SQLite handle after disconnect.
  }
});

describe("career consulting note service", () => {
  it("supports scoped CRUD, DateOnly validation, pin ordering, archive filtering and advisor suggestions", async () => {
    const userId = await seedAccount(prisma, "notes-service@example.com");
    const otherUserId = await seedAccount(prisma, "notes-service-other@example.com");

    const first = await createCareerConsultingNote(
      userId,
      {
        title: "Chat with data lead",
        consultedOn: "2026-12-10",
        advisorName: "张学长",
        advisorBackground: "前大厂数据负责人",
        tags: ["Coffee Chat", "数据", "Coffee Chat"],
        highlights: ["  看重业务 sense  ", "", "准备 STAR 故事"],
        content: "聊了转行路径。",
      },
      prisma,
    );
    expect(first.consultedOn).toBe("2026-12-10");
    expect(first.tags).toEqual(["Coffee Chat", "数据"]);
    expect(first.highlights).toEqual(["看重业务 sense", "准备 STAR 故事"]);

    const second = await createCareerConsultingNote(
      userId,
      { title: "面试复盘", consultedOn: "2026-12-15", content: "反思要点" },
      prisma,
    );

    // consultedOn desc ordering: second (12-15) before first (12-10).
    const listed = await listCareerConsultingNotes(userId, {}, prisma);
    expect(listed.map((note) => note.id)).toEqual([second.id, first.id]);

    await setCareerConsultingNotePinned(userId, first.id, true, prisma);
    const pinned = await listCareerConsultingNotes(userId, {}, prisma);
    expect(pinned.map((note) => note.id)).toEqual([first.id, second.id]);

    const updated = await updateCareerConsultingNote(
      userId,
      first.id,
      {
        title: "Chat with data lead",
        consultedOn: null,
        advisorName: "张学长",
        advisorBackground: "前大厂数据负责人，现创业",
        tags: ["Coffee Chat"],
        highlights: ["更新后的要点"],
        content: "补充内容",
      },
      prisma,
    );
    expect(updated.advisorBackground).toBe("前大厂数据负责人，现创业");
    expect(updated.consultedOn).toBeNull();
    expect(updated.highlights).toEqual(["更新后的要点"]);

    await setCareerConsultingNoteArchived(userId, second.id, true, prisma);
    const activeOnly = await listCareerConsultingNotes(userId, {}, prisma);
    expect(activeOnly.map((note) => note.id)).toEqual([first.id]);
    const includingArchived = await listCareerConsultingNotes(userId, { includeArchived: true }, prisma);
    expect(includingArchived).toHaveLength(2);
    await setCareerConsultingNoteArchived(userId, second.id, false, prisma);
    expect(await listCareerConsultingNotes(userId, {}, prisma)).toHaveLength(2);

    // Advisor suggestions only come from active notes and dedupe by name.
    await createCareerConsultingNote(
      userId,
      { advisorName: "李老师", advisorBackground: "HRBP", content: "薪酬咨询" },
      prisma,
    );
    const suggestions = await listCareerConsultingAdvisorSuggestions(userId, prisma);
    expect(suggestions.map((s) => s.name)).toContain("张学长");
    expect(suggestions.map((s) => s.name)).toContain("李老师");
    expect(suggestions.find((s) => s.name === "张学长")?.background).toBe(
      "前大厂数据负责人，现创业",
    );

    // Cross-user isolation: every read/write path rejects foreign ids.
    await expect(getCareerConsultingNote(otherUserId, first.id, prisma)).rejects.toBeInstanceOf(
      ConsultingNotesServiceError,
    );
    await expect(
      updateCareerConsultingNote(otherUserId, first.id, { content: "hack" }, prisma),
    ).rejects.toBeInstanceOf(ConsultingNotesServiceError);
    await expect(
      setCareerConsultingNotePinned(otherUserId, first.id, true, prisma),
    ).rejects.toBeInstanceOf(ConsultingNotesServiceError);
    await expect(
      setCareerConsultingNoteArchived(otherUserId, first.id, true, prisma),
    ).rejects.toBeInstanceOf(ConsultingNotesServiceError);
    expect(await listCareerConsultingNotes(otherUserId, {}, prisma)).toEqual([]);
  });

  it("enforces the minimal-content rule and DateOnly validation", async () => {
    const userId = await seedAccount(prisma, "notes-validation@example.com");

    await expect(
      createCareerConsultingNote(userId, { title: "   " }, prisma),
    ).rejects.toMatchObject({ code: "NOTE_CONTENT_EMPTY" });
    await expect(
      createCareerConsultingNote(userId, { advisorName: "只有人物没有内容" }, prisma),
    ).rejects.toMatchObject({ code: "NOTE_CONTENT_EMPTY" });
    await expect(
      createCareerConsultingNote(
        userId,
        { title: "bad", consultedOn: "2026-02-30", content: "x" },
        prisma,
      ),
    ).rejects.toMatchObject({ code: "NOTE_DATE_INVALID" });
    await expect(
      createCareerConsultingNote(
        userId,
        { title: "bad", consultedOn: "12/20/2026", content: "x" },
        prisma,
      ),
    ).rejects.toMatchObject({ code: "NOTE_DATE_INVALID" });
    await expect(
      createCareerConsultingNote(
        userId,
        { title: "ok", highlights: Array.from({ length: 21 }, (_, i) => `h${i}`) },
        prisma,
      ),
    ).rejects.toMatchObject({ code: "NOTE_HIGHLIGHTS_TOO_MANY" });

    // Title-only and highlight-only notes are both valid.
    const byTitle = await createCareerConsultingNote(userId, { title: "仅标题" }, prisma);
    expect(byTitle.title).toBe("仅标题");
    const byHighlight = await createCareerConsultingNote(
      userId,
      { highlights: ["只有高亮"] },
      prisma,
    );
    expect(byHighlight.highlights).toEqual(["只有高亮"]);
  });
});
