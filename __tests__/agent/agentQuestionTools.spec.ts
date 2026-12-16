// @vitest-environment node
import { seedAccount, resetDisposableDb } from "../helpers/backupTestDb";
import db from "@/lib/db";
import { listQuestionsForAgent } from "@/lib/agent/questionRead";
import {
  executeQuestionsWrite,
  validateQuestionsWriteInput,
} from "@/lib/agent/questionWrite";
import { buildListQuestionsTool } from "@/lib/agent/tools/listQuestions";
import { buildQuestionsWriteTool } from "@/lib/agent/tools/questionsWrite";
import { questionWriteOriginalVersions } from "@/lib/questions/questionWriteSemantics";

const ctx = await vi.hoisted(async () => {
  const h = await import("../helpers/backupTestDb");
  const d = h.makeTestDbUrl();
  h.pushSchema(d.url);
  return d;
});

vi.mock("@/lib/db", async () => {
  const { PrismaClient } = await import("@prisma/client");
  return { default: new PrismaClient({ datasources: { db: { url: ctx.url } } }) };
});

let userId: string;
let otherUserId: string;

beforeEach(async () => {
  await resetDisposableDb(db);
  userId = await seedAccount(db, "questions-user@vocatrya.test");
  otherUserId = await seedAccount(db, "questions-other@vocatrya.test");
});

afterAll(async () => {
  await db.$disconnect();
});

async function createTag(label: string, createdBy = userId) {
  return db.tag.create({
    data: {
      label,
      value: label.trim().toLocaleLowerCase().replace(/\s+/g, "-"),
      createdBy,
    },
  });
}

async function createFolder(name: string, owner = userId) {
  return db.questionFolder.create({
    data: {
      userId: owner,
      name,
      nameKey: name.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase(),
    },
  });
}

async function createQuestion(input: {
  text: string;
  user?: string;
  answer?: string | null;
  isActive?: boolean;
  deleted?: boolean;
  tagId?: string;
  folderId?: string | null;
}) {
  return db.question.create({
    data: {
      question: input.text,
      answer: input.answer ?? null,
      createdBy: input.user ?? userId,
      isActive: input.isActive ?? true,
      deletedAt: input.deleted ? new Date() : null,
      folderId: input.folderId ?? null,
      ...(input.tagId ? { tags: { connect: [{ id: input.tagId }] } } : {}),
    },
  });
}

describe("list_questions server read boundary", () => {
  it("filters by keyword and exact tag, returning bounded summaries", async () => {
    const behavioral = await createTag("Behavioral");
    const system = await createTag("System Design");
    const matching = await createQuestion({
      text: "Tell me about a time you resolved conflict",
      answer: "<p>Use a specific example with ownership.</p>",
      tagId: behavioral.id,
    });
    await createQuestion({
      text: "Design a rate limiter",
      answer: "<p>Discuss throughput and fairness.</p>",
      tagId: system.id,
    });

    const byKeyword = await listQuestionsForAgent(userId, { query: "conflict" });
    expect(byKeyword).toMatchObject({ status: "ok", total: 1, truncated: false });
    if (byKeyword.status !== "ok") throw new Error("expected ok");
    expect(byKeyword.questions[0]).toMatchObject({
      id: matching.id,
      hasAnswer: true,
      category: null,
    });
    expect(byKeyword.questions[0].answerPreview).toContain("specific example");
    expect(byKeyword.questions[0].tags.map((tag) => tag.label)).toEqual(["Behavioral"]);

    const byTag = await listQuestionsForAgent(userId, { tag: "Behavioral" });
    expect(byTag).toMatchObject({ status: "ok", total: 1 });

    const missingTag = await listQuestionsForAgent(userId, { tag: "missing" });
    expect(missingTag).toMatchObject({
      status: "tag_not_found",
      tag: "missing",
    });
    if (missingTag.status !== "tag_not_found") throw new Error("expected tag_not_found");
    expect(missingTag.availableTags).toEqual(
      expect.arrayContaining(["Behavioral", "System Design"]),
    );
  });

  it("excludes soft-deleted, inactive, and other users' questions", async () => {
    await createQuestion({ text: "Visible active question" });
    await createQuestion({ text: "Deleted active-looking question", deleted: true });
    await createQuestion({ text: "Inactive question", isActive: false });
    await createQuestion({ text: "Foreign user question", user: otherUserId });

    const result = await listQuestionsForAgent(userId);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") throw new Error("expected ok");
    expect(result.total).toBe(1);
    expect(result.questions.map((q) => q.question)).toEqual(["Visible active question"]);
  });

  it("the AI SDK read tool ignores userId in model input", async () => {
    await createQuestion({ text: "Session user question" });
    await createQuestion({ text: "Attacker-visible question", user: otherUserId });
    const tool = buildListQuestionsTool(userId) as never as {
      execute: (input: unknown, opts: unknown) => Promise<unknown>;
    };
    const result = (await tool.execute(
      { userId: otherUserId },
      { toolCallId: "c", messages: [] },
    )) as { status: string; total?: number };
    expect(result).toMatchObject({ status: "ok", total: 1 });
  });

  it("exposes folders, filters by folder or uncategorized, and returns availableFolders on mismatch", async () => {
    const folderA = await createFolder("青年力量1面");
    const folderB = await createFolder("字节 C端");
    await createFolder("Other user folder", otherUserId);

    const qInFolder = await createQuestion({
      text: "怎么判断 AI 做的功能是否对？",
      answer: "<p>从业务指标和评测集两个维度判断。</p>",
      folderId: folderA.id,
    });
    await createQuestion({
      text: "C端留存怎么提升？",
      folderId: folderB.id,
    });
    const qUnfiled = await createQuestion({
      text: "未归类的通用问题",
    });

    const all = await listQuestionsForAgent(userId);
    expect(all.status).toBe("ok");
    if (all.status !== "ok") throw new Error("expected ok");
    expect(all.folders).toEqual([
      { id: folderA.id, name: "青年力量1面", questionCount: 1 },
      { id: folderB.id, name: "字节 C端", questionCount: 1 },
    ]);

    const byFolder = await listQuestionsForAgent(userId, { folder: "青年力量1面" });
    expect(byFolder.status).toBe("ok");
    if (byFolder.status !== "ok") throw new Error("expected ok");
    expect(byFolder.total).toBe(1);
    expect(byFolder.questions[0]).toMatchObject({
      id: qInFolder.id,
      folder: { id: folderA.id, name: "青年力量1面" },
    });

    const byQueryMatchingFolder = await listQuestionsForAgent(userId, { query: "青年力量" });
    expect(byQueryMatchingFolder.status).toBe("ok");
    if (byQueryMatchingFolder.status !== "ok") throw new Error("expected ok");
    expect(byQueryMatchingFolder.questions.map((q) => q.id)).toEqual([qInFolder.id]);

    const mismatch = await listQuestionsForAgent(userId, { folder: "青年力量一面" });
    expect(mismatch).toEqual({
      status: "folder_not_found",
      folder: "青年力量一面",
      availableFolders: ["青年力量1面", "字节 C端"],
    });

    const unfiled = await listQuestionsForAgent(userId, { folder: "未归类" });
    expect(unfiled.status).toBe("ok");
    if (unfiled.status !== "ok") throw new Error("expected ok");
    expect(unfiled.questions.map((q) => q.id)).toEqual([qUnfiled.id]);
  });

  it("returns full plain-text answers when includeAnswers or questionIds is requested", async () => {
    const longBody = "第一段核心思路。".repeat(30);
    const tail = "这是超过200字之后的完整结尾结论。";
    const q = await createQuestion({
      text: "领导只说想要提升 AI 客服的准确率，你怎么做？",
      answer: `<p>${longBody}</p><p>${tail}</p>`,
    });

    const previewOnly = await listQuestionsForAgent(userId);
    expect(previewOnly.status).toBe("ok");
    if (previewOnly.status !== "ok") throw new Error("expected ok");
    expect(previewOnly.questions[0].answer).toBeUndefined();
    expect(previewOnly.questions[0].answerPreview).not.toContain(tail);

    const withAnswers = await listQuestionsForAgent(userId, { includeAnswers: true });
    expect(withAnswers.status).toBe("ok");
    if (withAnswers.status !== "ok") throw new Error("expected ok");
    expect(withAnswers.questions[0].answer).toContain(tail);
    expect(withAnswers.questions[0].answerTruncated).toBe(false);

    const byIds = await listQuestionsForAgent(userId, { questionIds: [q.id] });
    expect(byIds.status).toBe("ok");
    if (byIds.status !== "ok") throw new Error("expected ok");
    expect(byIds.questions).toHaveLength(1);
    expect(byIds.questions[0].answer).toContain(tail);
  });
});

describe("questions_write validation and execution", () => {
  it("enforces action-dependent input shape", () => {
    expect(validateQuestionsWriteInput({ action: "create" }).ok).toBe(false);
    expect(validateQuestionsWriteInput({ action: "update" }).ok).toBe(false);
    expect(
      validateQuestionsWriteInput({ action: "update", questionId: "q-1" }).ok,
    ).toBe(false);
    expect(
      validateQuestionsWriteInput({
        action: "update",
        questionId: "q-1",
        answer: "",
      }).ok,
    ).toBe(true);
    expect(
      validateQuestionsWriteInput({
        action: "create",
        items: [{ question: "     " }],
      }).ok,
    ).toBe(false);
    expect(
      validateQuestionsWriteInput({
        action: "update",
        questionId: "q-1",
        question: "     ",
      }).ok,
    ).toBe(false);
  });

  it("batch-creates questions, deduplicates existing and in-batch texts, and auto-creates tags", async () => {
    await createQuestion({ text: "Tell me about yourself" });

    const result = await executeQuestionsWrite({
      userId,
      rawInput: {
        action: "create",
        items: [
          {
            question: "Tell me about yourself",
            answer: "Existing duplicate should not be written.",
            tags: ["Behavioral"],
          },
          {
            question: "How do you design a distributed queue?",
            answer: "Start with producers, consumers, durability, retries, and backpressure.",
            tags: ["System Design", "Distributed Systems"],
          },
          {
            question: "  How do you design a distributed queue?  ",
            tags: ["System Design"],
          },
        ],
      },
    });

    expect(result).toMatchObject({
      action: "create",
      status: "ok",
      saved: true,
      createdCount: 1,
      duplicateCount: 2,
      failedCount: 0,
    });
    if (result.action !== "create") throw new Error("expected create");
    expect(result.items.map((item) => item.status)).toEqual([
      "duplicate",
      "created",
      "duplicate",
    ]);
    expect(result.items[1].questionId).toBeTruthy();
    expect(result.items[2].existingQuestionId).toBe(result.items[1].questionId);
    expect(result.newTags).toEqual(
      expect.arrayContaining(["System Design", "Distributed Systems"]),
    );

    expect(await db.question.count({ where: { createdBy: userId } })).toBe(2);
    const tags = await db.tag.findMany({ where: { createdBy: userId } });
    // Duplicate-only tag labels are not materialized as a side effect.
    expect(tags.map((tag) => tag.label).sort()).toEqual([
      "Distributed Systems",
      "System Design",
    ]);
  });

  it("create dedupe ignores inactive, soft-deleted, and other users' rows", async () => {
    const text = "What is your greatest weakness?";
    await createQuestion({ text, deleted: true });
    await createQuestion({ text, isActive: false });
    await createQuestion({ text, user: otherUserId });

    const result = await executeQuestionsWrite({
      userId,
      rawInput: { action: "create", items: [{ question: text }] },
    });
    expect(result).toMatchObject({
      action: "create",
      status: "ok",
      createdCount: 1,
      duplicateCount: 0,
      failedCount: 0,
    });
    expect(
      await db.question.count({
        where: { createdBy: userId, question: text, deletedAt: null, isActive: true },
      }),
    ).toBe(1);
  });

  it("updates only supplied fields, clears an empty answer, and replaces tags ownership-scoped", async () => {
    const originalTag = await createTag("Original");
    const row = await createQuestion({
      text: "Original interview question",
      answer: "<p>Original answer</p>",
      tagId: originalTag.id,
    });

    const result = await executeQuestionsWrite({
      userId,
      rawInput: {
        action: "update",
        questionId: row.id,
        answer: "",
        tags: ["Behavioral", "System Design"],
      },
    });
    expect(result).toMatchObject({
      action: "update",
      status: "ok",
      saved: true,
      questionId: row.id,
    });

    const reloaded = await db.question.findUniqueOrThrow({
      where: { id: row.id },
      include: { tags: true },
    });
    expect(reloaded.question).toBe("Original interview question");
    expect(reloaded.answer).toBeNull();
    expect(reloaded.tags.map((tag) => tag.label).sort()).toEqual([
      "Behavioral",
      "System Design",
    ]);
  });

  it("refuses inactive, soft-deleted, and cross-user update targets", async () => {
    for (const input of [
      { deleted: true, text: "Deleted question" },
      { isActive: false, text: "Inactive question" },
      { user: otherUserId, text: "Foreign question" },
    ]) {
      const row = await createQuestion({
        text: input.text,
        user: input.user,
        isActive: input.isActive,
        deleted: input.deleted,
      });
      const result = await executeQuestionsWrite({
        userId,
        rawInput: {
          action: "update",
          questionId: row.id,
          question: "Replacement question text",
        },
      });
      expect(result).toMatchObject({ action: "update", status: "failed", saved: false });
      const reloaded = await db.question.findUniqueOrThrow({ where: { id: row.id } });
      expect(reloaded.question).toBe(input.text);
    }
  });

  it("the write tool gates approval on real changes, skipping waste cards for no-ops and invalid input", async () => {
    const tool = buildQuestionsWriteTool(userId) as never as {
      needsApproval?: (
        input: unknown,
        approval?: { toolCallId: string; messages?: unknown[] },
      ) => Promise<boolean>;
    };
    expect(typeof tool.needsApproval).toBe("function");
    const { renderQuestionAnswerMarkdown } = await import("@/lib/questions/createQuestionFromNames");
    const row = await createQuestion({
      text: "A question with enough text to be valid",
      answer: renderQuestionAnswerMarkdown("stored answer body"),
    });
    // A real change keeps the unconditional approval gate in every mode.
    expect(
      await tool.needsApproval!(
        { action: "update", questionId: row.id, answer: "A genuinely different answer body." },
        { toolCallId: "tc-real-change" },
      ),
    ).toBe(true);
    // Regression: direct/probe callers may omit the SDK options object. The
    // gate must still validate the write instead of dereferencing toolCallId.
    expect(
      await tool.needsApproval!(
        { action: "update", questionId: row.id, answer: "Another genuinely different answer body." },
      ),
    ).toBe(true);
    // An already approved resume must execute even when the final input has
    // become a semantic no-op; returning false here would make the SDK settle
    // the approved call as a denial instead of an honest no-change receipt.
    expect(
      await tool.needsApproval!(
        { action: "update", questionId: row.id, answer: "stored answer body" },
        {
          toolCallId: "tc-approved-noop",
          messages: [
            { role: "assistant", content: [{ type: "tool-approval-request", toolCallId: "tc-approved-noop", approvalId: "ap-approved-noop" }] },
            { role: "tool", content: [{ type: "tool-approval-response", approvalId: "ap-approved-noop", approved: true }] },
          ],
        },
      ),
    ).toBe(true);
    // A semantic no-op renders as "content unchanged" feedback instead of a waste card.
    expect(
      await tool.needsApproval!(
        { action: "update", questionId: row.id, answer: "stored answer body" },
        { toolCallId: "tc-noop" },
      ),
    ).toBe(false);
    // Input the executor must refuse (renders to empty visible content) goes
    // back as a corrective error rather than freezing into an approval card.
    expect(
      await tool.needsApproval!(
        { action: "update", questionId: row.id, answer: "***" },
        { toolCallId: "tc-empty-render" },
      ),
    ).toBe(false);
    // A target that is already unavailable likewise goes back as a corrective
    // list_questions prompt rather than a confirmation card with no evidence.
    expect(
      await tool.needsApproval!(
        { action: "update", questionId: "missing-question-id", answer: "A genuinely different answer body." },
        { toolCallId: "tc-missing-target" },
      ),
    ).toBe(false);
    // Schema-invalid input executes directly into its corrective validation
    // error instead of consuming a confirmation first.
    expect(
      await tool.needsApproval!(
        { action: "update", questionId: row.id, question: "     " },
        { toolCallId: "tc-schema-invalid" },
      ),
    ).toBe(false);
  });

  function approvedQuestionResume(toolCallId: string, approvalId: string) {
    return [
      { role: "assistant", content: [{ type: "tool-approval-request", toolCallId, approvalId }] },
      { role: "tool", content: [{ type: "tool-approval-response", approvalId, approved: true }] },
    ];
  }

  function approvalMessageWithOriginals(input: Record<string, unknown>, toolCallId: string, originals: unknown) {
    return {
      id: `assistant-${toolCallId}`,
      role: "assistant",
      parts: [{
        type: "tool-questions_write",
        toolCallId,
        state: "approval-responded",
        input,
        approval: { id: `approval-${toolCallId}`, approved: true },
        toolMetadata: {
          vocatrya: { originalVersions: originals },
        },
      }],
    } as never;
  }

  it("uses restart-durable approval metadata as the frozen original basis when the preview cache is gone", async () => {
    const row = await createQuestion({
      text: "Restart durable original evidence question",
      answer: "<p>freeze-time answer</p>",
    });
    const toolCallId = "tc-question-restart-success";
    const input = {
      action: "update",
      questionId: row.id,
      answer: "restart-approved answer body",
    };
    const originals = questionWriteOriginalVersions({ question: row.question, answer: row.answer, tags: [] });
    const tool = buildQuestionsWriteTool(userId, {
      messages: [approvalMessageWithOriginals(input, toolCallId, originals)],
    }) as never as {
      execute(input: unknown, opts: unknown): Promise<{ status?: string; saved?: boolean; validationError?: string }>;
    };

    // Deliberately no needsApproval call here: the in-memory preview cache is
    // empty, simulating approval after an app restart. The persisted approval
    // part must still carry enough evidence for execution.
    const result = await tool.execute(input, {
      toolCallId,
      messages: approvedQuestionResume(toolCallId, `approval-${toolCallId}`),
    });
    expect(result.validationError).toBeUndefined();
    expect(result).toMatchObject({ status: "ok", saved: true });
    expect((await db.question.findUniqueOrThrow({ where: { id: row.id } })).answer).toContain("restart-approved answer body");
  });

  it("fails closed with current values when restart evidence is unavailable", async () => {
    const row = await createQuestion({
      text: "Restart missing evidence question",
      answer: "<p>still-current answer</p>",
    });
    const toolCallId = "tc-question-restart-missing-evidence";
    const input = {
      action: "update",
      questionId: row.id,
      answer: "must not overwrite without frozen evidence",
    };
    const tool = buildQuestionsWriteTool(userId) as never as {
      execute(input: unknown, opts: unknown): Promise<{
        status?: string;
        saved?: boolean;
        conflictFields?: string[];
        evidenceMissingFields?: string[];
        latestSnapshot?: Record<string, { value: unknown }>;
      }>;
    };

    const result = await tool.execute(input, {
      toolCallId,
      messages: approvedQuestionResume(toolCallId, `approval-${toolCallId}`),
    });
    expect(result).toMatchObject({
      status: "failed",
      saved: false,
      conflictFields: ["answer"],
      evidenceMissingFields: ["answer"],
    });
    expect(result.latestSnapshot?.answer?.value).toBe("<p>still-current answer</p>");
    expect((await db.question.findUniqueOrThrow({ where: { id: row.id } })).answer).toBe("<p>still-current answer</p>");
  });

  it("uses the same-process freeze cache as CAS evidence when admission canonicalized the input", async () => {
    const row = await createQuestion({
      text: "Cache fallback canonicalization question",
      answer: "<p>cache freeze answer</p>",
    });
    const toolCallId = "tc-question-cache-canonical-input";
    const tool = buildQuestionsWriteTool(userId) as never as {
      needsApproval?: (input: unknown, approval?: { toolCallId: string; messages?: unknown[] }) => Promise<boolean>;
      execute(input: unknown, opts: unknown): Promise<{
        status?: string;
        saved?: boolean;
        conflictFields?: string[];
        evidenceMissingFields?: string[];
        validationError?: string;
      }>;
    };
    const proposedRaw = {
      action: "update",
      questionId: row.id,
      question: "Cache fallback canonicalization question",
      answer: "cache replacement answer",
    };
    await expect(tool.needsApproval!(proposedRaw, { toolCallId })).resolves.toBe(true);

    await db.question.update({
      where: { id: row.id },
      data: { answer: "<p>waiting manual cache answer</p>" },
    });
    // Approval admission strips the unchanged question stem, so this resumed
    // input no longer matches the original preview cache key. The cache still
    // proves the pre-wait answer version and must produce a drift conflict,
    // not an evidence-missing failure or a silent overwrite.
    const result = await tool.execute(
      { action: "update", questionId: row.id, answer: "cache replacement answer" },
      {
        toolCallId,
        messages: approvedQuestionResume(toolCallId, `approval-${toolCallId}`),
      },
    );
    expect(result).toMatchObject({ status: "failed", saved: false, conflictFields: ["answer"] });
    expect(result.evidenceMissingFields).toBeUndefined();
    expect(result.validationError).toMatch(/changed after the proposal/);
    expect((await db.question.findUniqueOrThrow({ where: { id: row.id } })).answer).toBe("<p>waiting manual cache answer</p>");
  });

  it("restart-durable originals still block a waiting-period user edit", async () => {
    const row = await createQuestion({
      text: "Restart durable conflict evidence question",
      answer: "<p>freeze-time answer</p>",
    });
    const toolCallId = "tc-question-restart-conflict";
    const input = {
      action: "update",
      questionId: row.id,
      answer: "restart-approved replacement answer",
    };
    const originals = questionWriteOriginalVersions({ question: row.question, answer: row.answer, tags: [] });
    const tool = buildQuestionsWriteTool(userId, {
      messages: [approvalMessageWithOriginals(input, toolCallId, originals)],
    }) as never as {
      execute(input: unknown, opts: unknown): Promise<{ status?: string; saved?: boolean; conflictFields?: string[] }>;
    };
    await db.question.update({
      where: { id: row.id },
      data: { answer: "<p>manual waiting-period answer</p>" },
    });

    const result = await tool.execute(input, {
      toolCallId,
      messages: approvedQuestionResume(toolCallId, `approval-${toolCallId}`),
    });
    expect(result).toMatchObject({ status: "failed", saved: false, conflictFields: ["answer"] });
    expect((await db.question.findUniqueOrThrow({ where: { id: row.id } })).answer).toBe("<p>manual waiting-period answer</p>");
  });
});
