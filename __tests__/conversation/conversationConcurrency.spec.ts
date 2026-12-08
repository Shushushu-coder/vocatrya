// @vitest-environment node
import fs from "node:fs";
import { PrismaClient } from "@prisma/client";
import type { UIMessage } from "ai";
import { admitConversationRequest, cancelConversationRequest, checkpointConversationTool, finishConversationRequest, type ConversationRequest } from "@/lib/agent/conversationRequest";
import { makeAbTestDbUrl, preparePrismaProject, migrateDeploy } from "../helpers/abSchemaTestDb";
import { seedAccount } from "../helpers/backupTestDb";

const ctx = makeAbTestDbUrl();
const a = new PrismaClient({ datasources: { db: { url: ctx.url } } });
const b = new PrismaClient({ datasources: { db: { url: ctx.url } } });
let userId: string;
let conversationId: string;
const user = (id: string): UIMessage => ({ id, role: "user", parts: [{ type: "text", text: id }] });
const assistant = (id = "answer"): UIMessage => ({ id, role: "assistant", parts: [{ type: "text", text: "done" }] });
const proposal = (): UIMessage => ({ id: "proposal", role: "assistant", parts: [{ type: "tool-add_job", toolCallId: "call", input: { company: "Acme", jobTitle: "Engineer" }, state: "approval-requested", approval: { id: "approval" } }] });
const load = () => b.chatConversation.findUniqueOrThrow({ where: { id: conversationId } });
const send = (requestId: string, expectedRevision = 0, db = a) => admitConversationRequest({ userId, conversationId, requestId, expectedRevision, operation: "send", newMessage: user(requestId) }, db);
const approve = (requestId: string, db = a) => admitConversationRequest({ userId, conversationId, requestId, expectedRevision: 0, operation: "approval", approvalId: "approval", decision: true }, db);
const regen = (requestId: string, db = a) => admitConversationRequest({ userId, conversationId, requestId, expectedRevision: 0, operation: "regenerate", targetMessageId: "answer" }, db);
async function checkpoint(request: ConversationRequest, db = a) {
  request.responseMessageId = "answer";
  return checkpointConversationTool(request, { toolName: "add_job", toolCallId: "call", input: { company: "Acme" } }, async tx => {
    const company = await tx.company.create({ data: { label: "Acme", value: `acme-${conversationId}`, createdBy: userId } });
    return { created: true, jobId: company.id };
  }, db);
}
beforeAll(async () => {
  fs.writeFileSync(ctx.url.slice(5), "");
  migrateDeploy(ctx.url, preparePrismaProject(ctx.dir));
  userId = await seedAccount(a, "concurrency@example.com");
}, 120000);
beforeEach(async () => {
  const row = await a.chatConversation.create({ data: { userId, messages: "[]" } });
  conversationId = row.id;
});
afterAll(async () => {
  await Promise.all([a.$disconnect(), b.$disconnect()]);
  // Only remove this verified disposable directory.
  if (ctx.dir.includes("vocatrya-ab-schema-")) fs.rmSync(ctx.dir, { recursive: true, force: true });
});

describe("real SQLite request authority with two independent clients", () => {
  it("admits exactly one concurrent sender and excludes the losing message", async () => {
    const result = await Promise.allSettled([send("a", 0, a), send("b", 0, b)]);
    expect(result.filter(r => r.status === "fulfilled")).toHaveLength(1);
    const loser = result.find(r => r.status === "rejected") as PromiseRejectedResult;
    expect(loser.reason.code).toMatch(/CONVERSATION_(TURN_CONFLICT|STALE_WRITE)/);
    const row = await load();
    expect(row.revision).toBe(1);
    expect(JSON.parse(row.messages).map((m: UIMessage) => m.id)).toEqual([row.activeRequestId]);
  });
  it("rejects stale admission before mutation", async () => {
    await a.chatConversation.update({ where: { id: conversationId }, data: { revision: 5 } });
    await expect(send("stale", 4)).rejects.toMatchObject({ code: "CONVERSATION_STALE_WRITE" });
    expect((await load()).messages).toBe("[]");
  });
  it("rejects a repeated active request identity", async () => {
    await send("a");
    await expect(send("a", 1, b)).rejects.toMatchObject({ code: "CONVERSATION_TURN_CONFLICT" });
  });
  it("cancel retains the admitted user, and late finish cannot overwrite a later turn", async () => {
    const first = await send("a");
    expect(await cancelConversationRequest(userId, conversationId, "a", b)).toBe(true);
    const second = await send("b", 2, b);
    await finishConversationRequest(second, [...second.messages, assistant()], b);
    await expect(finishConversationRequest(first, [user("a"), assistant("old")], a)).rejects.toMatchObject({ code: "CONVERSATION_STALE_WRITE" });
    expect(JSON.parse((await load()).messages).map((m: UIMessage) => m.id)).toEqual(["a", "b", "answer"]);
  });
  it("a wrong cancellation identity cannot release the owner", async () => {
    await send("a");
    expect(await cancelConversationRequest(userId, conversationId, "wrong", b)).toBe(false);
    expect((await load()).activeRequestId).toBe("a");
  });
  it("abort before a tool rolls back all business mutation", async () => {
    const request = await send("a");
    await cancelConversationRequest(userId, conversationId, "a", b);
    await expect(checkpoint(request)).rejects.toMatchObject({ code: "CONVERSATION_STALE_WRITE" });
    expect(await a.company.count({ where: { value: `acme-${conversationId}` } })).toBe(0);
  });
  it("tool before abort retains its atomic receipt", async () => {
    const request = await send("a");
    const output = await checkpoint(request);
    expect(request.revision).toBe(2);
    await cancelConversationRequest(userId, conversationId, "a", b);
    expect((await load()).revision).toBe(3);
    expect((await load()).messages).toContain(output.jobId);
    expect(await a.company.count({ where: { id: output.jobId } })).toBe(1);
    await expect(finishConversationRequest(request, request.messages, a)).rejects.toMatchObject({ code: "CONVERSATION_STALE_WRITE" });
  });
  it("checkpoint failure rolls back mutation and revision together", async () => {
    const request = await send("a");
    await a.$executeRawUnsafe(`CREATE TRIGGER fail_checkpoint BEFORE UPDATE OF messages ON ChatConversation WHEN NEW.id = '${conversationId}' BEGIN SELECT RAISE(ABORT, 'checkpoint failure'); END`);
    try {
      await expect(checkpoint(request)).rejects.toBeDefined();
      expect(await a.company.count({ where: { value: `acme-${conversationId}` } })).toBe(0);
      expect((await load()).revision).toBe(1);
      expect((await load()).messages).not.toContain("tool-add_job");
    } finally { await a.$executeRawUnsafe("DROP TRIGGER fail_checkpoint"); }
  });
  it("a final captured snapshot cannot remove a terminal checkpoint", async () => {
    const request = await send("a");
    const old = structuredClone(request.messages);
    const output = await checkpoint(request);
    await finishConversationRequest(request, [...old, assistant()], b);
    expect((await load()).messages).toContain(output.jobId);
    expect((await load()).revision).toBe(3);
    expect((await load()).activeRequestId).toBeNull();
  });
  it("expired cleanup commits its revision even when admission is stale", async () => {
    const request = await send("a");
    await a.chatConversation.update({ where: { id: conversationId }, data: { activeRequestExpiresAt: new Date(0) } });
    await expect(send("b", 1, b)).rejects.toMatchObject({ code: "CONVERSATION_STALE_WRITE" });
    expect((await load()).revision).toBe(2);
    expect((await load()).activeRequestId).toBeNull();
    await send("b", 2, b);
    await expect(finishConversationRequest(request, [assistant("old")], a)).rejects.toMatchObject({ code: "CONVERSATION_STALE_WRITE" });
  });
  it("an expired lease rejects tool execution and finish without cleanup", async () => {
    const request = await send("a");
    await a.chatConversation.update({ where: { id: conversationId }, data: { activeRequestExpiresAt: new Date(0) } });
    await expect(checkpoint(request)).rejects.toMatchObject({ code: "CONVERSATION_STALE_WRITE" });
    await expect(finishConversationRequest(request, [assistant()], a)).rejects.toMatchObject({ code: "CONVERSATION_STALE_WRITE" });
  });
  it("deleted rows never reappear on finish", async () => {
    const request = await send("a");
    await b.chatConversation.delete({ where: { id: conversationId } });
    await expect(finishConversationRequest(request, [assistant()], a)).rejects.toMatchObject({ code: "CONVERSATION_STALE_WRITE" });
    expect(await a.chatConversation.findUnique({ where: { id: conversationId } })).toBeNull();
  });
  it("ownership checks reject another user on admission, cancel and finish", async () => {
    await expect(admitConversationRequest({ userId: "foreign", conversationId, requestId: "a", expectedRevision: 0, operation: "send", newMessage: user("a") }, b)).rejects.toMatchObject({ code: "CONVERSATION_NOT_FOUND" });
    const request = await send("a");
    expect(await cancelConversationRequest("foreign", conversationId, "a", b)).toBe(false);
    await expect(finishConversationRequest({ ...request, userId: "foreign" }, [assistant()], b)).rejects.toMatchObject({ code: "CONVERSATION_STALE_WRITE" });
  });
  it("concurrent send/regenerate has one winner", async () => {
    await a.chatConversation.update({ where: { id: conversationId }, data: { messages: JSON.stringify([user("u"), assistant()]) } });
    const result = await Promise.allSettled([regen("r", a), send("s", 0, b)]);
    expect(result.filter(r => r.status === "fulfilled")).toHaveLength(1);
  });
  it("concurrent regenerate has one winner", async () => {
    await a.chatConversation.update({ where: { id: conversationId }, data: { messages: JSON.stringify([user("u"), assistant()]) } });
    const result = await Promise.allSettled([regen("r1", a), regen("r2", b)]);
    expect(result.filter(r => r.status === "fulfilled")).toHaveLength(1);
  });
  it("regenerate cannot destroy a successful write receipt", async () => {
    const message = proposal();
    message.id = "answer";
    Object.assign(message.parts[0], { state: "output-available", output: { created: true, jobId: "saved" } });
    await a.chatConversation.update({ where: { id: conversationId }, data: { messages: JSON.stringify([user("u"), message]) } });
    await expect(regen("r")).rejects.toMatchObject({ code: "CONVERSATION_TURN_CONFLICT" });
    expect((await load()).messages).toContain("saved");
  });
  it("rejects regenerate on anything but the last assistant answer", async () => {
    await a.chatConversation.update({ where: { id: conversationId }, data: { messages: JSON.stringify([user("u1"), assistant("a1"), user("u2"), assistant("answer")]) } });
    await expect(admitConversationRequest({ userId, conversationId, requestId: "r", expectedRevision: 0, operation: "regenerate", targetMessageId: "a1" }, a)).rejects.toMatchObject({ code: "CONVERSATION_TURN_CONFLICT" });
    expect((await load()).messages).toContain("a1");
    await expect(admitConversationRequest({ userId, conversationId, requestId: "r", expectedRevision: 0, operation: "regenerate", targetMessageId: "u2" }, a)).rejects.toMatchObject({ code: "CONVERSATION_TURN_CONFLICT" });
  });
  it("regenerate after a stop re-answers the unanswered user tail", async () => {
    // A stopped turn persisted only the user message; the client still holds
    // its partial answer under an id the server never saw.
    await a.chatConversation.update({ where: { id: conversationId }, data: { messages: JSON.stringify([user("u1"), assistant("a1"), user("u2")]) } });
    const admitted = await admitConversationRequest({ userId, conversationId, requestId: "r", expectedRevision: 0, operation: "regenerate", targetMessageId: "partial-never-saved" }, a);
    expect(admitted.messages.map(m => m.id)).toEqual(["u1", "a1", "u2"]);
    expect((await load()).activeRequestId).toBe("r");
    await cancelConversationRequest(userId, conversationId, "r", a);
  });
  it("regenerate after a stop still refuses while an approval is pending", async () => {
    await a.chatConversation.update({ where: { id: conversationId }, data: { messages: JSON.stringify([proposal(), user("u")]) } });
    await expect(admitConversationRequest({ userId, conversationId, requestId: "r", expectedRevision: 0, operation: "regenerate", targetMessageId: "partial" }, a)).rejects.toMatchObject({ code: "CONVERSATION_TURN_CONFLICT" });
    await expect(admitConversationRequest({ userId, conversationId, requestId: "r", expectedRevision: 0, operation: "regenerate", targetMessageId: "u" }, a)).rejects.toMatchObject({ code: "CONVERSATION_TURN_CONFLICT" });
    expect((await load()).activeRequestId).toBeNull();
  });
  it("regenerate after a stop re-answers when the client targets the persisted user tail", async () => {
    // Measured path: stop leaves the user message as the durable tail, and the
    // stopped banner sends that user id. The new turn must not copy it.
    await a.chatConversation.update({ where: { id: conversationId }, data: { messages: JSON.stringify([user("u1"), assistant("a1"), user("u2")]) } });
    const admitted = await admitConversationRequest({ userId, conversationId, requestId: "r", expectedRevision: 0, operation: "regenerate", targetMessageId: "u2" }, a);
    expect(admitted.messages.map(m => m.id)).toEqual(["u1", "a1", "u2"]);
    expect(JSON.parse((await load()).messages).map((m: UIMessage) => m.id)).toEqual(["u1", "a1", "u2"]);
    expect((await load()).activeRequestId).toBe("r");
    await expect(admitConversationRequest({ userId, conversationId, requestId: "r2", expectedRevision: 1, operation: "regenerate", targetMessageId: "u2" }, b)).rejects.toMatchObject({ code: "CONVERSATION_TURN_CONFLICT" });
    expect((await load()).activeRequestId).toBe("r");
    expect(JSON.parse((await load()).messages).map((m: UIMessage) => m.id)).toEqual(["u1", "a1", "u2"]);
    await cancelConversationRequest(userId, conversationId, "r", a);
  });
  it("regenerate of an earlier user message stays refused when a later user is the tail", async () => {
    await a.chatConversation.update({ where: { id: conversationId }, data: { messages: JSON.stringify([user("u1"), assistant("a1"), user("u2")]) } });
    await expect(admitConversationRequest({ userId, conversationId, requestId: "r", expectedRevision: 0, operation: "regenerate", targetMessageId: "u1" }, a)).rejects.toMatchObject({ code: "CONVERSATION_TURN_CONFLICT" });
    expect((await load()).activeRequestId).toBeNull();
    expect(JSON.parse((await load()).messages).map((m: UIMessage) => m.id)).toEqual(["u1", "a1", "u2"]);
  });
  it("a turn that is still executing rejects regenerate of its user tail", async () => {
    await send("live");
    await expect(admitConversationRequest({ userId, conversationId, requestId: "r", expectedRevision: 1, operation: "regenerate", targetMessageId: "live" }, b)).rejects.toMatchObject({ code: "CONVERSATION_TURN_CONFLICT" });
    expect((await load()).activeRequestId).toBe("live");
    expect(JSON.parse((await load()).messages).map((m: UIMessage) => m.id)).toEqual(["live"]);
    await cancelConversationRequest(userId, conversationId, "live", a);
  });
  it("regenerate on a missing id is still refused when the tail is an answer", async () => {
    await a.chatConversation.update({ where: { id: conversationId }, data: { messages: JSON.stringify([user("u"), assistant()]) } });
    await expect(admitConversationRequest({ userId, conversationId, requestId: "r", expectedRevision: 0, operation: "regenerate", targetMessageId: "gone" }, a)).rejects.toMatchObject({ code: "CONVERSATION_TURN_CONFLICT" });
  });
  it("regenerate refuses to rerun while a pending approval exists anywhere in the transcript", async () => {
    await a.chatConversation.update({ where: { id: conversationId }, data: { messages: JSON.stringify([proposal(), user("u"), assistant()]) } });
    await expect(regen("r")).rejects.toMatchObject({ code: "CONVERSATION_TURN_CONFLICT" });
    expect((await load()).activeRequestId).toBeNull();
  });
  it("admits regenerate on the latest plain answer after an earlier saved write and drops only that answer", async () => {
    const saved = proposal();
    saved.id = "saved";
    Object.assign(saved.parts[0], { state: "output-available", output: { created: true, jobId: "kept" } });
    await a.chatConversation.update({ where: { id: conversationId }, data: { messages: JSON.stringify([user("u1"), saved, user("u2"), assistant()]) } });
    const admitted = await regen("r");
    expect(admitted.messages.map(m => m.id)).toEqual(["u1", "saved", "u2"]);
    expect((await load()).activeRequestId).toBe("r");
    expect((await load()).messages).toContain("kept");
    await cancelConversationRequest(userId, conversationId, "r", a);
  });
  it("admits regenerate on a read-only tool answer", async () => {
    const reads = { id: "answer", role: "assistant" as const, parts: [
      { type: "tool-list_jobs", toolCallId: "l1", state: "output-available", input: {}, output: { status: "ok", jobs: [] } },
      { type: "text", text: "You have no jobs." },
    ] };
    await a.chatConversation.update({ where: { id: conversationId }, data: { messages: JSON.stringify([user("u"), reads]) } });
    const admitted = await regen("r");
    expect(admitted.messages.map(m => m.id)).toEqual(["u"]);
    await cancelConversationRequest(userId, conversationId, "r", a);
  });
  it("rejects send while an unresolved proposal exists", async () => {
    await a.chatConversation.update({ where: { id: conversationId }, data: { messages: JSON.stringify([proposal()]) } });
    await expect(send("a")).rejects.toMatchObject({ code: "CONVERSATION_TURN_CONFLICT" });
  });
  it("only one concurrent approval admits and DB supplies the approved arguments", async () => {
    await a.chatConversation.update({ where: { id: conversationId }, data: { messages: JSON.stringify([proposal()]) } });
    const result = await Promise.allSettled([approve("a", a), approve("b", b)]);
    expect(result.filter(r => r.status === "fulfilled")).toHaveLength(1);
    const winner = (result.find(r => r.status === "fulfilled") as PromiseFulfilledResult<ConversationRequest>).value;
    expect(winner.messages[0].parts[0]).toMatchObject({ input: { company: "Acme", jobTitle: "Engineer" }, approval: { approved: true }, state: "approval-responded" });
  });
  it("a wrong approval identity has no mutation", async () => {
    await a.chatConversation.update({ where: { id: conversationId }, data: { messages: JSON.stringify([proposal()]) } });
    await expect(admitConversationRequest({ userId, conversationId, requestId: "a", expectedRevision: 0, operation: "approval", approvalId: "tampered", decision: true }, a)).rejects.toMatchObject({ code: "CONVERSATION_TURN_CONFLICT" });
    expect((await load()).revision).toBe(0);
  });
  it("approval decision is durable at admission and survives abort", async () => {
    await a.chatConversation.update({ where: { id: conversationId }, data: { messages: JSON.stringify([proposal()]) } });
    await approve("a");
    await cancelConversationRequest(userId, conversationId, "a", b);
    expect((await load()).messages).toContain('"approved":true');
    await expect(approve("again", b)).rejects.toMatchObject({ code: "CONVERSATION_STALE_WRITE" });
  });
  it("admits a selected proposal without resolving another pending proposal", async () => {
    const message = proposal();
    message.parts.push({ ...message.parts[0], toolCallId: "second-call", approval: { id: "second-approval" } } as UIMessage["parts"][number]);
    await a.chatConversation.update({ where: { id: conversationId }, data: { messages: JSON.stringify([message]) } });
    const admitted = await approve("a");
    expect(admitted.approvalToolCallId).toBe("call");
    expect(admitted.messages[0].parts[1]).toMatchObject({ state: "approval-requested", approval: { id: "second-approval" } });
  });
  it("a repeated terminal tool call reuses its durable receipt without another mutation", async () => {
    const request = await send("a");
    const output = await checkpoint(request);
    const replay = await checkpoint(request, b);
    expect(replay).toEqual(output);
    expect(await a.company.count({ where: { value: `acme-${conversationId}` } })).toBe(1);
  });
  it("rolls back the canonical opportunity, JD, execution key and company when receipt persistence fails", async () => {
    const { activateFreshAbNative, AB_ROLLOUT_SCOPE_ENV, AB_RUNTIME_FEATURE_ENV } = await import("@/lib/career");
    const { createAgentOpportunityInTransaction } = await import("@/lib/career/createAgentOpportunity");
    vi.stubEnv(AB_RUNTIME_FEATURE_ENV, "true");
    vi.stubEnv(AB_ROLLOUT_SCOPE_ENV, "full");
    await activateFreshAbNative(a);
    const request = await send("canonical");
    request.responseMessageId = "answer";
    const input = { company: "Rollback Company", jobTitle: "Engineer", jobDescription: "An unabridged job description for transactional rollback", toolCallId: "canonical-call" };
    await a.$executeRawUnsafe(`CREATE TRIGGER fail_canonical BEFORE UPDATE OF messages ON ChatConversation WHEN NEW.id = '${conversationId}' BEGIN SELECT RAISE(ABORT, 'checkpoint failure'); END`);
    try {
      await expect(checkpointConversationTool(request, { toolName: "add_job", toolCallId: "canonical-call", input }, tx => createAgentOpportunityInTransaction(tx, input, userId), a)).rejects.toMatchObject({ code: "CONVERSATION_PERSISTENCE_FAILED" });
      expect(await b.jobOpportunity.count()).toBe(0);
      expect(await b.jobDescriptionVersion.count()).toBe(0);
      expect(await b.company.count({ where: { label: input.company } })).toBe(0);
      expect((await load()).revision).toBe(1);
    } finally {
      await a.$executeRawUnsafe("DROP TRIGGER fail_canonical");
      vi.unstubAllEnvs();
    }
  });
  it("canonical tool success survives continuation failure and its execution key prevents duplicate creation", async () => {
    const { AB_ROLLOUT_SCOPE_ENV, AB_RUNTIME_FEATURE_ENV } = await import("@/lib/career");
    const { createAgentOpportunityInTransaction } = await import("@/lib/career/createAgentOpportunity");
    vi.stubEnv(AB_RUNTIME_FEATURE_ENV, "true");
    vi.stubEnv(AB_ROLLOUT_SCOPE_ENV, "full");
    try {
      const request = await send("canonical");
      request.responseMessageId = "answer";
      const input = { company: "Saved Company", jobTitle: "Engineer", jobDescription: "A durable and complete job description", toolCallId: "saved-call" };
      const output = await checkpointConversationTool(request, { toolName: "add_job", toolCallId: "saved-call", input }, tx => createAgentOpportunityInTransaction(tx, input, userId), a);
      await cancelConversationRequest(userId, conversationId, request.requestId, b);
      expect((await load()).messages).toContain(output.jobOpportunityId);
      expect(await b.jobDescriptionVersion.count()).toBe(1);
      const replay = await b.$transaction(tx => createAgentOpportunityInTransaction(tx, input, userId));
      expect(replay).toMatchObject({ jobOpportunityId: output.jobOpportunityId, replayed: true });
      expect(await b.jobOpportunity.count()).toBe(1);
    } finally { vi.unstubAllEnvs(); }
  });
  describe("Step-4 1B native image admission", () => {
    const PNG =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const PNG_BYTES = 70; // decoded length of the 1x1 PNG above
    const imageMessage = (id: string, overrides: Record<string, unknown> = {}): UIMessage => ({
      id,
      role: "user",
      parts: [
        { type: "text", text: id },
        {
          type: "data-image",
          data: {
            id: `img-${id}`,
            name: `${id}.png`,
            mediaType: "image/png",
            size: PNG_BYTES,
            dataUrl: PNG,
            ...overrides,
          },
        } as never,
      ],
    });
    const sendImage = (message: UIMessage, expectedRevision = 0) =>
      admitConversationRequest(
        { userId, conversationId, requestId: message.id, expectedRevision, operation: "send", newMessage: message },
        a,
      );

    it("admits a valid image on a native conversation: bytes reach nativeImages, persisted parts keep metadata only", async () => {
      await a.chatConversation.update({
        where: { id: conversationId },
        data: { executionPath: "NATIVE_CODEX_V1" },
      });
      const admitted = await sendImage(imageMessage("img-ok"));
      expect(admitted.nativeImages).toEqual([{ type: "image", url: PNG }]);
      const persisted = JSON.parse((await load()).messages) as UIMessage[];
      const part = persisted.at(-1)?.parts.find(p => p.type === "data-image") as
        | { data: Record<string, unknown> }
        | undefined;
      expect(part?.data).toMatchObject({ name: "img-ok.png", mediaType: "image/png", size: PNG_BYTES });
      expect(part?.data).not.toHaveProperty("dataUrl");
      expect((await load()).messages).not.toContain("base64");
      await cancelConversationRequest(userId, conversationId, "img-ok", a);
    });

    it("admits valid images on non-native conversations too, while failing closed on disguised bytes and the per-message cap", async () => {
      // Non-native (BYOK / Managed / Devin / App-Orchestrated) conversations
      // admit valid images into mediaAttachments and strip persisted bytes.
      const admitted = await sendImage(imageMessage("img-legacy"));
      expect(admitted.mediaAttachments).toHaveLength(1);
      expect(admitted.mediaAttachments?.[0]).toMatchObject({
        type: "image",
        mediaType: "image/png",
        dataUrl: PNG,
      });
      expect((await load()).messages).not.toContain("base64");
      await cancelConversationRequest(userId, conversationId, "img-legacy", a);
      await a.chatConversation.update({
        where: { id: conversationId },
        data: { messages: "[]", revision: 0, executionPath: "NATIVE_CODEX_V1" },
      });
      // PNG-declared bytes that are not a PNG (magic sniff disagrees).
      await expect(
        sendImage(imageMessage("img-fake", { dataUrl: "data:image/png;base64,bm90LWFuLWltYWdl" })),
      ).rejects.toMatchObject({ code: "NATIVE_IMAGE_INPUT_INVALID" });
      // Five images exceed the per-message cap.
      const tooMany: UIMessage = {
        id: "img-many",
        role: "user",
        parts: Array.from({ length: 5 }, (_, i) => ({
          type: "data-image",
          data: { id: `m${i}`, name: `m${i}.png`, mediaType: "image/png", size: PNG_BYTES, dataUrl: PNG },
        })) as never,
      };
      await expect(sendImage(tooMany)).rejects.toMatchObject({ code: "NATIVE_IMAGE_INPUT_INVALID" });
      expect((await load()).messages).toBe("[]");
    });

    it("enforces the per-conversation 20MB ceiling over persisted metadata", async () => {
      const persistedWith = (bytes: number) =>
        a.chatConversation.update({
          where: { id: conversationId },
          data: {
            executionPath: "NATIVE_CODEX_V1",
            messages: JSON.stringify([
              {
                id: "earlier",
                role: "user",
                parts: [
                  {
                    type: "data-image",
                    data: { id: "e1", name: "e.png", mediaType: "image/png", size: bytes },
                  },
                ],
              },
            ]),
          },
        });

      // 19MB persisted + a valid 68B image is under the cap → admitted.
      await persistedWith(19 * 1024 * 1024);
      const admitted = await sendImage(imageMessage("img-fits"));
      expect(admitted.nativeImages).toHaveLength(1);
      await cancelConversationRequest(userId, conversationId, "img-fits", a);

      // Persisted exactly 1B under the cap → the same valid image now
      // pushes the conversation over, so the only failing gate is the
      // cumulative ceiling itself.
      await persistedWith(20 * 1024 * 1024 - PNG_BYTES + 1);
      await expect(
        sendImage(imageMessage("img-over"), (await load()).revision),
      ).rejects.toMatchObject({
        code: "NATIVE_IMAGE_INPUT_INVALID",
      });
    });

    it("admits transient wire attachments on regenerate when the latest user turn has media, and rejects smuggling on text-only turns", async () => {
      // Seed an image turn + assistant reply (metadata-only persisted).
      const sent = await sendImage(imageMessage("img-regen"));
      await finishConversationRequest(
        sent,
        [...sent.messages, { id: "a-regen", role: "assistant", parts: [{ type: "text", text: "old" }] }],
        a,
      );
      const rev = (await load()).revision;
      const regen = await admitConversationRequest(
        {
          userId,
          conversationId,
          requestId: "req-regen-img",
          expectedRevision: rev,
          operation: "regenerate",
          targetMessageId: "a-regen",
          attachments: [{ type: "image", mediaType: "image/png", dataUrl: PNG, name: "img-regen.png" }],
        },
        a,
      );
      expect(regen.mediaAttachments).toHaveLength(1);
      expect(regen.mediaAttachments?.[0]).toMatchObject({ type: "image", mediaType: "image/png", dataUrl: PNG });
      expect((await load()).messages).not.toContain("base64");
      await cancelConversationRequest(userId, conversationId, "req-regen-img", a);

      // Smuggling attachments onto a text-only turn must fail closed.
      await a.chatConversation.update({
        where: { id: conversationId },
        data: {
          revision: 0,
          messages: JSON.stringify([
            { id: "u-text", role: "user", parts: [{ type: "text", text: "plain" }] },
            { id: "a-text", role: "assistant", parts: [{ type: "text", text: "reply" }] },
          ]),
        },
      });
      await expect(
        admitConversationRequest(
          {
            userId,
            conversationId,
            requestId: "req-smuggle",
            expectedRevision: 0,
            operation: "regenerate",
            targetMessageId: "a-text",
            attachments: [{ type: "image", mediaType: "image/png", dataUrl: PNG, name: "smuggle.png" }],
          },
          a,
        ),
      ).rejects.toMatchObject({ code: "NATIVE_IMAGE_INPUT_INVALID" });
    });
  });
});
