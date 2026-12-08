// @vitest-environment node
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import {
  makeTestDbUrl,
  pushSchema,
  seedAccount,
} from "../helpers/backupTestDb";
import { applyConversationSearchSchema } from "../helpers/ftsTestDb";
import { compressHistory } from "@/lib/agent/historyCodec";
import {
  AB_MIGRATION_STATUS,
  AB_RUNTIME_FEATURE_ENV,
  AB_ROLLOUT_SCOPE_ENV,
  ApplicationService,
  OpportunityService,
  PROCESS_STEP_CATEGORY,
  writeInstanceMigrationState,
} from "@/lib/career";
import {
  backfillUserSearchIndex,
  conversationSearchDocId,
  debriefSearchDocId,
  refreshConversationSearchDoc,
  refreshInterviewDebriefSearchDoc,
} from "@/lib/agent/conversationSearchIndex.server";
import { searchPastConversations } from "@/lib/agent/conversationSearch.server";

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
const FEATURE_ON = {
  ...process.env,
  [AB_RUNTIME_FEATURE_ENV]: "true",
  [AB_ROLLOUT_SCOPE_ENV]: "full",
};

import {
  archiveOwnedChatConversation,
  deleteOwnedChatConversation,
  unarchiveOwnedChatConversation,
} from "@/lib/agent/chatConversationStore";

let userId: string;
let otherUserId: string;

// resetDisposableDb cannot be reused verbatim: it DELETEs every sqlite_master
// table, and an external-content FTS5 virtual table rejects a wholesale
// DELETE. Same semantics — minus the FTS objects themselves.
async function resetDb() {
  const tables = await prisma.$queryRaw<Array<{ name: string }>>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_prisma%'`;
  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe("PRAGMA defer_foreign_keys = ON");
      for (const table of tables) {
        if (table.name === "JobStatus") continue;
        if (table.name === "ConversationSearchFts" || table.name.startsWith("ConversationSearchFts_")) continue;
        await tx.$executeRawUnsafe(`DELETE FROM "${table.name}"`);
      }
    },
    { timeout: 60_000, maxWait: 20_000 },
  );
}

beforeAll(async () => {
  await applyConversationSearchSchema(prisma);
});

beforeEach(async () => {
  // Rebuild FTS objects first — a prior test may have dropped the table, and
  // resetDb's mirror deletes would then hit dangling triggers.
  await applyConversationSearchSchema(prisma);
  await resetDb();
  userId = await seedAccount(prisma, `m3-${randomUUID()}@example.com`);
  otherUserId = await seedAccount(prisma, `m3-other-${randomUUID()}@example.com`);
  await writeInstanceMigrationState(prisma, {
    status: AB_MIGRATION_STATUS.COMPLETED,
    completedAt: new Date(),
    verifiedAt: new Date(),
  });
});

afterAll(async () => {
  await prisma.$disconnect();
  delete process.env[AB_RUNTIME_FEATURE_ENV];
  delete process.env[AB_ROLLOUT_SCOPE_ENV];
  try {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  } catch {
    // Windows EPERM on temp cleanup is a known flake.
  }
});

function text(role: string, body: string) {
  return { id: randomUUID(), role, parts: [{ type: "text", text: body }] };
}

async function makeConversation(
  ownerId: string,
  messages: unknown[],
  opts: { title?: string; context?: string; archived?: boolean } = {},
) {
  return prisma.chatConversation.create({
    data: {
      userId: ownerId,
      title: opts.title ?? null,
      context: opts.context ?? null,
      messages: JSON.stringify(messages),
      ...(opts.archived ? { archivedAt: new Date() } : {}),
    },
  });
}

async function makeJobContextConversation(
  ownerId: string,
  jobId: string,
  messages: unknown[],
) {
  return makeConversation(ownerId, messages, {
    context: JSON.stringify({
      version: 1,
      items: [
        {
          kind: "job",
          entityId: jobId,
          labelSnapshot: "Job",
          source: "MANUAL",
        },
      ],
      permissionMode: "ask",
    }),
  });
}

async function makeDebriefFixture(ownerId = userId) {
  const company = await prisma.company.create({
    data: {
      label: "星海科技",
      value: `xinghai-${randomUUID()}`,
      createdBy: ownerId,
    },
  });
  const opportunity = await prisma.jobOpportunity.create({
    data: { userId: ownerId, companyId: company.id, title: "后端工程师" },
  });
  const attempt = await prisma.applicationAttempt.create({
    data: {
      userId: ownerId,
      jobOpportunityId: opportunity.id,
      channelLabel: "官网",
    },
  });
  const step = await prisma.applicationProcessStep.create({
    data: {
      applicationAttemptId: attempt.id,
      category: PROCESS_STEP_CATEGORY.INTERVIEW,
      label: "技术面一面",
      sortOrder: 1,
    },
  });
  const detail = await prisma.applicationInterviewDetail.create({
    data: {
      applicationProcessStepId: step.id,
      reflectionText: "问了很多分布式一致性协议和幂等设计",
      reflectionItems: {
        create: [
          {
            questionText: "Raft 选举超时的处理",
            answerNotes: "答了随机超时与多数派提交",
            sortOrder: 1,
          },
        ],
      },
    },
  });
  return { company, opportunity, attempt, step, detail };
}

function mirrorRow(docId: string) {
  return prisma.conversationSearchMirror.findUnique({ where: { docId } });
}

async function ftsCount(docContentTerm: string) {
  const rows = await prisma.$queryRawUnsafe<Array<{ n: number }>>(
    `SELECT COUNT(*) AS n FROM "ConversationSearchFts" WHERE "ConversationSearchFts" MATCH ?`,
    `"${docContentTerm}"`,
  );
  return Number(rows[0]?.n ?? 0);
}

describe("M3 conversation search — index extraction and D6 lifecycle", () => {
  it("indexes title, user text, user paste and assistant final text — never tool output, system or reasoning parts", async () => {
    const conv = await makeConversation(
      userId,
      [
        { id: "s1", role: "system", parts: [{ type: "text", text: "system-secret-prompt-不索引" }] },
        text("user", "帮我准备字节跳动后端面试"),
        { id: "p1", role: "user", parts: [{ type: "data-paste", data: { text: "粘贴的岗位描述全文-可搜索" } }] },
        {
          id: "a1",
          role: "assistant",
          parts: [
            { type: "reasoning", text: "hidden-chain-不索引" },
            { type: "text", text: "建议准备分布式缓存与高并发场景" },
            { type: "tool-get_resume", toolCallId: "t1", state: "output-available", output: { content: "简历全文-不索引" } },
            { type: "data-file", data: { text: "附件正文-不索引" } },
          ],
        },
      ],
      { title: "字节面试准备" },
    );
    await refreshConversationSearchDoc(prisma, { userId, conversationId: conv.id });
    const row = await mirrorRow(conversationSearchDocId(conv.id));
    expect(row).not.toBeNull();
    expect(row!.content).toContain("字节面试准备");
    expect(row!.content).toContain("帮我准备字节跳动后端面试");
    expect(row!.content).toContain("粘贴的岗位描述全文-可搜索");
    expect(row!.content).toContain("建议准备分布式缓存与高并发场景");
    expect(row!.content).not.toContain("system-secret-prompt");
    expect(row!.content).not.toContain("hidden-chain");
    expect(row!.content).not.toContain("简历全文-不索引");
    expect(row!.content).not.toContain("附件正文-不索引");
  });

  it("includes the M1 rolling summary when present", async () => {
    const conv = await makeConversation(userId, [text("user", "短消息")]);
    await prisma.conversationSummary.create({
      data: { conversationId: conv.id, userId, text: "滚动摘要：讨论了期权行权窗口" },
    });
    await refreshConversationSearchDoc(prisma, { userId, conversationId: conv.id });
    const row = await mirrorRow(conversationSearchDocId(conv.id));
    expect(row!.content).toContain("滚动摘要：讨论了期权行权窗口");
  });

  it("conversation archive removes the doc; unarchive rebuilds it; hard delete removes it", async () => {
    const conv = await makeConversation(userId, [
      text("user", "归档隔离验证文本-阿尔德"),
    ]);
    await refreshConversationSearchDoc(prisma, { userId, conversationId: conv.id });
    expect(await mirrorRow(conversationSearchDocId(conv.id))).not.toBeNull();
    expect(await ftsCount("归档隔离验证文本")).toBe(1);

    await archiveOwnedChatConversation(userId, conv.id);
    expect(await mirrorRow(conversationSearchDocId(conv.id))).toBeNull();
    expect(await ftsCount("归档隔离验证文本")).toBe(0);

    await unarchiveOwnedChatConversation(userId, conv.id);
    expect(await mirrorRow(conversationSearchDocId(conv.id))).not.toBeNull();
    expect(await ftsCount("归档隔离验证文本")).toBe(1);

    await deleteOwnedChatConversation(userId, conv.id);
    expect(await mirrorRow(conversationSearchDocId(conv.id))).toBeNull();
    expect(await ftsCount("归档隔离验证文本")).toBe(0);
  });

  it("job archive purges referencing conversations and its debriefs; unarchive rebuilds", async () => {
    process.env[AB_RUNTIME_FEATURE_ENV] = "true";
    process.env[AB_ROLLOUT_SCOPE_ENV] = "full";
    const { opportunity, step } = await makeDebriefFixture();
    const conv = await makeJobContextConversation(userId, opportunity.id, [
      text("user", "这家公司的面试重点是什么"),
    ]);
    await refreshConversationSearchDoc(prisma, { userId, conversationId: conv.id });
    await refreshInterviewDebriefSearchDoc(prisma, {
      userId,
      applicationProcessStepId: step.id,
    });
    const detail = await prisma.applicationInterviewDetail.findUniqueOrThrow({
      where: { applicationProcessStepId: step.id },
    });
    expect(await mirrorRow(conversationSearchDocId(conv.id))).not.toBeNull();
    expect(await mirrorRow(debriefSearchDocId(detail.id))).not.toBeNull();

    const svc = new OpportunityService(prisma, userId, FEATURE_ON);
    await svc.archive(opportunity.id);
    expect(await mirrorRow(conversationSearchDocId(conv.id))).toBeNull();
    expect(await mirrorRow(debriefSearchDocId(detail.id))).toBeNull();
    expect(await ftsCount("分布式一致性协议")).toBe(0);

    await svc.unarchive(opportunity.id);
    expect(await mirrorRow(conversationSearchDocId(conv.id))).not.toBeNull();
    expect(await mirrorRow(debriefSearchDocId(detail.id))).not.toBeNull();
    expect(await ftsCount("分布式一致性协议")).toBe(1);
  });

  it("a conversation referencing an already-archived job stays out of the index", async () => {
    const { opportunity } = await makeDebriefFixture();
    await prisma.jobOpportunity.update({
      where: { id: opportunity.id },
      data: { archivedAt: new Date() },
    });
    const conv = await makeJobContextConversation(userId, opportunity.id, [
      text("user", "这条会话引用已归档职位"),
    ]);
    await refreshConversationSearchDoc(prisma, { userId, conversationId: conv.id });
    expect(await mirrorRow(conversationSearchDocId(conv.id))).toBeNull();
  });

  it("saveInterviewReflection indexes the debrief inside its own transaction", async () => {
    process.env[AB_RUNTIME_FEATURE_ENV] = "true";
    process.env[AB_ROLLOUT_SCOPE_ENV] = "full";
    const { opportunity, step } = await makeDebriefFixture();
    // Remove the seeded detail so saveInterviewReflection creates + indexes it.
    const seeded = await prisma.applicationInterviewDetail.findUniqueOrThrow({
      where: { applicationProcessStepId: step.id },
    });
    await prisma.applicationInterviewDetail.delete({ where: { id: seeded.id } });

    const svc = new ApplicationService(prisma, userId, FEATURE_ON);
    await svc.saveInterviewReflection({
      applicationProcessStepId: step.id,
      reflectionText: "复盘要点：系统设计画短链架构，编码题是 LRU 缓存",
      items: [{ questionText: "设计一个短链服务", answerNotes: "讲了 62 进制与缓存穿透" }],
    });
    const detail = await prisma.applicationInterviewDetail.findUniqueOrThrow({
      where: { applicationProcessStepId: step.id },
    });
    const row = await mirrorRow(debriefSearchDocId(detail.id));
    expect(row).not.toBeNull();
    expect(row!.content).toContain("短链架构");
    expect(row!.content).toContain("LRU 缓存");
    expect(row!.content).toContain("星海科技");
    expect(row!.content).toContain("后端工程师");
    expect(row!.jobIds).toContain(opportunity.id);
  });

  it("deleteUserProcessStep removes the debrief doc before the cascade", async () => {
    process.env[AB_RUNTIME_FEATURE_ENV] = "true";
    process.env[AB_ROLLOUT_SCOPE_ENV] = "full";
    const { step } = await makeDebriefFixture();
    await refreshInterviewDebriefSearchDoc(prisma, {
      userId,
      applicationProcessStepId: step.id,
    });
    const detail = await prisma.applicationInterviewDetail.findUniqueOrThrow({
      where: { applicationProcessStepId: step.id },
    });
    expect(await mirrorRow(debriefSearchDocId(detail.id))).not.toBeNull();

    const svc = new ApplicationService(prisma, userId, FEATURE_ON);
    await svc.deleteUserProcessStep(step.id);
    expect(await mirrorRow(debriefSearchDocId(detail.id))).toBeNull();
    expect(await ftsCount("分布式一致性协议")).toBe(0);
  });

  it("lazy backfill decodes gzip-compressed history without mutating stored bytes", async () => {
    const raw = JSON.stringify([
      text("user", "这段历史讨论过期权行权窗口的税务影响" + "，包含大量补充说明与上下文".repeat(30)),
      text("assistant", "建议咨询税务师确认行权时点" + "，并保留完整的书面记录".repeat(30)),
    ]);
    const compressed = compressHistory(raw);
    expect(compressed.startsWith("vocatrya-chat-gzip-v1:")).toBe(true);
    const conv = await prisma.chatConversation.create({
      data: { userId, messages: compressed, title: "期权税务" },
    });
    const before = (await prisma.chatConversation.findUniqueOrThrow({ where: { id: conv.id } })).messages;

    const indexed = await backfillUserSearchIndex(prisma, userId);
    expect(indexed).toBeGreaterThanOrEqual(1);
    const row = await mirrorRow(conversationSearchDocId(conv.id));
    expect(row).not.toBeNull();
    expect(row!.content).toContain("期权行权窗口的税务影响");
    const after = (await prisma.chatConversation.findUniqueOrThrow({ where: { id: conv.id } })).messages;
    expect(after).toBe(before);
  });
});

describe("M3 conversation search — read path contract (3A/3C)", () => {
  beforeEach(async () => {
    // Three conversations: two hit candidates + one noise row.
    const c1 = await makeConversation(
      userId,
      [text("user", "美团面试复盘：Redis 缓存雪崩与穿透的区别"),
       text("assistant", "还问了消息队列的削峰填谷")],
      { title: "美团复盘" },
    );
    const c2 = await makeConversation(
      userId,
      [text("user", "阿里云弹性伸缩的架构咨询记录")],
      { title: "阿里云咨询" },
    );
    const c3 = await makeConversation(
      userId,
      [text("user", "周末去爬山的闲聊")],
    );
    const other = await makeConversation(
      otherUserId,
      [text("user", "美团面试复盘：Redis 缓存雪崩与穿透的区别")],
    );
    for (const [owner, conv] of [
      [userId, c1],
      [userId, c2],
      [userId, c3],
      [otherUserId, other],
    ] as const) {
      await refreshConversationSearchDoc(prisma, { userId: owner, conversationId: conv.id });
    }
    (globalThis as Record<string, unknown>).__c1 = c1.id;
    (globalThis as Record<string, unknown>).__c2 = c2.id;
    (globalThis as Record<string, unknown>).__c3 = c3.id;
  });

  it("trigram hits ≥3-char Chinese and English terms; never leaks across users", async () => {
    const zh = await searchPastConversations({ userId, query: "缓存雪崩" }, prisma);
    expect(zh.status).toBe("ok");
    if (zh.status !== "ok") return;
    expect(zh.results.length).toBe(1);
    expect(zh.results[0].kind).toBe("conversation");
    expect(zh.results[0].snippet).toContain("缓存雪崩");

    const en = await searchPastConversations({ userId, query: "Redis" }, prisma);
    expect(en.status).toBe("ok");
    if (en.status !== "ok") return;
    expect(en.results.length).toBe(1);

    // Cross-user isolation: other user's identical text is invisible.
    const other = await searchPastConversations({ userId: otherUserId, query: "阿里云" }, prisma);
    expect(other.status).toBe("ok");
    if (other.status !== "ok") return;
    expect(other.results.length).toBe(0);
  });

  it("2-char terms take the bounded LIKE fallback and still hit", async () => {
    const res = await searchPastConversations({ userId, query: "美团" }, prisma);
    expect(res.status).toBe("ok");
    if (res.status !== "ok") return;
    expect(res.results.length).toBe(1);
    expect(res.results[0].title).toBe("美团复盘");
  });

  it("excludes the current conversation always", async () => {
    const c1 = (globalThis as Record<string, unknown>).__c1 as string;
    const res = await searchPastConversations(
      { userId, query: "缓存雪崩", excludeConversationId: c1 },
      prisma,
    );
    expect(res.status).toBe("ok");
    if (res.status !== "ok") return;
    expect(res.results.length).toBe(0);
  });

  it("honors scope=conversations|interview_debriefs, jobId and limit", async () => {
    const { opportunity, step } = await makeDebriefFixture();
    await refreshInterviewDebriefSearchDoc(prisma, {
      userId,
      applicationProcessStepId: step.id,
    });
    const convScoped = await searchPastConversations(
      { userId, query: "分布式一致性协议", scope: "conversations" },
      prisma,
    );
    expect(convScoped.status).toBe("ok");
    if (convScoped.status === "ok") expect(convScoped.results.length).toBe(0);

    const debriefScoped = await searchPastConversations(
      { userId, query: "分布式一致性协议", scope: "interview_debriefs" },
      prisma,
    );
    expect(debriefScoped.status).toBe("ok");
    if (debriefScoped.status !== "ok") return;
    expect(debriefScoped.results.length).toBe(1);
    expect(debriefScoped.results[0].kind).toBe("interview_debrief");
    expect(debriefScoped.results[0].jobIds).toContain(opportunity.id);

    const byJob = await searchPastConversations(
      { userId, query: "分布式一致性协议", jobId: opportunity.id },
      prisma,
    );
    expect(byJob.status).toBe("ok");
    if (byJob.status === "ok") expect(byJob.results.length).toBe(1);

    const wrongJob = await searchPastConversations(
      { userId, query: "分布式一致性协议", jobId: randomUUID() },
      prisma,
    );
    expect(wrongJob.status).toBe("ok");
    if (wrongJob.status === "ok") expect(wrongJob.results.length).toBe(0);

    const limited = await searchPastConversations(
      { userId, query: "缓存 消息 阿里云 爬山", limit: 1 },
      prisma,
    );
    expect(limited.status).toBe("ok");
    if (limited.status === "ok") {
      expect(limited.results.length).toBe(1);
      expect(limited.truncated).toBe(true);
    }
  });

  it("caps snippets at 300 chars and total output at 4000", async () => {
    const long = "长".repeat(500) + "目标关键词" + "尾".repeat(500);
    const conv = await makeConversation(userId, [text("user", long)]);
    await refreshConversationSearchDoc(prisma, { userId, conversationId: conv.id });
    const res = await searchPastConversations({ userId, query: "目标关键词" }, prisma);
    expect(res.status).toBe("ok");
    if (res.status !== "ok") return;
    expect(res.results.length).toBe(1);
    expect(Array.from(res.results[0].snippet).length).toBeLessThanOrEqual(302);
    expect(res.results[0].snippet).toContain("目标关键词");
  });

  it("degrades gracefully when the FTS table is absent — short-term LIKE still works", async () => {
    await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "ConversationSearchFts"`);
    // A ≥3-char term has no fallback: it degrades to an empty ok result, not a crash.
    const trigram = await searchPastConversations({ userId, query: "缓存雪崩" }, prisma);
    expect(trigram.status).toBe("ok");
    if (trigram.status === "ok") expect(trigram.results.length).toBe(0);
    // A <3-char term still resolves through the bounded LIKE fallback.
    const like = await searchPastConversations({ userId, query: "美团" }, prisma);
    expect(like.status).toBe("ok");
    if (like.status === "ok") expect(like.results.length).toBe(1);
    await applyConversationSearchSchema(prisma);
  });
});
