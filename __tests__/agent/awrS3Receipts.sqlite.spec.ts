// @vitest-environment node
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { vi } from "vitest";
import {
  contextWithUnlockedToolGroups,
  parseConversationContext,
  serializeConversationContext,
  type AgentConversationContextV1,
} from "@/lib/agent/conversationContext";
import {
  buildNativeModelMessages,
  formatOperationProposalReceiptBlock,
  markOperationProposalReceiptsDelivered,
  prepareNativeTurnTailDelivery,
  prepareOperationProposalReceipts,
} from "@/lib/agent/nativeContextBuilder";
import { getOperationProposals } from "@/lib/agent/operationProposal";
import {
  makeTestDbUrl,
  pushSchema,
  resetDisposableDb,
  seedAccount,
} from "../helpers/backupTestDb";

const ctx = makeTestDbUrl();
let db = new PrismaClient({ datasources: { db: { url: ctx.url } } });
let userId: string;

beforeAll(() => pushSchema(ctx.url), 120_000);
afterAll(async () => {
  await db.$disconnect().catch(() => undefined);
  try { fs.rmSync(ctx.dir, { recursive: true, force: true }); } catch { /* Windows temp cleanup flake */ }
});
beforeEach(async () => {
  vi.restoreAllMocks();
  await resetDisposableDb(db);
  userId = await seedAccount(db, `awr-s3-${randomUUID()}@example.com`);
});

async function createConversation(
  context: AgentConversationContextV1 = { version: 1, items: [] },
  ownerId = userId,
) {
  return db.chatConversation.create({
    data: {
      userId: ownerId,
      executionPath: "API_STREAM",
      context: serializeConversationContext(context),
      messages: "[]",
    },
  });
}

async function createProposal(input: {
  conversationId: string;
  toolName?: string;
  status: string;
  revision?: number;
  outcomeStatus?: string | null;
  outcome?: unknown;
  input?: Record<string, unknown>;
  material?: Record<string, unknown>;
  ownerId?: string;
  expiresAt?: Date;
  dispatchedAt?: Date | null;
}) {
  const identity = randomUUID();
  const status = input.status;
  const terminalDecision = status !== "PROPOSED";
  return db.agentOperationProposal.create({
    data: {
      userId: input.ownerId ?? userId,
      conversationId: input.conversationId,
      messageId: `message-${identity}`,
      toolCallId: `tool-${identity}`,
      approvalId: `approval-${identity}`,
      turnKey: `turn-${identity}`,
      toolName: input.toolName ?? "questions_write",
      inputJson: JSON.stringify(input.input ?? { action: "update", questionId: "q-shared", answer: "committed answer" }),
      inputHash: `hash-${identity}`,
      materialJson: input.material ? JSON.stringify(input.material) : null,
      status,
      revision: input.revision ?? 1,
      decidedAt: terminalDecision ? new Date() : null,
      expiresAt: input.expiresAt ?? new Date(Date.now() + 3_600_000),
      dispatchedAt: input.dispatchedAt ?? null,
      outcomeStatus: input.outcomeStatus ?? null,
      outcomeJson: input.outcome === undefined ? null : JSON.stringify(input.outcome),
    },
  });
}

function messageText(message: unknown): string {
  const content = (message as { content?: unknown })?.content;
  return typeof content === "string" ? content : JSON.stringify(content);
}

describe("AWR-S3 isolated SQLite durable proposal receipts", () => {
  it("batch-hydrates proposal and approval aliases once while enforcing the user boundary", async () => {
    const conversation = await createConversation();
    const proposal = await createProposal({
      conversationId: conversation.id,
      status: "PROPOSED",
    });
    const rows = await getOperationProposals(db, {
      userId,
      proposalIds: [proposal.id],
      approvalIds: [proposal.approvalId],
    });
    expect(rows.map((row) => row.id)).toEqual([proposal.id]);
    await expect(getOperationProposals(db, {
      userId: `other-${randomUUID()}`,
      proposalIds: [proposal.id],
      approvalIds: [proposal.approvalId],
    })).resolves.toEqual([]);
  });

  it("carries detached-write target and entity evidence without exposing replay input", async () => {
    const conversation = await createConversation();
    await createProposal({
      conversationId: conversation.id,
      toolName: "notion_append_content",
      status: "APPROVED",
      revision: 2,
      outcomeStatus: "SUCCEEDED",
      input: {
        target: "https://notion.so/page-1",
        content: "Add launch notes",
        verifiedNoDuplicate: true,
      },
      outcome: { saved: true, pageId: "page-1", title: "Offer log" },
    });
    const prepared = await prepareOperationProposalReceipts({
      userId,
      conversationId: conversation.id,
      path: "api",
      db,
    });
    expect(prepared.block).toContain('entity="notion_page"');
    expect(prepared.block).toContain('entityId="page-1"');
    expect(prepared.block).toContain('target="https://notion.so/page-1"');
    expect(prepared.block).toContain('summary="Add launch notes"');
    expect(prepared.block).not.toContain("verifiedNoDuplicate");
    expect(prepared.block).not.toContain("inputHash");
  });

  it("selects every terminal outcome type in bounded batches, preserves same-question receipts, keeps the model prefix stable, and dedupes per path", async () => {
    const conversation = await createConversation();
    const editApproved = await createProposal({
      conversationId: conversation.id,
      status: "APPROVED",
      revision: 3,
      outcomeStatus: "SUCCEEDED",
      input: { action: "update", questionId: "q-shared", answer: "user edited answer" },
      material: {
        awgUserEdit: {
          proposedInput: { action: "update", questionId: "q-shared", answer: "model answer" },
          userEditedFields: { answer: { proposed: "model answer", committed: "user edited answer" } },
        },
        awgFieldDiffs: [{ field: "answer", before: "old answer", after: "user edited answer" }],
      },
      outcome: { action: "update", saved: true, noChanges: true, questionId: "q-shared", changedFields: [] },
    });
    const plainApproved = await createProposal({
      conversationId: conversation.id,
      status: "APPROVED",
      revision: 1,
      outcomeStatus: "SUCCEEDED",
      outcome: { action: "update", saved: true, changedFields: ["answer"], questionId: "q-shared" },
    });
    const rejected = await createProposal({
      conversationId: conversation.id,
      status: "REJECTED",
      revision: 1,
      input: { action: "update", questionId: "q-rejected", answer: "rejected answer" },
    });
    const withdrawn = await createProposal({
      conversationId: conversation.id,
      status: "WITHDRAWN",
      revision: 2,
      input: { action: "update", questionId: "q-withdrawn", answer: "withdrawn answer" },
    });
    const expired = await createProposal({
      conversationId: conversation.id,
      status: "EXPIRED",
      revision: 1,
      input: { action: "update", questionId: "q-expired", answer: "expired answer" },
    });
    const approvedExpired = await createProposal({
      conversationId: conversation.id,
      status: "APPROVED",
      revision: 2,
      expiresAt: new Date(Date.now() - 1_000),
      input: { action: "update", questionId: "q-approved-expired", answer: "never dispatched" },
    });
    const failed = await createProposal({
      conversationId: conversation.id,
      status: "APPROVED",
      revision: 2,
      outcomeStatus: "FAILED",
      input: { action: "update", questionId: "q-failed", answer: "failed answer" },
      outcome: { action: "update", saved: false, status: "failed", error: "validation failed" },
    });
    const conflicted = await createProposal({
      conversationId: conversation.id,
      status: "APPROVED",
      revision: 2,
      outcomeStatus: "FAILED",
      input: { action: "update", questionId: "q-conflict", answer: "conflicted answer" },
      outcome: {
        action: "update",
        saved: false,
        status: "failed",
        questionId: "q-conflict",
        conflictFields: ["answer"],
        noChanges: true,
        validationError: "The answer of this question changed after the proposal was made, so nothing was written.",
      },
    });
    const partial = await createProposal({
      conversationId: conversation.id,
      status: "APPROVED",
      revision: 2,
      outcomeStatus: "FAILED",
      input: { action: "create", items: [{ question: "Created?", answer: "yes" }, { question: "Failed?", answer: "no" }] },
      outcome: {
        action: "create",
        saved: true,
        createdCount: 1,
        duplicateCount: 0,
        failedCount: 1,
        items: [
          { index: 0, status: "created", questionId: "q-created", question: "Created?" },
          { index: 1, status: "failed", question: "Failed?", detail: "batch row constraint failed" },
        ],
      },
    });
    const uncertain = await createProposal({
      conversationId: conversation.id,
      status: "APPROVED",
      revision: 5,
      outcomeStatus: "UNCERTAIN",
      input: { action: "update", questionId: "q-uncertain", answer: "uncertain answer" },
      outcome: { action: "update", saved: true, status: "uncertain", changedFields: ["answer"], questionId: "q-uncertain" },
    });
    const cancelled = await createProposal({
      conversationId: conversation.id,
      status: "APPROVED",
      revision: 2,
      outcomeStatus: "CANCELLED",
      input: { action: "update", questionId: "q-cancelled", answer: "cancelled answer" },
    });
    const superseded = await createProposal({
      conversationId: conversation.id,
      status: "SUPERSEDED",
      revision: 2,
      input: { action: "update", questionId: "q-superseded", answer: "superseded answer" },
    });
    const all = [editApproved, plainApproved, rejected, withdrawn, expired, approvedExpired, failed, conflicted, partial, uncertain, cancelled, superseded];

    const first = await prepareOperationProposalReceipts({
      userId,
      conversationId: conversation.id,
      conversationContext: { version: 1, items: [] },
      path: "api",
      db,
    });
    expect(first.receipts).toHaveLength(4);
    expect(first.block).toContain("<operation-proposal-receipt");
    expect(first.block).toContain("proposalId=");
    expect(first.block).toContain("revision=");

    const baseline = await buildNativeModelMessages({
      systemPrompt: "BASE SYSTEM",
      messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "continue" }] }],
      conversationContext: { version: 1, items: [] },
    });
    const withReceipts = await buildNativeModelMessages({
      systemPrompt: "BASE SYSTEM",
      messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "continue" }] }],
      conversationContext: { version: 1, items: [] },
      operationProposalReceiptBlock: first.block,
    });
    expect(JSON.stringify(withReceipts.modelMessages.slice(0, -1))).toBe(JSON.stringify(baseline.modelMessages));
    expect(messageText(withReceipts.modelMessages.at(-1))).toContain("<operation-proposal-receipt");
    expect(JSON.stringify(withReceipts.modelMessages.slice(0, -1))).not.toContain("operation-proposal-receipt");

    const questionCountBefore = await db.question.count();
    expect(await markOperationProposalReceiptsDelivered({
      userId,
      conversationId: conversation.id,
      path: "api",
      receipts: first.receipts,
      db,
    })).toBe(true);
    expect(await db.question.count()).toBe(questionCountBefore);

    const second = await prepareOperationProposalReceipts({
      userId,
      conversationId: conversation.id,
      path: "api",
      db,
    });
    expect(second.receipts).toHaveLength(4);
    const firstIds = first.receipts.map((receipt) => receipt.proposalId);
    const secondIds = second.receipts.map((receipt) => receipt.proposalId);
    expect(firstIds.filter((id) => secondIds.includes(id))).toEqual([]);

    expect(await markOperationProposalReceiptsDelivered({
      userId,
      conversationId: conversation.id,
      path: "api",
      receipts: second.receipts,
      db,
    })).toBe(true);
    const third = await prepareOperationProposalReceipts({
      userId,
      conversationId: conversation.id,
      path: "api",
      db,
    });
    expect(third.receipts).toHaveLength(4);
    const thirdIds = third.receipts.map((receipt) => receipt.proposalId);
    expect([...firstIds, ...secondIds].filter((id) => thirdIds.includes(id))).toEqual([]);
    expect([...firstIds, ...secondIds, ...thirdIds].sort()).toEqual(all.map((row) => row.id).sort());
    const allReceipts = [...first.receipts, ...second.receipts, ...third.receipts];
    expect(allReceipts.filter((receipt) => receipt.entityId === "q-shared").map((receipt) => receipt.proposalId).sort())
      .toEqual([editApproved.id, plainApproved.id].sort());

    const rendered = formatOperationProposalReceiptBlock(allReceipts) ?? "";
    expect(rendered).toContain(`proposalId="${editApproved.id}"`);
    expect(rendered).toContain('decision="approved_edit"');
    expect(rendered).toContain('outcome="noChanges"');
    expect(rendered).toContain('editedFields="answer"');
    const noChangesLine = rendered.split("\n").find((line) => line.includes(`proposalId="${editApproved.id}"`)) ?? "";
    expect(noChangesLine).not.toContain('changedFields=');
    expect(rendered).toContain(`proposalId="${plainApproved.id}"`);
    expect(rendered).toContain('outcome="succeeded"');
    expect(rendered).toContain('changedFields="answer"');
    expect(rendered).toContain(`proposalId="${rejected.id}"`);
    expect(rendered).toContain('decision="rejected"');
    expect(rendered).toContain(`proposalId="${withdrawn.id}"`);
    expect(rendered).toContain('decision="withdrawn"');
    expect(rendered).toContain(`proposalId="${expired.id}"`);
    expect(rendered).toContain('decision="expired"');
    expect(rendered).toContain(`proposalId="${approvedExpired.id}"`);
    const approvedExpiredLine = rendered.split("\n").find((line) => line.includes(`proposalId="${approvedExpired.id}"`)) ?? "";
    expect(approvedExpiredLine).toContain('decision="approved"');
    expect(approvedExpiredLine).toContain('outcome="expired"');
    expect(approvedExpiredLine).toContain(`terminalAt="${approvedExpired.expiresAt.toISOString()}"`);
    expect(rendered).toContain(`proposalId="${failed.id}"`);
    expect(rendered).toContain('outcome="failed"');
    expect(rendered).toContain(`proposalId="${conflicted.id}"`);
    expect(rendered).toContain('outcome="conflict"');
    expect(rendered).toContain('conflictFields="answer"');
    expect(rendered).toContain(`proposalId="${partial.id}"`);
    expect(rendered).toContain('outcome="partial"');
    expect(rendered).toContain('partial="true"');
    expect(rendered).toContain("created=1 duplicates=0 failed=1");
    expect(rendered).toContain("item0=created:q-created");
    const partialLine = rendered.split("\n").find((line) => line.includes(`proposalId="${partial.id}"`)) ?? "";
    expect(partialLine).toContain("item1=failed");
    expect(partialLine).toContain("batch row constraint failed");
    expect(rendered).toContain(`proposalId="${uncertain.id}"`);
    expect(rendered).toContain('outcome="uncertain"');
    expect(rendered).toContain(`proposalId="${cancelled.id}"`);
    expect(rendered).toContain('outcome="cancelled"');
    expect(rendered).toContain(`proposalId="${superseded.id}"`);
    expect(rendered).toContain('decision="superseded"');
    expect(rendered).toContain('outcome="superseded"');

    expect(await markOperationProposalReceiptsDelivered({
      userId,
      conversationId: conversation.id,
      path: "api",
      receipts: third.receipts,
      db,
    })).toBe(true);
    const empty = await prepareOperationProposalReceipts({
      userId,
      conversationId: conversation.id,
      path: "api",
      db,
    });
    expect(empty.receipts).toEqual([]);
    expect(empty.block).toBeUndefined();

    // Native-path delivery is independent: the same receipts are still due on
    // codex, and an unmarked attempt can be resent safely after a failure.
    const codexFirst = await prepareOperationProposalReceipts({
      userId,
      conversationId: conversation.id,
      path: "codex",
      db,
    });
    expect(codexFirst.receipts.map((receipt) => receipt.proposalId).sort()).toEqual(firstIds.sort());
    const codexRepeatBeforeMark = await prepareOperationProposalReceipts({
      userId,
      conversationId: conversation.id,
      path: "codex",
      db,
    });
    expect(codexRepeatBeforeMark.receipts.map((receipt) => receipt.proposalId).sort()).toEqual(firstIds.sort());

    const combinedTail = await prepareNativeTurnTailDelivery({
      userId,
      conversationId: conversation.id,
      path: "codex",
      db,
    });
    expect(combinedTail.proposalReceipts.map((receipt) => receipt.proposalId).sort()).toEqual(firstIds.sort());
    expect(combinedTail.operationProposalReceiptBlock).toContain("<operation-proposal-receipt");
  });

  it("reports an all-duplicate batch create as noChanges while preserving its counts", async () => {
    const conversation = await createConversation();
    await createProposal({
      conversationId: conversation.id,
      status: "APPROVED",
      revision: 2,
      outcomeStatus: "SUCCEEDED",
      input: { action: "create", items: [{ question: "Already there?", answer: "yes" }] },
      outcome: {
        action: "create",
        saved: false,
        createdCount: 0,
        duplicateCount: 1,
        failedCount: 0,
        items: [{ index: 0, status: "duplicate", existingQuestionId: "q-existing" }],
      },
    });

    const prepared = await prepareOperationProposalReceipts({
      userId,
      conversationId: conversation.id,
      path: "api",
      db,
    });
    expect(prepared.receipts).toHaveLength(1);
    expect(prepared.receipts[0]).toMatchObject({
      outcome: "noChanges",
      noChanges: true,
      entity: "question",
      entityId: "q-existing",
    });
    expect(prepared.block).toContain("created=0 duplicates=1 failed=0");
  });

  it("carries canonical job entity ids from either jobId or jobOpportunityId outcome aliases", async () => {
    const conversation = await createConversation();
    const proposal = await createProposal({
      conversationId: conversation.id,
      toolName: "add_job",
      status: "APPROVED",
      revision: 2,
      outcomeStatus: "SUCCEEDED",
      input: { company: "Acme", jobTitle: "Platform Engineer" },
      outcome: { status: "ok", saved: true, created: true, jobOpportunityId: "job-canonical-1" },
    });

    const prepared = await prepareOperationProposalReceipts({
      userId,
      conversationId: conversation.id,
      path: "api",
      db,
    });
    expect(prepared.receipts).toHaveLength(1);
    expect(prepared.receipts[0]).toMatchObject({
      proposalId: proposal.id,
      entity: "job",
      entityId: "job-canonical-1",
    });
  });

  it("keeps workspace truth and proposal receipts as distinct ordered tail blocks with correct entity id attributes", async () => {
    const observedAt = new Date().toISOString();
    const conversation = await createConversation({
      version: 1,
      items: [],
      observedEntityState: {
        version: 1,
        observedFields: {
          "question:q-truth": {
            answer: { value: "new answer", authority: "USER_CONFIRMED", observedAt },
          },
        },
        truthDelta: {
          "question:q-truth": {
            entity: "question",
            entityId: "q-truth",
            source: "user_edit",
            updatedFields: { answer: { before: "old answer", after: "new answer" } },
            detectedAt: observedAt,
          },
        },
      },
    });
    await createProposal({
      conversationId: conversation.id,
      status: "APPROVED",
      revision: 2,
      outcomeStatus: "SUCCEEDED",
      outcome: { action: "update", saved: true, changedFields: ["answer"], questionId: "q-receipt" },
    });

    const storedContext = parseConversationContext(
      (await db.chatConversation.findUniqueOrThrow({ where: { id: conversation.id } })).context,
    );
    const combined = await prepareNativeTurnTailDelivery({
      userId,
      conversationId: conversation.id,
      conversationContext: storedContext,
      path: "codex",
      db,
    });
    expect(combined.workspaceTruthDeltaBlock).toContain('entity="question" questionId="q-truth"');
    expect(combined.workspaceTruthDeltaBlock).not.toContain('jobId="q-truth"');
    expect(combined.operationProposalReceiptBlock).toContain("<operation-proposal-receipt");
    expect(combined.block).toBe(`${combined.workspaceTruthDeltaBlock}\n${combined.operationProposalReceiptBlock}`);
    expect(combined.block!.indexOf("<workspace-truth-delta")).toBeLessThan(combined.block!.indexOf("<operation-proposal-receipt"));
  });

  it("leaves the batch eligible for resend when the delivery-marker CAS write cannot commit", async () => {
    const conversation = await createConversation();
    const proposal = await createProposal({
      conversationId: conversation.id,
      status: "APPROVED",
      revision: 2,
      outcomeStatus: "SUCCEEDED",
      outcome: { action: "update", saved: true, changedFields: ["answer"], questionId: "q-marker-failure" },
    });
    const prepared = await prepareOperationProposalReceipts({
      userId,
      conversationId: conversation.id,
      path: "api",
      db,
    });
    expect(prepared.receipts.map((receipt) => receipt.proposalId)).toEqual([proposal.id]);

    const spy = vi.spyOn(db.chatConversation, "updateMany") as any;
    spy.mockImplementation(async () => ({ count: 0 }));
    expect(await markOperationProposalReceiptsDelivered({
      userId,
      conversationId: conversation.id,
      path: "api",
      receipts: prepared.receipts,
      db,
    })).toBe(false);
    expect(spy).toHaveBeenCalledTimes(3);
    spy.mockRestore();

    const repeat = await prepareOperationProposalReceipts({
      userId,
      conversationId: conversation.id,
      path: "api",
      db,
    });
    expect(repeat.receipts.map((receipt) => receipt.proposalId)).toEqual([proposal.id]);
  });

  it("marks delivery by CAS merge without overwriting concurrent context fields and survives a SQLite reopen", async () => {
    const observedAt = new Date().toISOString();
    const conversation = await createConversation({
      version: 1,
      items: [],
      observedEntityState: {
        version: 1,
        observedFields: {
          "question:q1": {
            answer: { value: "before", authority: "USER_CONFIRMED", observedAt },
          },
        },
        truthDelta: {},
      },
    });
    const proposal = await createProposal({
      conversationId: conversation.id,
      status: "APPROVED",
      revision: 7,
      outcomeStatus: "SUCCEEDED",
      outcome: { action: "update", saved: true, changedFields: ["answer"], questionId: "q1" },
    });
    const prepared = await prepareOperationProposalReceipts({
      userId,
      conversationId: conversation.id,
      path: "api",
      db,
    });
    expect(prepared.receipts).toHaveLength(1);

    const updateMany = db.chatConversation.updateMany.bind(db.chatConversation);
    (vi.spyOn(db.chatConversation, "updateMany") as any).mockImplementationOnce(async (args: any) => {
      // Simulate the unlock writer winning the race after this marker read its
      // stale base context but before its CAS write. The first write fails and
      // the retry must merge receipts into this newer context, not overwrite it.
      const current = parseConversationContext(
        (await db.chatConversation.findUniqueOrThrow({ where: { id: conversation.id } })).context,
      );
      const unlocked = contextWithUnlockedToolGroups(current, ["questions"]).context;
      const withFutureField = {
        ...JSON.parse(serializeConversationContext(unlocked)) as Record<string, unknown>,
        futureConcurrentField: { preserved: true },
      };
      await updateMany({
        where: { id: conversation.id },
        data: { context: JSON.stringify(withFutureField) },
      });
      return { count: 0 };
    });

    expect(await markOperationProposalReceiptsDelivered({
      userId,
      conversationId: conversation.id,
      path: "api",
      receipts: prepared.receipts,
      db,
    })).toBe(true);

    // Reopen the same SQLite file with a fresh client: the bounded ledger is
    // durable state, not process memory.
    await db.$disconnect();
    db = new PrismaClient({ datasources: { db: { url: ctx.url } } });
    const reopened = parseConversationContext(
      (await db.chatConversation.findUniqueOrThrow({ where: { id: conversation.id } })).context,
    );
    expect(reopened.unlockedToolGroups).toEqual(["questions"]);
    expect(reopened.observedEntityState?.observedFields["question:q1"]?.answer).toMatchObject({
      value: "before",
      authority: "USER_CONFIRMED",
    });
    expect(reopened.operationProposalReceipts?.delivered[proposal.id]).toMatchObject({
      revision: 7,
      paths: ["api"],
    });
    expect(reopened.operationProposalReceipts?.cursors?.api).toMatchObject({ proposalId: proposal.id });
    const reopenedRaw = JSON.parse(
      (await db.chatConversation.findUniqueOrThrow({ where: { id: conversation.id }, select: { context: true } })).context ?? "{}",
    ) as Record<string, unknown>;
    expect(reopenedRaw.futureConcurrentField).toEqual({ preserved: true });

    const repeat = await prepareOperationProposalReceipts({
      userId,
      conversationId: conversation.id,
      path: "api",
      db,
    });
    expect(repeat.receipts).toEqual([]);
  });

  it("uses the per-path cursor as the eviction floor so an ancient undelivered receipt cannot resurrect", async () => {
    const cursorAt = new Date(Date.now() - 60 * 60_000);
    const delivered = Object.fromEntries(Array.from({ length: 32 }, (_, index) => [
      `seed-delivered-${index}`,
      { revision: 1, paths: ["api"] },
    ]));
    const conversation = await createConversation({
      version: 1,
      items: [],
      operationProposalReceipts: {
        version: 1,
        delivered: delivered as never,
        cursors: { api: { updatedAt: cursorAt.toISOString(), proposalId: "zz-cursor" } },
      },
    });
    const ancient = await createProposal({
      conversationId: conversation.id,
      status: "APPROVED",
      revision: 1,
      expiresAt: new Date(Date.now() - 2 * 60 * 60_000),
      input: { action: "update", questionId: "q-ancient", answer: "before cursor" },
    });
    const afterCursor = await createProposal({
      conversationId: conversation.id,
      status: "APPROVED",
      revision: 1,
      expiresAt: new Date(Date.now() - 10 * 60_000),
      input: { action: "update", questionId: "q-after-cursor", answer: "after cursor" },
    });

    const prepared = await prepareOperationProposalReceipts({
      userId,
      conversationId: conversation.id,
      path: "api",
      db,
    });
    expect(prepared.receipts.map((receipt) => receipt.proposalId)).toEqual([afterCursor.id]);
    expect(prepared.receipts[0]).toMatchObject({
      outcome: "expired",
      terminalAt: afterCursor.expiresAt.toISOString(),
    });
    expect(prepared.receipts.map((receipt) => receipt.proposalId)).not.toContain(ancient.id);
  });

  it("keeps receipts isolated by user and conversation and treats a new revision as a new delivery identity", async () => {
    const conversation = await createConversation();
    const otherConversation = await createConversation();
    const otherUserId = await seedAccount(db, `awr-s3-other-${randomUUID()}@example.com`);
    const otherUserConversation = await createConversation({ version: 1, items: [] }, otherUserId);
    const own = await createProposal({
      conversationId: conversation.id,
      status: "REJECTED",
      revision: 1,
    });
    await createProposal({
      conversationId: otherConversation.id,
      status: "REJECTED",
      revision: 1,
    });
    await createProposal({
      conversationId: otherUserConversation.id,
      ownerId: otherUserId,
      status: "REJECTED",
      revision: 1,
    });

    const ownOnly = await prepareOperationProposalReceipts({
      userId,
      conversationId: conversation.id,
      path: "api",
      db,
    });
    expect(ownOnly.receipts.map((receipt) => receipt.proposalId)).toEqual([own.id]);
    expect(await markOperationProposalReceiptsDelivered({
      userId,
      conversationId: conversation.id,
      path: "api",
      receipts: ownOnly.receipts,
      db,
    })).toBe(true);

    // Marking the owning conversation does not consume the same proposal in
    // another conversation or any proposal owned by another user.
    expect((await prepareOperationProposalReceipts({
      userId,
      conversationId: otherConversation.id,
      path: "api",
      db,
    })).receipts).toHaveLength(1);
    expect((await prepareOperationProposalReceipts({
      userId: otherUserId,
      conversationId: otherUserConversation.id,
      path: "api",
      db,
    })).receipts).toHaveLength(1);

    // A cursor that has moved ahead on the other execution path is only an
    // eviction floor for unknown identities. This revision is explicitly known
    // and has not yet been delivered on codex, so it remains due there.
    const firstTerminalAt = ownOnly.receipts[0]!.terminalAt;
    const contextAfterApi = parseConversationContext(
      (await db.chatConversation.findUniqueOrThrow({ where: { id: conversation.id }, select: { context: true } })).context,
    )!;
    await db.chatConversation.update({
      where: { id: conversation.id },
      data: {
        context: serializeConversationContext({
          ...contextAfterApi,
          operationProposalReceipts: {
            ...contextAfterApi.operationProposalReceipts!,
            cursors: {
              ...(contextAfterApi.operationProposalReceipts?.cursors ?? {}),
              codex: {
                updatedAt: new Date(new Date(firstTerminalAt).getTime() + 60_000).toISOString(),
                proposalId: "zz-cursor",
              },
            },
          },
        }),
      },
    });
    expect((await prepareOperationProposalReceipts({
      userId,
      conversationId: conversation.id,
      path: "codex",
      db,
    })).receipts.map((receipt) => receipt.proposalId)).toEqual([own.id]);

    const revised = await db.agentOperationProposal.update({
      where: { id: own.id },
      data: {
        status: "APPROVED",
        revision: 2,
        outcomeStatus: "SUCCEEDED",
        outcomeJson: JSON.stringify({ action: "update", saved: true, changedFields: ["answer"], questionId: "q-shared" }),
        // Same timestamp and proposal id as the api cursor: a new revision is
        // still a new delivery identity and must not be tuple-filtered away.
        updatedAt: new Date(firstTerminalAt),
      },
    });
    expect(revised.updatedAt.getTime()).toBe(new Date(firstTerminalAt).getTime());
    const newRevision = await prepareOperationProposalReceipts({
      userId,
      conversationId: conversation.id,
      path: "api",
      db,
    });
    expect(newRevision.receipts).toHaveLength(1);
    expect(newRevision.receipts[0]).toMatchObject({ proposalId: own.id, revision: 2 });
  });
});
