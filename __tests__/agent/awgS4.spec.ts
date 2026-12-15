// @vitest-environment node
import type { UIMessage } from "ai";
import { buildAgentTools } from "@/lib/agent/tools";
import { AddJobToolSchema } from "@/models/agent.schema";
import { beforeWriteVerify, createWriteGroundingState } from "@/lib/agent/beforeWriteVerify";

import db from "@/lib/db";
import { seedAccount } from "../helpers/backupTestDb";
import { AB_RUNTIME_FEATURE_ENV, AB_ROLLOUT_SCOPE_ENV, activateFreshAbNative } from "@/lib/career";
import { mintNativeBusinessTicket, resetNativeBusinessTickets, executeNativeBusinessToolCall } from "@/lib/agent/nativeBusinessMcp.server";
import { finishConversationRequest } from "@/lib/agent/conversationRequest";
import { harnessRunnerTick } from "@/lib/harness/runner";
import { decideOperationProposal, getOperationProposal } from "@/lib/agent/operationProposal";

const ctx = await vi.hoisted(async () => {
  const h = await import('../helpers/backupTestDb');
  const d = h.makeTestDbUrl();
  h.pushSchema(d.url);
  return d;
});

vi.mock('@/lib/db', async () => {
  const { PrismaClient } = await import('@prisma/client');
  return { default: new PrismaClient({ datasources: { db: { url: ctx.url } } }) };
});

let userId: string;
beforeAll(async () => {
  vi.stubEnv(AB_RUNTIME_FEATURE_ENV, 'true');
  vi.stubEnv(AB_ROLLOUT_SCOPE_ENV, 'full');
  userId = await seedAccount(db, 'awg-s4@vocatrya.test');
  await activateFreshAbNative(db);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await db.$disconnect();
});
beforeEach(() => resetNativeBusinessTickets());

const job = { company: "Acme", jobTitle: "Product intern" };
const anchors = { jobDescriptionStart: "Responsibilities", jobDescriptionEnd: "Requirements" };
const description = "Responsibilities: product research. Requirements: four days per week.";
const image = { type: "data-image", data: { name: "jd.png", id: "one", mediaType: "image/png", size: 10 } };
function message(...parts: unknown[]) {
  return { id: "user", role: "user", parts } as UIMessage;
}
function verifier(messages: UIMessage[] = [], pastedText?: string) {
  const runtimeState = createWriteGroundingState();
  return (fields: Record<string, unknown>) => beforeWriteVerify({
    userId: "test", toolName: "add_job", messages, pastedText, runtimeState, input: { ...job, ...fields },
  });
}

describe("AWG-S4 add_job retries", () => {
  it("rejects missing or mismatched evidence, without auto-filling a unique but irrelevant quote", async () => {
    const verify = verifier([message({ type: "text", text: "总部上海，工作地点北京" })]);
    expect(await verify({ location: "上海" })).toMatchObject({ ok: false, validationError: expect.stringContaining("is missing") });
    expect(await verify({ location: "北京", fieldEvidence: { location: "北京市" } }))
      .toMatchObject({ ok: false, validationError: expect.stringContaining("does not match") });
    expect(await verify({})).toMatchObject({ ok: false, validationError: expect.stringContaining("location") });
    expect(await verify({ location: "北京", fieldEvidence: { location: "工作地点北京" } })).toMatchObject({ ok: true });
  });

  it("retains the description across a title correction, isolating other jobs and turns", async () => {
    const verify = verifier();
    const failure = await verify(anchors);
    if (failure.ok) throw new Error("unmatched span accepted");
    const retryId = failure.validationError.match(/retryId=([a-f0-9-]+)/)?.[1];
    expect(retryId).toBeTruthy();
    expect(await verify({ jobTitle: "Designer" })).toMatchObject({ ok: true });
    expect(await verify({ retryId, jobTitle: "Product" })).toMatchObject({ ok: false });
    expect(await verify({ jobTitle: "Product", jobDescription: "N/A" })).toMatchObject({ ok: false });
    expect(await verifier()({})).toMatchObject({ ok: true });
    expect(await verifier()({ retryId })).toMatchObject({ ok: false });
    expect(await verify({ retryId, jobTitle: "Product", jobDescription: description }))
      .toMatchObject({ ok: true, input: { jobDescription: description } });
  });

  it("checks current attachments only and keeps explicit quick adds and effective pasted text", async () => {
    const verify = verifier([message(image)]);
    expect(await verify({})).toMatchObject({ ok: false });
    expect(await verify({ reviewedAbsent: ["jobDescription"] })).toMatchObject({ ok: true, input: job });
    expect(await verifier([message(image), message({ type: "text", text: "add Acme" })])({})).toMatchObject({ ok: true });
    const paste = { type: "data-paste", data: { text: description.repeat(4) } };
    expect(await verifier([message(paste)])({})).toMatchObject({ ok: false });
    expect(await verifier([message(paste)], paste.data.text)({})).toMatchObject({ ok: true });
    expect(await verify({ location: "上海", fieldEvidence: { location: "上海" }, reviewedAbsent: ["location"] }))
      .toMatchObject({ ok: false });
  });

  it("returns an API validation receipt before approval, preserving the correction across calls", async () => {
    const tools = buildAgentTools({
      userId: "test", permissionMode: "ask", canonicalJobs: true,
      messages: [message(image)], model: {} as never, provider: "test", modelName: "test", writer: {} as never,
    });
    const tool = tools.add_job as unknown as {
      needsApproval(input: unknown, options: unknown): Promise<boolean>;
      execute(input: unknown, options: unknown): Promise<{ validationError: string }>;
    };
    const bad = { ...job, ...anchors };
    const options = { toolCallId: "s4-anchors", messages: [] };
    expect(await tool.needsApproval(bad, options)).toBe(false);
    const error = await tool.execute(bad, options);
    expect(error.validationError).toContain("transcribe");
    expect(await tool.needsApproval(job, { toolCallId: "s4-drop" })).toBe(false);
    const retryId = error.validationError.split("retryId=")[1];
    const fixed = AddJobToolSchema.parse({ ...job, retryId, jobDescription: description });
    expect(await tool.needsApproval(fixed, { toolCallId: "s4-fixed" })).toBe(true);
  });
  it("saves exactly one corrected API job when duplicate retries arrive together", async () => {
    const tools = buildAgentTools({
      userId, permissionMode: "rules", canonicalJobs: true, messages: [message(image)],
      model: {} as never, provider: "test", modelName: "test", writer: {} as never,
    });
    const tool = tools.add_job as unknown as {
      execute(input: unknown, options: unknown): Promise<{ created: boolean; jobId?: string; validationError?: string }>;
    };
    const call = (args: unknown) => tool.execute(args, { toolCallId: crypto.randomUUID(), messages: [] });
    const initial = await call({ ...job, ...anchors });
    expect(initial.created).toBe(false);
    const corrected = { ...job, retryId: initial.validationError?.split("retryId=")[1], jobDescription: description };
    const before = await db.jobOpportunity.count({ where: { userId } });
    const results = await Promise.all([call(corrected), call(corrected)]);
    const saved = results.filter(r => r.created);
    expect(saved).toHaveLength(1);
    expect(await db.jobOpportunity.count({ where: { userId } })).toBe(before + 1);
    const stored = await db.jobDescriptionVersion.findFirst({ where: { jobOpportunityId: saved[0].jobId } });
    expect(stored?.rawContent).toBe(description);
  });

  it.each(['approve', 'reject', 'direct'] as const)('preserves screenshot details for %s', async (decision) => {
    const permissionMode = decision === 'direct' ? 'rules' : 'ask';
    const requestId = crypto.randomUUID();
    const images = ['a', 'b'].map(id => ({
      type: 'data-image', data: { id, name: id + '.png', mediaType: 'image/png', size: 42 },
    }));
    const conversation = await db.chatConversation.create({
      data: {
        userId, executionPath: 'NATIVE_CODEX_V1', agentRole: 'pilot', activeRequestId: requestId,
        activeRequestExpiresAt: new Date(Date.now() + 60_000),
        context: JSON.stringify({ version: 1, items: [], permissionMode }),
        messages: JSON.stringify([{ id: 's4', role: 'user', parts: [
        { type: 'text', text: '添加产品实习生 上海 4天/周 6个月 本科' }, ...images,
      ] }]) },
    });
    const ticket = mintNativeBusinessTicket({
      userId, conversationId: conversation.id, requestId, agentRole: 'pilot',
      allowedTools: ['add_job'], permissionMode, canonicalJobs: true,
    });
    const call = (args: unknown) => executeNativeBusinessToolCall({ record: ticket, name: 'add_job', args, db });
    const count = () => db.jobOpportunity.count({ where: { userId } });
    const before = await count();
    const job = { company: '示例科技', jobTitle: '产品实习生', location: '上海' };
    expect(await call(job)).toMatchObject({ ok: false, error: expect.stringContaining('fieldEvidence.location') });
    const grounded = { ...job, fieldEvidence: { location: '上海' } };
    const span = await call({ ...grounded, jobDescriptionStart: '岗位职责', jobDescriptionEnd: '任职要求' });
    if (span.ok) throw new Error('invalid span accepted');
    expect(span.error).toContain('transcribe');
    const retryId = span.error.split('retryId=')[1];
    expect(await call(grounded)).toMatchObject({ ok: false, error: expect.stringContaining('jobDescription') });
    expect(ticket.mintedProposalIds.size).toBe(0);
    expect(await count()).toBe(before);
    const jobDescription = '岗位职责：产品调研。任职要求：每周4天，6个月，本科。';
    const corrected = { ...grounded, retryId, jobDescription };
    const result = await call(corrected);
    if (!result.ok) throw new Error(result.error);
    const receipt = JSON.parse(result.content[0].text);
    expect(await call(corrected)).toMatchObject({ ok: false, error: expect.stringContaining('already submitted') });
    if (decision !== "direct") {
      expect(receipt.status).toBe('approval_required');
      expect(await count()).toBe(before);
      const proposal = await getOperationProposal(db, { userId, proposalId: receipt.proposalId });
      expect(proposal?.input).toMatchObject({ ...job, jobDescription });
      expect(proposal?.input).not.toHaveProperty('retryId');
      expect(proposal?.input).not.toHaveProperty('fieldEvidence');
      expect(ticket.mintedProposalIds.size).toBe(1);
      await finishConversationRequest({
        operation: 'send', userId, conversationId: conversation.id, requestId,
        revision: conversation.revision, messages: [], responseMessageId: 's4-response', released: false, wrote: false,
      }, [
        message(...images),
        { id: 's4-response', role: 'assistant', parts: [{ type: 'text', text: 'Waiting for approval.' }] },
      ], db);
      const outcome = await decideOperationProposal(db, { userId, proposalId: receipt.proposalId, decision });
      if (decision === 'reject') {
        expect(outcome.state).toBe('rejected');
        expect(await count()).toBe(before);
        return;
      }
      expect(outcome.state).toBe('approved');
      await harnessRunnerTick(db);
      expect(await count()).toBe(before + 1);
      const stored = await db.jobDescriptionVersion.findMany({ where: { rawContent: jobDescription } });
      expect(stored).toHaveLength(1);
    } else {
      expect(receipt.created).toBe(true);
      expect(await count()).toBe(before + 1);
      const saved = await db.jobDescriptionVersion.findFirst({ where: { jobOpportunityId: receipt.jobId } });
      expect(saved?.rawContent).toBe(jobDescription);
    }
  });

});
