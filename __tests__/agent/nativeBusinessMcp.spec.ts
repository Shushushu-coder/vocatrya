// @vitest-environment node
import { randomUUID } from 'node:crypto';
import type { LanguageModel } from 'ai';
import { seedAccount } from '../helpers/backupTestDb';
import {
  mintNativeBusinessTicket,
  resolveNativeBusinessTicket,
  revokeNativeBusinessTicket,
  resetNativeBusinessTickets,
  nativeBusinessAllowedTools,
  executeNativeBusinessToolCall,
  findNativeBusinessTool,
  NATIVE_BUSINESS_MCP_TOKEN_ENV,
  NATIVE_BUSINESS_TOOL_COUNT,
  NATIVE_BUSINESS_TOOLS_MAX,
} from '@/lib/agent/nativeBusinessMcp.server';
import { normalizeNativeToolEvent } from '@/lib/agent/nativeSession.server';
import {
  decideOperationProposal,
  getOperationProposal,
} from '@/lib/agent/operationProposal';
import { finishConversationRequest, type ConversationRequest } from '@/lib/agent/conversationRequest';
import { parseConversationContext } from '@/lib/agent/conversationContext';
import { previewTaskWrite } from '@/lib/agent/writeDiffPreview.server';
import { harnessRunnerTick } from '@/lib/harness/runner';
import { NOTION_TOOL, NOTION_REMOTE } from '@/lib/extensions/notion/constants';
import { FEISHU_CAPABILITY, FEISHU_TOOL } from '@/lib/extensions/feishu/constants';
import db from '@/lib/db';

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
  userId = await seedAccount(db, 'native-mcp@vocatrya.test');
});
afterAll(async () => {
  await db.$disconnect();
});
beforeEach(() => resetNativeBusinessTickets());

const CONV = 'conv-mcp-1';
const REQ = 'req-mcp-1';

const mint = (
  allowedTools = ['list_jobs', 'get_job', 'get_resume', 'today_plan_read'],
  overrides: Partial<Parameters<typeof mintNativeBusinessTicket>[0]> = {},
) =>
  mintNativeBusinessTicket({
    userId,
    conversationId: CONV,
    requestId: REQ,
    allowedTools,
    ...overrides,
  });

// Minimal mock DB for pure isolation tests that do not need real conversation rows.
const ownedDb = {
  chatConversation: {
    findFirst: async ({ where }: { where: Record<string, unknown> }) =>
      where.userId === userId && where.id === CONV && where.activeRequestId === REQ
        ? { id: CONV }
        : null,
  },
};

async function createOwnedConversation(opts: {
  agentRole?: string | null;
  permissionMode?: 'ask' | 'rules' | 'full';
} = {}) {
  const reqId = `req-${randomUUID()}`;
  const row = await db.chatConversation.create({
    data: {
      userId,
      executionPath: 'NATIVE_CODEX_V1',
      agentRole: opts.agentRole ?? null,
      context: JSON.stringify({
        version: 1,
        items: [],
        permissionMode: opts.permissionMode ?? 'ask',
      }),
      messages: '[]',
      activeRequestId: reqId,
      activeRequestExpiresAt: new Date(Date.now() + 60_000),
    },
  });
  return { conversation: row, requestId: reqId };
}

async function createLegacyJobForNativeListTest(input: {
  label: string;
  company: string;
  statusValue: string;
  createdAt: Date;
}) {
  const status = await db.jobStatus.findFirstOrThrow({ where: { value: input.statusValue } });
  const title = await db.jobTitle.create({
    data: {
      label: input.label,
      value: `${input.label}-${randomUUID()}`,
      createdBy: userId,
    },
  });
  const company = await db.company.create({
    data: {
      label: input.company,
      value: `${input.company}-${randomUUID()}`,
      createdBy: userId,
    },
  });
  return db.job.create({
    data: {
      userId,
      description: `${input.label} description`,
      jobType: 'FT',
      createdAt: input.createdAt,
      statusId: status.id,
      jobTitleId: title.id,
      companyId: company.id,
    },
  });
}

function makeStubReviewModel(text: string): LanguageModel {
  return {
    specificationVersion: 'v2',
    provider: 'test',
    modelId: 'stub-review',
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error('unexpected doGenerate');
    },
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: 'text-start', id: 't1' });
          controller.enqueue({ type: 'text-delta', id: 't1', delta: text });
          controller.enqueue({ type: 'text-end', id: 't1' });
          controller.enqueue({
            type: 'finish',
            finishReason: 'stop',
            usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          });
          controller.close();
        },
      }),
    }),
  } as unknown as LanguageModel;
}

describe('ticket lifecycle, allowlist & fail-closed isolation', () => {
  it('mints, resolves and revokes a per-turn bearer ticket binding permissionMode, role & turnKey', () => {
    const record = mintNativeBusinessTicket({
      userId,
      conversationId: 'c1',
      requestId: 'r1',
      allowedTools: ['list_jobs', 'add_job', 'read_webpage', 'exec', 'generate_cover_letter'],
      permissionMode: 'rules',
      agentRole: 'pilot',
      turnKey: 'u-turn-1',
    });
    expect(record.token.startsWith('nbt_')).toBe(true);
    // Non-bridge tools (exec, generate_cover_letter) are stripped at mint
    // time; read_webpage rides the bridge since Step-4 1B.
    expect(record.allowedTools).toEqual(['list_jobs', 'add_job', 'read_webpage']);
    expect(resolveNativeBusinessTicket(record.token)).toMatchObject({
      userId,
      conversationId: 'c1',
      requestId: 'r1',
      permissionMode: 'rules',
      agentRole: 'pilot',
      turnKey: 'u-turn-1',
    });
    revokeNativeBusinessTicket(record.token);
    expect(resolveNativeBusinessTicket(record.token)).toBeNull();
    expect(resolveNativeBusinessTicket('nbt_forged')).toBeNull();
  });

  it('defaults permissionMode to ask and enforces role ceiling at mint time', () => {
    const reflectTicket = mintNativeBusinessTicket({
      userId,
      conversationId: 'c-reflect',
      requestId: 'r-reflect',
      agentRole: 'reflect',
      allowedTools: ['list_jobs', 'today_plan', 'add_job', 'review_resume', 'notion_create_page'],
    });
    expect(reflectTicket.permissionMode).toBe('ask');
    expect(reflectTicket.allowedTools).toEqual(['list_jobs']);
  });

  it('expires tickets past the turn window', () => {
    const record = mintNativeBusinessTicket({
      userId,
      conversationId: 'c',
      requestId: 'r',
      allowedTools: ['list_jobs'],
      now: 1000,
    });
    expect(resolveNativeBusinessTicket(record.token, { now: 1000 + 60_000 })).not.toBeNull();
    expect(resolveNativeBusinessTicket(record.token, { now: 1000 + 141_000 })).toBeNull();
  });

  it('allowlist dynamically reuses effectiveAgentToolNames across roles and integrations', () => {
    // General assistant (null role): core reads + core writes + connected integration tools.
    expect(nativeBusinessAllowedTools({})).toEqual([
      'add_job',
      'get_job',
      'get_resume',
      'interview_write',
      'list_interviews',
      'list_jobs',
      'load_skill',
      'load_tool_group',
      'match_job',
      'query_workspace_sql',
      'read_webpage',
      'review_resume',
      'search_past_conversations',
      'today_plan',
      'today_plan_read',
    ]);
    const withIntegrations = nativeBusinessAllowedTools({
      agentRole: 'pilot',
      notionTools: [NOTION_TOOL.search, NOTION_TOOL.read, NOTION_TOOL.createPage, NOTION_TOOL.deletePages],
      feishuTools: [FEISHU_TOOL.searchDocs, FEISHU_TOOL.createDoc],
      unlockedToolGroups: ['questions', 'workspace_admin', 'resume_profile', 'notion', 'feishu'],
    });
    expect(withIntegrations).toContain('add_job');
    expect(withIntegrations).toContain('list_questions');
    expect(withIntegrations).toContain('query_workspace_sql');
    expect(withIntegrations).toContain('questions_write');
    expect(withIntegrations).toContain('update_job');
    expect(withIntegrations).toContain('update_application_status');
    expect(withIntegrations).toContain('today_plan');
    expect(withIntegrations).toContain('list_interviews');
    expect(withIntegrations).toContain('interview_write');
    expect(withIntegrations).toContain(NOTION_TOOL.createPage);
    expect(withIntegrations).toContain(NOTION_TOOL.deletePages);
    expect(withIntegrations).toContain(FEISHU_TOOL.createDoc);
    expect(withIntegrations).not.toContain('review_resume');
    expect(withIntegrations).not.toContain('match_job');
    expect(withIntegrations).toContain('read_webpage');

    const insight = nativeBusinessAllowedTools({
      agentRole: 'insight',
      notionTools: [NOTION_TOOL.search, NOTION_TOOL.createPage],
      unlockedToolGroups: ['questions', 'workspace_admin', 'resume_profile', 'notion'],
    });
    expect(insight).toContain('review_resume');
    expect(insight).toContain('match_job');
    expect(insight).toContain('today_plan_read');
    expect(insight).toContain('list_questions');
    expect(insight).toContain('query_workspace_sql');
    expect(insight).not.toContain('questions_write');
    expect(insight).not.toContain('today_plan');
    expect(insight).not.toContain('add_job');
    expect(insight).not.toContain(NOTION_TOOL.createPage);
    expect(NATIVE_BUSINESS_TOOL_COUNT).toBeLessThanOrEqual(NATIVE_BUSINESS_TOOLS_MAX);
    // 46 pre-S3 tools + list_decks + get_deck + deck_write (DECK-STUDIO-S3).
    expect(NATIVE_BUSINESS_TOOL_COUNT).toBe(49);
  });

  it('tools/call runs an owned core read and returns bounded text', async () => {
    const ticket = mint();
    const result = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'list_jobs',
      args: {},
      db: ownedDb as never,
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.content[0].text).toContain('status');
  });

  it('creates a non-blocking durable proposal for task_write without writing the task', async () => {
    const { conversation, requestId } = await createOwnedConversation({ agentRole: 'pilot' });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      allowedTools: ['task_write'],
      unlockableTools: ['task_write'],
      unlockedToolGroups: ['workspace_admin'],
      agentRole: 'pilot',
    });
    const before = await db.task.count({ where: { userId } });
    const result = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'task_write',
      args: { action: 'create', title: 'Native follow-up', priority: 7 },
      db: db as never,
    });
    if (!result.ok) throw new Error(result.error);
    expect(result).toMatchObject({ ok: true });
    const payload = JSON.parse(result.content[0].text) as { status?: string; proposalId?: string; tool?: string };
    expect(payload).toMatchObject({ status: 'approval_required', tool: 'task_write' });
    expect(await db.task.count({ where: { userId } })).toBe(before);
    const proposal = await getOperationProposal(db, { userId, proposalId: payload.proposalId! });
    expect(proposal).toMatchObject({ conversationId: conversation.id, toolName: 'task_write', status: 'PROPOSED' });
    expect(proposal?.input).toMatchObject({ action: 'create', title: 'Native follow-up', priority: 7 });
  });

  it('task_write update strips unchanged fields, exposes fieldDiffs, and skips an all-no-op proposal', async () => {
    const { conversation, requestId } = await createOwnedConversation({ agentRole: 'pilot' });
    const task = await db.task.create({
      data: { userId, title: `Native noop ${randomUUID()}`, status: 'in-progress' },
    });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      allowedTools: ['task_write', 'list_tasks'],
      unlockableTools: ['task_write', 'list_tasks'],
      unlockedToolGroups: ['workspace_admin'],
      agentRole: 'pilot',
    });

    // AWG-S3: updates of a non-empty existing row are legal after the bridge
    // has actually read that row in this session; a never-observed blind write
    // is intentionally CAS-blocked instead of producing an approval card.
    const read = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'list_tasks',
      args: { query: task.title },
      db: db as never,
    });
    expect(read.ok).toBe(true);

    const changed = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'task_write',
      args: { action: 'update', taskId: task.id, title: 'Native changed title', status: 'in-progress' },
      db: db as never,
    });
    expect(changed.ok).toBe(true);
    if (!changed.ok) return;
    const receipt = JSON.parse(changed.content[0].text) as { status?: string; proposalId?: string };
    expect(receipt.status).toBe('approval_required');
    const proposal = await getOperationProposal(db, { userId, proposalId: receipt.proposalId! });
    expect(proposal?.input).toMatchObject({
      action: 'update',
      taskId: task.id,
      title: 'Native changed title',
    });
    expect(proposal?.input).not.toHaveProperty('status');
    expect(proposal?.fieldDiffs).toEqual([
      expect.objectContaining({ field: 'title', before: task.title, after: 'Native changed title' }),
    ]);

    const noop = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'task_write',
      args: { action: 'update', taskId: task.id, title: task.title, status: 'in-progress' },
      db: db as never,
    });
    expect(noop.ok).toBe(true);
    if (!noop.ok) return;
    expect(JSON.parse(noop.content[0].text)).toMatchObject({
      status: 'ok',
      updated: true,
      noChanges: true,
      changedFields: [],
    });
    expect(await db.agentOperationProposal.count({ where: { userId, toolName: 'task_write', inputJson: { contains: task.id } } })).toBe(1);

    const approved = await decideOperationProposal(db, {
      userId,
      proposalId: receipt.proposalId!,
      decision: 'approve',
      editedInput: { action: 'update', taskId: task.id, title: 'User corrected title' },
    });
    expect(approved.state).toBe('approved');
    const editedDto = await getOperationProposal(db, { userId, proposalId: receipt.proposalId! });
    expect(editedDto?.input).toMatchObject({ title: 'User corrected title' });
    expect(editedDto?.proposedInput).toMatchObject({ title: 'Native changed title' });
    expect(editedDto?.userEditedFields).toEqual({
      title: { proposed: 'Native changed title', committed: 'User corrected title' },
    });

    await harnessRunnerTick(db);
    expect((await db.task.findUniqueOrThrow({ where: { id: task.id } })).title).toBe('User corrected title');
    const settled = await getOperationProposal(db, { userId, proposalId: receipt.proposalId! });
    expect(settled?.derived).toBe('succeeded');
    expect(settled?.outcome).toMatchObject({
      userEditedFields: {
        title: { proposed: 'Native changed title', committed: 'User corrected title' },
      },
    });

    // AWG-S3 durable settlement: the committed edited value refreshes the
    // per-session watermark as USER_CONFIRMED in the same durable lifecycle,
    // and a later overwrite is not hard-blocked but is explicitly marked as
    // overwriting a user-confirmed value for the approval card/conflict badge.
    const persistedContext = parseConversationContext(
      (await db.chatConversation.findUniqueOrThrow({ where: { id: conversation.id } })).context,
    );
    expect(persistedContext.observedEntityState?.observedFields[`task:${task.id}`]?.title).toMatchObject({
      value: 'User corrected title',
      authority: 'USER_CONFIRMED',
    });
    expect(persistedContext.observedEntityState?.truthDelta?.[`task:${task.id}`]).toMatchObject({
      entity: 'task',
      entityId: task.id,
      source: 'approval_edit',
    });
    const overwritePreview = await previewTaskWrite({
      userId,
      rawInput: { action: 'update', taskId: task.id, title: 'Model overwrite after approval' },
      db: db as never,
      observedEntityState: persistedContext.observedEntityState,
    });
    expect(overwritePreview.casConflict).toBeUndefined();
    expect(overwritePreview.fieldDiffs).toEqual([
      expect.objectContaining({ field: 'title', before: 'User corrected title', after: 'Model overwrite after approval', wasUserConfirmed: true }),
    ]);
  });

  it('load_tool_group monotonically persists unlocks, appends only ceiling tools, and restores them on a later ticket', async () => {
    const { conversation, requestId } = await createOwnedConversation({ agentRole: 'pilot' });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      agentRole: 'pilot',
      allowedTools: ['load_tool_group'],
      unlockableTools: ['load_tool_group', 'list_tasks', 'task_write'],
    });
    expect(ticket.allowedTools).toEqual(['load_tool_group']);

    // ACT-S3 wire contract: ceiling schemas are pre-registered in tools/list so a
    // same-turn unlocked tool is immediately invocable by CLI harnesses that never
    // re-list tools mid-session; execution stays fail-closed until the unlock.
    expect(findNativeBusinessTool(ticket, 'task_write')).not.toBeNull();
    expect(findNativeBusinessTool(ticket, 'list_tasks')).not.toBeNull();
    const lockedWrite = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'task_write',
      args: { action: 'create', title: `Locked native task ${randomUUID()}` },
      db,
    });
    expect(lockedWrite).toEqual({
      ok: false,
      error: 'tool "task_write" is locked for this turn; call load_tool_group with group "workspace_admin" to unlock it first',
    });
    const lockedRead = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'list_tasks',
      args: {},
      db,
    });
    expect(lockedRead).toEqual({
      ok: false,
      error: 'tool "list_tasks" is locked for this turn; call load_tool_group with group "workspace_admin" to unlock it first',
    });
    // Tools outside the ceiling entirely keep the opaque fail-closed refusal.
    const foreign = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'review_resume',
      args: {},
      db,
    });
    expect(foreign).toEqual({ ok: false, error: 'tool not allowed for this turn' });

    const unlocked = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'load_tool_group',
      args: { group: 'workspace_admin' },
      db,
    });
    expect(unlocked.ok).toBe(true);
    if (!unlocked.ok) return;
    const receipt = JSON.parse(unlocked.content[0].text) as {
      status?: string;
      group?: string;
      tools?: Array<{ name: string }>;
      unlockedGroups?: string[];
    };
    expect(receipt).toMatchObject({ status: 'unlocked', group: 'workspace_admin' });
    expect(receipt.tools?.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(['list_tasks', 'task_write']),
    );
    expect(receipt.unlockedGroups).toEqual(['workspace_admin']);
    expect(ticket.allowedTools).toEqual(
      expect.arrayContaining(['load_tool_group', 'list_tasks', 'task_write']),
    );
    expect(ticket.allowedTools.length).toBeLessThanOrEqual(NATIVE_BUSINESS_TOOLS_MAX);

    const persisted = await db.chatConversation.findUniqueOrThrow({ where: { id: conversation.id } });
    expect(parseConversationContext(persisted.context).unlockedToolGroups).toEqual(['workspace_admin']);

    // The newly exposed deferred write is immediately callable on the same ticket
    // but remains a durable approval proposal rather than a direct write.
    const write = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'task_write',
      args: { action: 'create', title: `Unlocked native task ${randomUUID()}` },
      db,
    });
    expect(write.ok).toBe(true);
    if (write.ok) {
      expect(JSON.parse(write.content[0].text)).toMatchObject({
        status: 'approval_required',
        tool: 'task_write',
      });
    }

    // A later ticket receives the persisted state explicitly from the turn plan;
    // the group therefore survives refresh/restart without replaying the unlock call.
    const restored = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      agentRole: 'pilot',
      allowedTools: ['load_tool_group', 'list_tasks', 'task_write'],
      unlockableTools: ['load_tool_group', 'list_tasks', 'task_write'],
      unlockedToolGroups: parseConversationContext(persisted.context).unlockedToolGroups,
    });
    expect(restored.allowedTools).toEqual(['load_tool_group', 'list_tasks', 'task_write']);

    const beforeContext = (await db.chatConversation.findUniqueOrThrow({ where: { id: conversation.id } })).context;
    const notConnected = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'load_tool_group',
      args: { group: 'notion' },
      db,
    });
    expect(notConnected.ok).toBe(true);
    if (notConnected.ok) {
      expect(JSON.parse(notConnected.content[0].text)).toEqual({ status: 'not_connected', group: 'notion' });
    }
    expect((await db.chatConversation.findUniqueOrThrow({ where: { id: conversation.id } })).context).toBe(beforeContext);
  });

  it('load_skill returns the inline SOP, persists activeSkillId, and monotonically unlocks recommended groups on the same ticket', async () => {
    const { conversation, requestId } = await createOwnedConversation({ agentRole: 'pilot' });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      agentRole: 'pilot',
      allowedTools: ['load_skill'],
      unlockableTools: [
        'load_skill',
        'get_application_profile',
        'update_application_profile',
        'list_questions',
        'questions_write',
      ],
    });

    const loaded = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'load_skill',
      args: { skillId: 'career-advisor' },
      db,
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const receipt = JSON.parse(loaded.content[0].text) as {
      status?: string;
      skillId?: string;
      instructions?: string;
      addedGroups?: string[];
      unlockedGroups?: string[];
    };
    expect(receipt).toMatchObject({
      status: 'loaded',
      skillId: 'career-advisor',
      addedGroups: ['resume_profile'],
    });
    expect(receipt.instructions).toContain('# Career Advisor Skill');
    expect(ticket.allowedTools).toEqual(
      expect.arrayContaining(['load_skill', 'get_application_profile', 'update_application_profile']),
    );
    expect(ticket.unlockedToolGroups).toEqual(['resume_profile']);

    const persisted = await db.chatConversation.findUniqueOrThrow({ where: { id: conversation.id } });
    const context = parseConversationContext(persisted.context);
    expect(context.activeSkillId).toBe('career-advisor');
    expect(context.unlockedToolGroups).toEqual(['resume_profile']);

    const readProfile = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'get_application_profile',
      args: {},
      db,
    });
    expect(readProfile.ok).toBe(true);

    const switched = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'load_skill',
      args: { skillId: 'interview-coach' },
      db,
    });
    expect(switched.ok).toBe(true);
    const switchedContext = parseConversationContext(
      (await db.chatConversation.findUniqueOrThrow({ where: { id: conversation.id } })).context,
    );
    expect(switchedContext.activeSkillId).toBe('interview-coach');
    expect(switchedContext.unlockedToolGroups).toEqual(expect.arrayContaining(['resume_profile', 'questions']));

    const retired = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'load_skill',
      args: { skillId: 'action-pilot' },
      db,
    });
    expect(retired).toMatchObject({ ok: false, error: 'invalid input: unknown inline skill' });

    const invalid = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'load_skill',
      args: { skillId: 'resumeEvidence' },
      db,
    });
    expect(invalid).toMatchObject({ ok: false, error: 'invalid input: unknown inline skill' });
  });

  it('DECK-STUDIO-S3: decks group unlocks on the native bridge, reads stay archive-isolated, and deck_write mints an approval with zero writes first', async () => {
    const { conversation, requestId } = await createOwnedConversation({ agentRole: 'pilot' });
    const { createEmptySlide, serializeDeckSlides } = await import('@/lib/decks/schema');
    const activeDeck = await db.presentationDeck.create({
      data: {
        userId,
        title: 'Native 活跃 Deck',
        category: 'PROJECT',
        themeId: 'slate-navy',
        slidesJson: serializeDeckSlides([{ ...createEmptySlide('star_overview'), title: '第一页' }]),
      },
    });
    const archivedDeck = await db.presentationDeck.create({
      data: {
        userId,
        title: 'Native 归档 Deck',
        category: 'PROJECT',
        themeId: 'slate-navy',
        slidesJson: serializeDeckSlides([createEmptySlide('star_overview')]),
        archivedAt: new Date(),
      },
    });

    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      agentRole: 'pilot',
      allowedTools: ['load_tool_group', 'load_skill'],
      unlockableTools: ['load_tool_group', 'load_skill', 'list_decks', 'get_deck', 'deck_write'],
    });

    // Ceiling schemas are pre-registered but execution stays fail-closed.
    expect(findNativeBusinessTool(ticket, 'deck_write')).not.toBeNull();
    const lockedRead = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'list_decks',
      args: {},
      db,
    });
    expect(lockedRead).toEqual({
      ok: false,
      error: 'tool "list_decks" is locked for this turn; call load_tool_group with group "decks" to unlock it first',
    });

    const unlocked = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'load_tool_group',
      args: { group: 'decks' },
      db,
    });
    expect(unlocked.ok).toBe(true);
    if (!unlocked.ok) return;
    const receipt = JSON.parse(unlocked.content[0].text) as {
      status?: string;
      group?: string;
      tools?: Array<{ name: string }>;
    };
    expect(receipt).toMatchObject({ status: 'unlocked', group: 'decks' });
    expect(receipt.tools?.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(['list_decks', 'get_deck', 'deck_write']),
    );
    expect(ticket.allowedTools).toEqual(
      expect.arrayContaining(['list_decks', 'get_deck', 'deck_write']),
    );
    expect(ticket.allowedTools.length).toBeLessThanOrEqual(NATIVE_BUSINESS_TOOLS_MAX);

    // Reads pass through the bridge; the archived deck is physically invisible.
    const listed = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'list_decks',
      args: {},
      db,
    });
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      const payload = JSON.parse(listed.content[0].text) as { decks?: Array<{ id: string; title: string }> };
      const ids = payload.decks?.map((deck) => deck.id) ?? [];
      expect(ids).toContain(activeDeck.id);
      expect(ids).not.toContain(archivedDeck.id);
    }
    const missingArchived = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'get_deck',
      args: { deckId: archivedDeck.id },
      db,
    });
    expect(missingArchived.ok).toBe(true);
    if (missingArchived.ok) {
      expect(JSON.parse(missingArchived.content[0].text)).toMatchObject({ status: 'not_found' });
    }

    // deck_write mints a durable approval proposal — zero rows written first.
    const decksBefore = await db.presentationDeck.count();
    const write = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'deck_write',
      args: {
        action: 'create',
        title: 'Native 审批 Deck',
        category: 'SOP',
        themeId: 'teal-ops',
      },
      db,
    });
    expect(write.ok).toBe(true);
    if (write.ok) {
      expect(JSON.parse(write.content[0].text)).toMatchObject({
        status: 'approval_required',
        tool: 'deck_write',
      });
    }
    expect(await db.presentationDeck.count()).toBe(decksBefore);

    // load_skill deck-builder unlocks the decks group monotonically on top.
    const skilled = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'load_skill',
      args: { skillId: 'deck-builder' },
      db,
    });
    expect(skilled.ok).toBe(true);
    if (skilled.ok) {
      const skillReceipt = JSON.parse(skilled.content[0].text) as {
        status?: string;
        skillId?: string;
        addedGroups?: string[];
      };
      expect(skillReceipt).toMatchObject({ status: 'loaded', skillId: 'deck-builder' });
    }
    const persisted = await db.chatConversation.findUniqueOrThrow({ where: { id: conversation.id } });
    const context = parseConversationContext(persisted.context);
    expect(context.activeSkillId).toBe('deck-builder');
    expect(context.unlockedToolGroups).toEqual(expect.arrayContaining(['decks']));

    // Schema-invalid deck_write input surfaces a readable corrective error in
    // the same turn and mints no approval card at all.
    const invalidWrite = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'deck_write',
      args: { action: 'create', category: 'PROJECT' },
      db,
    });
    expect(invalidWrite.ok).toBe(false);
    if (!invalidWrite.ok) {
      expect(invalidWrite.error).toMatch(/invalid input/);
      expect(invalidWrite.error).toMatch(/title/);
    }
    expect(await db.presentationDeck.count()).toBe(decksBefore);
  });

  it('DECK-STUDIO-S3: deck_write stays approval-gated in full mode, executes only after approval, and a waiting-period canvas edit settles as conflict', async () => {
    const { conversation, requestId } = await createOwnedConversation({
      agentRole: 'pilot',
      permissionMode: 'full',
    });
    const { createEmptySlide, serializeDeckSlides } = await import('@/lib/decks/schema');
    const seedSlides = serializeDeckSlides([{ ...createEmptySlide('star_overview'), id: 'slide-1', title: '原始页' }]);
    const deck = await db.presentationDeck.create({
      data: {
        userId,
        title: '审批闭环 Deck',
        category: 'PROJECT',
        themeId: 'slate-navy',
        slidesJson: seedSlides,
      },
    });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      agentRole: 'pilot',
      allowedTools: ['deck_write', 'get_deck'],
      unlockableTools: ['deck_write', 'get_deck'],
      unlockedToolGroups: ['decks'],
      permissionMode: 'full',
      turnKey: 'turn-deck-write-1',
    });

    // AWG-S3 contract: updates of a non-empty existing row are legal after the
    // bridge has actually read that row in this session; a never-observed
    // blind write is intentionally CAS-blocked before any approval card.
    const blindWrite = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'deck_write',
      args: { action: 'update', deckId: deck.id, title: '盲写标题' },
      db,
    });
    expect(blindWrite.ok).toBe(true);
    if (blindWrite.ok) {
      const blind = JSON.parse(blindWrite.content[0].text) as Record<string, unknown>;
      expect(blind.status).not.toBe('approval_required');
      expect(blind.staleWrite).toBe(true);
    }
    expect((await db.presentationDeck.findUniqueOrThrow({ where: { id: deck.id } })).title).toBe('审批闭环 Deck');

    const read = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'get_deck',
      args: { deckId: deck.id },
      db,
    });
    expect(read.ok).toBe(true);

    const args = { action: 'update', deckId: deck.id, title: '批准后标题' };
    const res = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'deck_write',
      args,
      db,
    });
    expect(res.ok).toBe(true);
    const receipt = JSON.parse(res.ok ? res.content[0].text : '{}');
    expect(receipt).toMatchObject({
      saved: false,
      status: 'approval_required',
      tool: 'deck_write',
    });
    expect(typeof receipt.proposalId).toBe('string');
    // Full mode must not bypass the approval boundary or write early.
    expect((await db.presentationDeck.findUniqueOrThrow({ where: { id: deck.id } })).title).toBe('审批闭环 Deck');

    // Approve without drift: the write lands and the receipt is truthful.
    const decision = await decideOperationProposal(db, {
      userId,
      proposalId: receipt.proposalId,
      decision: 'approve',
    });
    expect(decision.state).toBe('approved');
    await harnessRunnerTick(db);
    expect((await db.presentationDeck.findUniqueOrThrow({ where: { id: deck.id } })).title).toBe('批准后标题');
    const settled = await getOperationProposal(db, { userId, proposalId: receipt.proposalId });
    expect(settled?.derived).toBe('succeeded');
    expect(settled?.outcome).toMatchObject({
      action: 'update',
      status: 'ok',
      saved: true,
      tool: 'deck_write',
    });

    // Round two: freeze a new proposal, edit the canvas during the approval
    // wait, and the execution must refuse as a stale-write conflict.
    const res2 = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'deck_write',
      args: { action: 'update', deckId: deck.id, themeId: 'amber-retro' },
      db,
    });
    expect(res2.ok).toBe(true);
    const receipt2 = JSON.parse(res2.ok ? res2.content[0].text : '{}');
    expect(receipt2.status).toBe('approval_required');
    // Canvas edit during the approval wait.
    await db.presentationDeck.update({
      where: { id: deck.id },
      data: { themeId: 'minimal-ink' },
    });
    const decision2 = await decideOperationProposal(db, {
      userId,
      proposalId: receipt2.proposalId,
      decision: 'approve',
    });
    expect(decision2.state).toBe('approved');
    await harnessRunnerTick(db);
    // The write was refused: the canvas theme survives untouched.
    expect((await db.presentationDeck.findUniqueOrThrow({ where: { id: deck.id } })).themeId).toBe('minimal-ink');
    const settled2 = await getOperationProposal(db, { userId, proposalId: receipt2.proposalId });
    expect(settled2?.derived).toBe('failed');
    expect(settled2?.outcome).toMatchObject({
      status: 'failed',
      saved: false,
      tool: 'deck_write',
    });
    expect((settled2?.outcome as { conflictFields?: string[] }).conflictFields).toContain('themeId');
  });

  it('passes list_jobs filters and pagination through the native bridge without exposing unsafe statuses', async () => {
    const { conversation, requestId } = await createOwnedConversation();
    await createLegacyJobForNativeListTest({
      label: 'Native Older',
      company: 'Native PageCo',
      statusValue: 'interview',
      createdAt: new Date('2026-01-01T00:00:00Z'),
    });
    await createLegacyJobForNativeListTest({
      label: 'Native Newer',
      company: 'Native PageCo',
      statusValue: 'interview',
      createdAt: new Date('2026-01-02T00:00:00Z'),
    });
    await createLegacyJobForNativeListTest({
      label: 'Native Draft',
      company: 'Native PageCo',
      statusValue: 'draft',
      createdAt: new Date('2026-01-03T00:00:00Z'),
    });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      allowedTools: ['list_jobs'],
    });
    const call = (args: Record<string, unknown>) =>
      executeNativeBusinessToolCall({
        record: ticket,
        name: 'list_jobs',
        args,
        db: db as never,
      });

    const firstPage = await call({ query: 'Native PageCo', status: 'interview', limit: 1, offset: 0 });
    if (!firstPage.ok) throw new Error(`expected first page success: ${firstPage.error}`);
    const firstPayload = JSON.parse(firstPage.content[0].text) as {
      jobs: { id: string }[];
      total: number;
      offset: number;
      truncated: boolean;
      hasMore: boolean;
    };
    expect(firstPayload).toMatchObject({ total: 2, offset: 0, truncated: true, hasMore: true });
    expect(firstPayload.jobs).toHaveLength(1);

    const secondPage = await call({ query: 'Native PageCo', status: 'interview', limit: 1, offset: 1 });
    if (!secondPage.ok) throw new Error(`expected second page success: ${secondPage.error}`);
    const secondPayload = JSON.parse(secondPage.content[0].text) as {
      jobs: { id: string }[];
      total: number;
      offset: number;
      truncated: boolean;
      hasMore: boolean;
    };
    expect(secondPayload).toMatchObject({ total: 2, offset: 1, truncated: false, hasMore: false });
    expect(secondPayload.jobs).toHaveLength(1);
    expect(secondPayload.jobs[0]?.id).not.toBe(firstPayload.jobs[0]?.id);

    expect(await call({ status: 'archived' })).toMatchObject({ ok: false });
    expect(await call({ status: 'dismissed' })).toMatchObject({ ok: false });
    expect(await call({ limit: 41 })).toMatchObject({ ok: false });
    expect(await call({ offset: -1 })).toMatchObject({ ok: false });
  });

  it('denies calls outside the allowlist, on wrong role, after lease loss, and on foreign conversations', async () => {
    const ticket = mint();
    expect(
      await executeNativeBusinessToolCall({
        record: ticket,
        name: 'add_job',
        args: { company: 'Acme', jobTitle: 'Engineer', jobDescription: 'Build reliable distributed systems' },
        db: ownedDb as never,
      }),
    ).toMatchObject({ ok: false });

    const forged = mintNativeBusinessTicket({
      userId: 'other-user',
      conversationId: CONV,
      requestId: REQ,
      allowedTools: ['list_jobs'],
    });
    expect(
      await executeNativeBusinessToolCall({
        record: forged,
        name: 'list_jobs',
        args: {},
        db: ownedDb as never,
      }),
    ).toMatchObject({ ok: false });

    const stale = mintNativeBusinessTicket({
      userId,
      conversationId: CONV,
      requestId: 'stale-request',
      allowedTools: ['list_jobs'],
    });
    expect(
      await executeNativeBusinessToolCall({
        record: stale,
        name: 'list_jobs',
        args: {},
        db: ownedDb as never,
      }),
    ).toMatchObject({ ok: false });

    const deniedDb = { chatConversation: { findFirst: async () => null } };
    expect(
      await executeNativeBusinessToolCall({
        record: mint(),
        name: 'list_jobs',
        args: {},
        db: deniedDb as never,
      }),
    ).toMatchObject({ ok: false });
  });

  it('pilot update_job keeps a non-blocking approval proposal even in full mode', async () => {
    const { conversation, requestId } = await createOwnedConversation({
      agentRole: 'pilot',
      permissionMode: 'full',
    });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      agentRole: 'pilot',
      permissionMode: 'full',
      allowedTools: ['update_job'],
    });
    const result = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'update_job',
      args: { jobId: 'job-target', company: 'ApprovedCo' },
      db: db as never,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const payload = JSON.parse(result.content[0].text) as { status?: string; proposalId?: string; tool?: string };
    expect(payload).toMatchObject({ status: 'approval_required', tool: 'update_job' });
    const proposal = await getOperationProposal(db, { userId, proposalId: payload.proposalId! });
    expect(proposal).toMatchObject({
      conversationId: conversation.id,
      toolName: 'update_job',
      status: 'PROPOSED',
    });
    expect(proposal?.input).toMatchObject({ jobId: 'job-target', company: 'ApprovedCo' });
  });

  it('tools/list projection exposes allowlisted read & write tools with accurate MCP annotations', () => {
    const ticket = mint(['list_jobs', 'query_workspace_sql', 'add_job', 'today_plan', NOTION_TOOL.deletePages], {
      unlockedToolGroups: ['notion'],
    });
    expect(findNativeBusinessTool(ticket, 'list_jobs')?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(findNativeBusinessTool(ticket, 'query_workspace_sql')).toMatchObject({
      description: expect.stringContaining('five safe virtual views'),
      annotations: expect.objectContaining({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      }),
    });
    expect(findNativeBusinessTool(ticket, 'query_workspace_sql')?.inputSchema).toBeDefined();
    expect(findNativeBusinessTool(ticket, 'add_job')?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
    });
    expect(findNativeBusinessTool(ticket, NOTION_TOOL.deletePages)?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
    expect(findNativeBusinessTool(ticket, 'review_resume')).toBeNull();
    expect(findNativeBusinessTool(ticket, 'exec')).toBeNull();
  });

  it('read_webpage rides the bridge with readOnlyHint and keeps the user-supplied-URL scope gate', async () => {
    const ticket = mint(['list_jobs', 'read_webpage']);
    const descriptor = findNativeBusinessTool(ticket, 'read_webpage');
    expect(descriptor?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });
    expect(descriptor?.inputSchema).toBeDefined();

    // A URL the user never supplied in the conversation must fail closed
    // with the tool's own scope code — the bridge never widens it — and no
    // network fetch is attempted on this path.
    const result = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'read_webpage',
      args: { url: 'https://never-supplied.example/jobs/1' },
      db: ownedDb as never,
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.content[0].text).toContain('URL_NOT_USER_SUPPLIED');

    // A ticket that never carried read_webpage is denied before scope logic.
    expect(
      await executeNativeBusinessToolCall({
        record: mint(['list_jobs']),
        name: 'read_webpage',
        args: { url: 'https://never-supplied.example/jobs/1' },
        db: ownedDb as never,
      }),
    ).toMatchObject({ ok: false });
  });

  it('normalizes bridge tool events, promotes verified minted proposals, and rejects spoofed proposals', () => {
    const mintedProposalIds = new Set(['prop-real-1']);
    const expected = {
      conversationId: 'conv-1',
      nativeSessionId: 'thread-1',
      allowedTools: ['list_jobs', 'add_job', 'get_job'],
      mintedProposalIds,
    };
    const call = normalizeNativeToolEvent(
      {
        type: 'native-event',
        version: 1,
        kind: 'tool_call',
        nativeSessionId: 'thread-1',
        nativeTurnId: 'turn-1',
        itemId: 'call_1',
        occurredAt: '2026-11-25T05:00:00Z',
        payload: { tool: 'list_jobs', status: 'running' },
      },
      expected,
    );
    expect(call).toMatchObject({
      kind: 'tool_call',
      conversationId: 'conv-1',
      itemId: 'call_1',
      payload: { tool: 'list_jobs', status: 'running' },
    });

    // Verified minted proposal promotes completed -> approval_required with proposalId.
    const approvalResult = normalizeNativeToolEvent(
      {
        type: 'native-event',
        version: 1,
        kind: 'tool_result',
        nativeSessionId: 'thread-1',
        nativeTurnId: 'turn-1',
        itemId: 'call_write',
        occurredAt: '2026-11-25T05:00:01Z',
        payload: {
          tool: 'add_job',
          status: 'completed',
          resultSummary: JSON.stringify({
            saved: false,
            created: false,
            status: 'approval_required',
            tool: 'add_job',
            proposalId: 'prop-real-1',
            approvalId: 'ap-1',
          }),
        },
      },
      expected,
    );
    expect(approvalResult).toMatchObject({
      kind: 'tool_result',
      payload: {
        tool: 'add_job',
        status: 'approval_required',
        proposalId: 'prop-real-1',
        approvalId: 'ap-1',
      },
    });

    // Unminted / spoofed proposalId stays plain completed (never renders fake approval card).
    const spoofed = normalizeNativeToolEvent(
      {
        type: 'native-event',
        version: 1,
        kind: 'tool_result',
        nativeSessionId: 'thread-1',
        nativeTurnId: 'turn-1',
        itemId: 'call_spoof',
        occurredAt: '2026-11-25T05:00:02Z',
        payload: {
          tool: 'add_job',
          status: 'completed',
          resultSummary: JSON.stringify({
            saved: false,
            status: 'approval_required',
            tool: 'add_job',
            proposalId: 'prop-forged',
          }),
        },
      },
      expected,
    );
    expect(spoofed?.payload).toMatchObject({ status: 'completed' });
    expect((spoofed?.payload as { proposalId?: string }).proposalId).toBeUndefined();

    // Read tool returning approval_required-like text is NEVER promoted.
    const spoofedRead = normalizeNativeToolEvent(
      {
        type: 'native-event',
        version: 1,
        kind: 'tool_result',
        nativeSessionId: 'thread-1',
        nativeTurnId: 'turn-1',
        itemId: 'call_read',
        occurredAt: '2026-11-25T05:00:03Z',
        payload: {
          tool: 'get_job',
          status: 'completed',
          resultSummary: JSON.stringify({
            saved: false,
            status: 'approval_required',
            tool: 'get_job',
            proposalId: 'prop-real-1',
          }),
        },
      },
      expected,
    );
    expect(spoofedRead?.payload).toMatchObject({ status: 'completed' });

    // Foreign / disallowed tools still rejected.
    expect(
      normalizeNativeToolEvent({ ...call!, payload: { tool: 'list_mcp_resources', status: 'running' } }, expected),
    ).toBeNull();
    expect(normalizeNativeToolEvent({ ...call!, kind: 'search' }, expected)).toBeNull();
    expect(normalizeNativeToolEvent({ ...call!, nativeSessionId: 'other' }, expected)).toBeNull();
    expect(normalizeNativeToolEvent({ ...call!, payload: { tool: 'list_jobs', status: 'unknown' } }, expected)).toBeNull();
  });

  it('token env var stays fixed for the desktop spawn contract', () => {
    expect(NATIVE_BUSINESS_MCP_TOKEN_ENV).toBe('VOCATRYA_NATIVE_BUSINESS_MCP_TOKEN');
  });
});

describe('Slice 2 write paths — direct execution & non-blocking proposal lifecycle (isolated SQLite)', () => {
  it('Path 1: today_plan direct action writes immediately to SQLite and returns saved receipt', async () => {
    const { conversation, requestId } = await createOwnedConversation({ permissionMode: 'ask' });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      allowedTools: ['today_plan', 'today_plan_read'],
      permissionMode: 'ask',
    });

    const res = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'today_plan',
      args: { action: 'add', target: 'today', items: ['Prepare system design notes'] },
      db,
    });
    expect(res.ok).toBe(true);
    const body = res.ok ? JSON.parse(res.content[0].text) : null;
    expect(body).toMatchObject({ status: 'ok', saved: true, action: 'add' });

    const persisted = await db.todayPlanItem.findMany({
      where: { userId, conversationId: conversation.id },
      include: { task: true },
    });
    expect(persisted.map((i) => i.task.title)).toContain('Prepare system design notes');
  });

  it('Path 1: add_job under rules mode persists directly to SQLite and returns created:true', async () => {
    const { conversation, requestId } = await createOwnedConversation({
      agentRole: 'pilot',
      permissionMode: 'rules',
    });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      agentRole: 'pilot',
      allowedTools: ['add_job'],
      permissionMode: 'rules',
      canonicalJobs: false,
    });

    const res = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'add_job',
      args: {
        company: 'RulesCo',
        jobTitle: 'Backend Engineer',
        jobDescription: 'Own backend APIs, data pipelines, and production reliability for core services.',
      },
      db,
    });
    expect(res.ok).toBe(true);
    const body = res.ok ? JSON.parse(res.content[0].text) : null;
    expect(body).toMatchObject({ created: true });
    expect(typeof body.jobId).toBe('string');

    const stored = await db.job.findFirst({ where: { id: body.jobId, userId } });
    expect(stored).not.toBeNull();
  });

  it('add_job resolves jobDescriptionStart..jobDescriptionEnd from persisted conversation messages under rules mode', async () => {
    const fullJd =
      '岗位职责\n1. 独立负责AI产品从调研到落地的全流程。\n2. 结合业务场景设计大模型/RAG/Agent方案。\n任职要求\n1. 本科及以上学历，计算机相关专业优先。\n目前主攻市场是东南亚及港澳台地区。';
    const { conversation, requestId } = await createOwnedConversation({
      agentRole: 'pilot',
      permissionMode: 'rules',
    });
    await db.chatConversation.update({
      where: { id: conversation.id },
      data: {
        messages: JSON.stringify([
          {
            id: 'u-span-rules',
            role: 'user',
            parts: [{ type: 'text', text: `帮助我添加一个职位：\nAI产品实习生 广州弘策网络科技\n${fullJd}` }],
          },
        ]),
      },
    });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      agentRole: 'pilot',
      allowedTools: ['add_job'],
      permissionMode: 'rules',
      canonicalJobs: false,
    });

    const toolDef = findNativeBusinessTool(ticket, 'add_job');
    expect(toolDef?.inputSchema).toBeDefined();
    const parsedSchemaArgs = toolDef!.inputSchema!.safeParse({
      company: '广州弘策网络科技',
      jobTitle: 'AI产品实习生',
      jobDescriptionStart: '岗位职责\n1. 独立负责AI产品',
      jobDescriptionEnd: '主攻市场是东南亚及港澳台地区。',
    });
    expect(parsedSchemaArgs.success).toBe(true);
    if (!parsedSchemaArgs.success) return;

    const res = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'add_job',
      args: parsedSchemaArgs.data,
      db,
    });
    expect(res.ok).toBe(true);
    const body = res.ok ? JSON.parse(res.content[0].text) : null;
    expect(body).toMatchObject({ created: true });

    const stored = await db.job.findFirst({ where: { id: body.jobId, userId } });
    expect(stored).not.toBeNull();
    expect(stored?.description).toContain('独立负责AI产品从调研到落地的全流程');
    expect(stored?.description).toContain('结合业务场景设计大模型/RAG/Agent方案');
    expect(stored?.description).toContain('目前主攻市场是东南亚及港澳台地区。');
  });

  it('add_job materializes jobDescriptionStart..jobDescriptionEnd into frozen proposal under ask mode and rejects unmatched anchors', async () => {
    const fullJd =
      '岗位职责：负责核心推荐系统召回与粗排策略迭代，跟进线上AB实验与指标复盘，持续优化转化率与长尾内容分发。';
    const { conversation, requestId } = await createOwnedConversation({
      agentRole: 'pilot',
      permissionMode: 'ask',
    });
    await db.chatConversation.update({
      where: { id: conversation.id },
      data: {
        messages: JSON.stringify([
          {
            id: 'u-span-ask',
            role: 'user',
            parts: [{ type: 'text', text: `帮我记录这个岗位：星河科技 推荐算法实习生\n${fullJd}` }],
          },
        ]),
      },
    });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      agentRole: 'pilot',
      allowedTools: ['add_job'],
      permissionMode: 'ask',
      canonicalJobs: true,
    });

    const okRes = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'add_job',
      args: {
        company: '星河科技',
        jobTitle: '推荐算法实习生',
        jobDescriptionStart: '岗位职责：负责核心推荐系统',
        jobDescriptionEnd: '优化转化率与长尾内容分发。',
      },
      db,
    });
    expect(okRes.ok).toBe(true);
    if (!okRes.ok) return;
    const receipt = JSON.parse(okRes.content[0].text) as { status?: string; proposalId?: string };
    expect(receipt.status).toBe('approval_required');
    const proposal = await getOperationProposal(db, { userId, proposalId: receipt.proposalId! });
    expect(proposal?.input).toMatchObject({
      company: '星河科技',
      jobTitle: '推荐算法实习生',
      jobDescription: fullJd,
    });
    expect(proposal?.input).not.toHaveProperty('jobDescriptionStart');
    expect(proposal?.input).not.toHaveProperty('jobDescriptionEnd');

    const beforeCount = await db.jobOpportunity.count({ where: { userId } });
    const badRes = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'add_job',
      args: {
        company: '星河科技',
        jobTitle: '推荐算法实习生',
        jobDescriptionStart: '不存在的开头片段',
        jobDescriptionEnd: '不存在的结尾片段',
      },
      db,
    });
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) {
      expect(badRes.error).toContain('invalid input:');
    }
    expect(await db.jobOpportunity.count({ where: { userId } })).toBe(beforeCount);
  });

  it('Path 1: review_resume persists reviewData to SQLite without NextAuth session cookies', async () => {
    const profile =
      (await db.profile.findFirst({ where: { userId } })) ??
      (await db.profile.create({ data: { userId } }));
    const resume = await db.resume.create({
      data: {
        profileId: profile.id,
        title: 'Slice2 Review Resume',
        ResumeSections: {
          create: {
            sectionTitle: 'Summary',
            sectionType: 'summary',
            summary: {
              create: {
                content:
                  'Senior full-stack engineer with 8 years of experience building distributed TypeScript, Next.js, Node.js, Prisma, and SQLite local-first desktop applications. Led reliability, observability, data migration safety, and end-to-end testing initiatives across multiple production releases.',
              },
            },
          },
        },
      },
    });
    const { conversation, requestId } = await createOwnedConversation({
      agentRole: 'insight',
      permissionMode: 'ask',
    });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      agentRole: 'insight',
      allowedTools: ['review_resume'],
      permissionMode: 'ask',
      pageResumeId: resume.id,
    });

    const res = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'review_resume',
      args: { resumeTitle: 'Slice2 Review Resume' },
      db,
      model: makeStubReviewModel(
        'SCORES: overall=84 impact=82 clarity=86 ats=80\n\nStrong systems background with clear ownership.',
      ),
    });
    expect(res.ok).toBe(true);
    const body = res.ok ? JSON.parse(res.content[0].text) : null;
    expect(body).toMatchObject({ status: 'ok', saved: true, resumeId: resume.id });
    expect(body.scores).toMatchObject({ overall: 84, impact: 82, clarity: 86 });

    const reloaded = await db.resume.findUniqueOrThrow({ where: { id: resume.id } });
    expect(reloaded.reviewData).toContain('"overall":84');
  });

  it('AWG-S2: relative-time add_job evidence downgrades rules direct write and stores display-only evidence', async () => {
    const { conversation, requestId } = await createOwnedConversation({
      agentRole: 'pilot',
      permissionMode: 'rules',
    });
    await db.chatConversation.update({
      where: { id: conversation.id },
      data: {
        messages: JSON.stringify([
          { id: 'u-awg', role: 'user', parts: [{ type: 'text', text: '这个岗位下周五前截止' }] },
        ]),
      },
    });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      allowedTools: ['add_job'],
      permissionMode: 'rules',
      agentRole: 'pilot',
      canonicalJobs: true,
    });
    const before = await db.jobOpportunity.count({ where: { userId } });
    const result = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'add_job',
      args: {
        company: 'Acme',
        jobTitle: 'Engineer',
        deadlineOn: '2026-01-16',
        fieldEvidence: { deadlineOn: '下周五前截止' },
      },
      db: db as never,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const receipt = JSON.parse(result.content[0].text) as { status?: string; proposalId?: string };
    expect(receipt.status).toBe('approval_required');
    expect(await db.jobOpportunity.count({ where: { userId } })).toBe(before);
    const proposal = await getOperationProposal(db, { userId, proposalId: receipt.proposalId! });
    expect(proposal?.input).not.toHaveProperty('fieldEvidence');
    expect(proposal?.derivedEvidence).toEqual({ deadlineOn: '下周五前截止' });
  });

  it('AWG-S2: literal add_job evidence keeps the rules direct-write path with no proposal or persisted evidence', async () => {
    const { conversation, requestId } = await createOwnedConversation({
      agentRole: 'pilot',
      permissionMode: 'rules',
    });
    await db.chatConversation.update({
      where: { id: conversation.id },
      data: {
        messages: JSON.stringify([
          { id: 'u-awg-literal', role: 'user', parts: [{ type: 'text', text: '截止：2026-01-10 23:59' }] },
        ]),
      },
    });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      allowedTools: ['add_job'],
      permissionMode: 'rules',
      agentRole: 'pilot',
      canonicalJobs: false,
    });
    const result = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'add_job',
      args: {
        company: `AwgLiteral-${randomUUID()}`,
        jobTitle: 'Engineer',
        jobDescription: 'Own backend APIs, data pipelines, and production reliability for core services.',
        dueDate: '2026-01-10T23:59:00+08:00',
        fieldEvidence: { dueDate: '截止：2026-01-10 23:59' },
      },
      db: db as never,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const receipt = JSON.parse(result.content[0].text) as { created?: boolean; status?: string; jobId?: string };
    if (!receipt.created) throw new Error(JSON.stringify(receipt));
    expect(receipt.created).toBe(true);
    expect(receipt.status).not.toBe('approval_required');
    expect(await db.agentOperationProposal.count({ where: { conversationId: conversation.id } })).toBe(0);
    const row = await db.job.findUniqueOrThrow({ where: { id: receipt.jobId! } });
    expect(row.dueDate?.toISOString()).toBe('2026-01-10T15:59:00.000Z');
    expect(JSON.stringify(row)).not.toContain('fieldEvidence');
  });

  it('Path 2: add_job under ask mode creates non-blocking frozen proposal with zero side effects, executes on approve, and stays idempotent', async () => {
    const { conversation, requestId } = await createOwnedConversation({
      agentRole: 'pilot',
      permissionMode: 'ask',
    });
    const beforeJobs = await db.job.count({ where: { userId } });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      agentRole: 'pilot',
      allowedTools: ['add_job'],
      permissionMode: 'ask',
      turnKey: 'turn-ask-addjob',
      canonicalJobs: false,
    });

    const res = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'add_job',
      args: {
        company: 'ApprovalCo',
        jobTitle: 'Staff Engineer',
        jobDescription: 'Lead desktop architecture, local-first storage, and reliability across Windows releases.',
      },
      db,
    });
    expect(res.ok).toBe(true);
    const receipt = res.ok ? JSON.parse(res.content[0].text) : null;
    expect(receipt).toMatchObject({
      saved: false,
      created: false,
      status: 'approval_required',
      code: 'APPROVAL_REQUIRED',
      tool: 'add_job',
    });
    expect(typeof receipt.proposalId).toBe('string');
    expect(ticket.mintedProposalIds.has(receipt.proposalId)).toBe(true);
    // Zero side effects before user approves!
    expect(await db.job.count({ where: { userId } })).toBe(beforeJobs);

    // Same-turn identical call is idempotent — returns the same proposalId instead of duplicating.
    const dupRes = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'add_job',
      args: {
        company: 'ApprovalCo',
        jobTitle: 'Staff Engineer',
        jobDescription: 'Lead desktop architecture, local-first storage, and reliability across Windows releases.',
      },
      db,
    });
    expect(dupRes.ok).toBe(true);
    expect(JSON.parse(dupRes.ok ? dupRes.content[0].text : '{}').proposalId).toBe(receipt.proposalId);

    // Finishing the native turn MUST NOT supersede the proposal (messageId is null).
    const convReq: ConversationRequest = {
      operation: 'send',
      userId,
      conversationId: conversation.id,
      requestId,
      revision: conversation.revision,
      messages: [],
      responseMessageId: 'a-native-1',
      released: false,
      wrote: false,
    };
    await finishConversationRequest(
      convReq,
      [
        { id: 'u-1', role: 'user', parts: [{ type: 'text', text: 'add this job' }] },
        { id: 'a-native-1', role: 'assistant', parts: [{ type: 'text', text: 'Waiting for approval.' }] },
      ],
      db,
    );
    const afterFinish = await getOperationProposal(db, { userId, proposalId: receipt.proposalId });
    expect(afterFinish?.derived).toBe('pending');

    // Approve -> atomically mints HarnessTask -> duplicate approve is idempotent.
    const approved = await decideOperationProposal(db, {
      userId,
      proposalId: receipt.proposalId,
      decision: 'approve',
    });
    expect(approved.state).toBe('approved');
    const secondApprove = await decideOperationProposal(db, {
      userId,
      proposalId: receipt.proposalId,
      decision: 'approve',
    });
    expect(secondApprove).toMatchObject({ state: 'already', status: 'APPROVED' });

    // Execute queued harness task and verify real persistence + settled receipt.
    await harnessRunnerTick(db);
    expect(await db.job.count({ where: { userId } })).toBe(beforeJobs + 1);
    const settled = await getOperationProposal(db, { userId, proposalId: receipt.proposalId });
    expect(settled?.derived).toBe('succeeded');
    expect(settled?.outcomeStatus).toBe('SUCCEEDED');
    expect(settled?.outcome).toMatchObject({ created: true, saved: true, tool: 'add_job' });
  });

  it('Path 2: today_plan.suggest stays approval-gated even in full mode, and adopts items on approval', async () => {
    const { conversation, requestId } = await createOwnedConversation({ permissionMode: 'full' });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      allowedTools: ['today_plan'],
      permissionMode: 'full',
      turnKey: 'turn-suggest-1',
    });

    const res = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'today_plan',
      args: { action: 'suggest', target: 'today', items: ['Review offer comparison', 'Follow up with recruiter'] },
      db,
    });
    expect(res.ok).toBe(true);
    const receipt = JSON.parse(res.ok ? res.content[0].text : '{}');
    expect(receipt).toMatchObject({ saved: false, status: 'approval_required', tool: 'today_plan' });
    expect(await db.todayPlanItem.count({ where: { userId, conversationId: conversation.id } })).toBe(0);

    const decision = await decideOperationProposal(db, {
      userId,
      proposalId: receipt.proposalId,
      decision: 'approve',
    });
    expect(decision.state).toBe('approved');
    await harnessRunnerTick(db);

    const items = await db.todayPlanItem.findMany({
      where: { userId, conversationId: conversation.id },
      include: { task: true },
      orderBy: { position: 'asc' },
    });
    expect(items.map((i) => i.task.title)).toEqual(['Review offer comparison', 'Follow up with recruiter']);
    const settled = await getOperationProposal(db, { userId, proposalId: receipt.proposalId });
    expect(settled?.derived).toBe('succeeded');
  });

  it('Path 2: canonical match_job stays approval-gated across ask/rules/full modes with zero side effects before approval', async () => {
    const { conversation, requestId } = await createOwnedConversation({
      agentRole: 'insight',
      permissionMode: 'full',
    });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      agentRole: 'insight',
      allowedTools: ['match_job'],
      permissionMode: 'full',
      freshNativeFull: true,
      turnKey: 'turn-match-1',
    });

    const res = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'match_job',
      args: {},
      db,
    });
    expect(res.ok).toBe(true);
    const receipt = JSON.parse(res.ok ? res.content[0].text : '{}');
    expect(receipt).toMatchObject({ saved: false, status: 'approval_required', tool: 'match_job' });
    const row = await db.agentOperationProposal.findUniqueOrThrow({ where: { id: receipt.proposalId } });
    expect(row.status).toBe('PROPOSED');
  });

  it('Path 2: questions_write stays approval-gated even in full mode, executes only after approval, and auto-creates tags', async () => {
    const { conversation, requestId } = await createOwnedConversation({
      agentRole: 'pilot',
      permissionMode: 'full',
    });
    const beforeQuestions = await db.question.count({ where: { createdBy: userId } });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      agentRole: 'pilot',
      allowedTools: ['questions_write'],
      unlockableTools: ['questions_write'],
      unlockedToolGroups: ['questions'],
      permissionMode: 'full',
      turnKey: 'turn-questions-write-1',
    });

    const args = {
      action: 'create',
      items: [
        {
          question: 'How would you design a resilient interview practice loop?',
          answer: 'Cover preparation, mock execution, feedback capture, and spaced iteration.',
          tags: ['Behavioral', 'System Design'],
        },
      ],
    };
    const res = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'questions_write',
      args,
      db,
    });
    expect(res.ok).toBe(true);
    const receipt = JSON.parse(res.ok ? res.content[0].text : '{}');
    expect(receipt).toMatchObject({
      saved: false,
      status: 'approval_required',
      code: 'APPROVAL_REQUIRED',
      tool: 'questions_write',
    });
    expect(typeof receipt.proposalId).toBe('string');
    expect(ticket.mintedProposalIds.has(receipt.proposalId)).toBe(true);
    expect(findNativeBusinessTool(ticket, 'questions_write')).toMatchObject({
      annotations: { readOnlyHint: false, destructiveHint: false },
    });
    // Full mode must not bypass the frozen approval boundary or write early.
    expect(await db.question.count({ where: { createdBy: userId } })).toBe(beforeQuestions);

    const duplicate = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'questions_write',
      args,
      db,
    });
    expect(duplicate.ok).toBe(true);
    expect(JSON.parse(duplicate.ok ? duplicate.content[0].text : '{}').proposalId).toBe(receipt.proposalId);

    const decision = await decideOperationProposal(db, {
      userId,
      proposalId: receipt.proposalId,
      decision: 'approve',
    });
    expect(decision.state).toBe('approved');
    await harnessRunnerTick(db);

    expect(await db.question.count({ where: { createdBy: userId } })).toBe(beforeQuestions + 1);
    const stored = await db.question.findFirstOrThrow({
      where: {
        createdBy: userId,
        question: 'How would you design a resilient interview practice loop?',
      },
      include: { tags: true },
    });
    expect(stored.isActive).toBe(true);
    expect(stored.deletedAt).toBeNull();
    expect(stored.createdVia).toBe('chat');
    expect(stored.tags.map((tag) => tag.label).sort()).toEqual(['Behavioral', 'System Design']);

    const settled = await getOperationProposal(db, { userId, proposalId: receipt.proposalId });
    expect(settled?.derived).toBe('succeeded');
    expect(settled?.outcome).toMatchObject({
      action: 'create',
      status: 'ok',
      saved: true,
      createdCount: 1,
      tool: 'questions_write',
    });
  });

  it('AWR-S1: questions_write update freezes diff evidence, originals and positioning into the durable material', async () => {
    const { conversation, requestId } = await createOwnedConversation({
      agentRole: 'pilot',
      permissionMode: 'full',
    });
    const seeded = await db.question.create({
      data: {
        createdBy: userId,
        question: 'Tell me about a time you disagreed with a teammate',
        answer: '<p>original stored answer</p>',
        isActive: true,
      },
    });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      agentRole: 'pilot',
      allowedTools: ['questions_write'],
      unlockableTools: ['questions_write'],
      unlockedToolGroups: ['questions'],
      permissionMode: 'full',
      turnKey: 'turn-q-update-freeze',
    });
    const res = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'questions_write',
      args: {
        action: 'update',
        questionId: seeded.id,
        answer: 'A rewritten answer with enough length to pass validation.',
      },
      db,
    });
    expect(res.ok).toBe(true);
    const receipt = JSON.parse(res.ok ? res.content[0].text : '{}');
    expect(receipt.status).toBe('approval_required');
    const row = await db.agentOperationProposal.findUniqueOrThrow({ where: { id: receipt.proposalId } });
    const material = JSON.parse(row.materialJson ?? '{}') as Record<string, unknown>;
    // The approval card evidence and the waiting-period CAS basis both freeze
    // into durable storage, so a restart between proposal and approval loses
    // neither the diff display nor overwrite protection.
    expect(material.awgFieldDiffs).toEqual([
      expect.objectContaining({ field: 'answer', before: '<p>original stored answer</p>' }),
    ]);
    expect(material.awgOriginalVersions).toMatchObject({
      answer: { hash: expect.any(String), length: expect.any(Number) },
    });
    expect(material.awgWriteTarget).toMatchObject({
      questionId: seeded.id,
      question: 'Tell me about a time you disagreed with a teammate',
    });
    const proposal = await getOperationProposal(db, { userId, proposalId: receipt.proposalId });
    expect(proposal?.writeTarget).toMatchObject({
      questionId: seeded.id,
      question: 'Tell me about a time you disagreed with a teammate',
      folder: null,
    });
  });

  it('AWR-S1: a waiting-period edit turns the approved execution into a conflict instead of an overwrite', async () => {
    const { conversation, requestId } = await createOwnedConversation({
      agentRole: 'pilot',
      permissionMode: 'full',
    });
    const seeded = await db.question.create({
      data: {
        createdBy: userId,
        question: 'How do you prioritize under pressure?',
        answer: '<p>freeze time answer</p>',
        isActive: true,
      },
    });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      agentRole: 'pilot',
      allowedTools: ['questions_write'],
      unlockableTools: ['questions_write'],
      unlockedToolGroups: ['questions'],
      permissionMode: 'full',
      turnKey: 'turn-q-update-conflict',
    });
    const res = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'questions_write',
      args: {
        action: 'update',
        questionId: seeded.id,
        answer: 'The agent proposed this replacement answer.',
      },
      db,
    });
    const receipt = JSON.parse(res.ok ? res.content[0].text : '{}');
    expect(receipt.status).toBe('approval_required');

    // The user edits the question directly while the proposal waits.
    await db.question.update({
      where: { id: seeded.id },
      data: { answer: '<p>waiting period manual edit</p>' },
    });

    const decision = await decideOperationProposal(db, {
      userId,
      proposalId: receipt.proposalId,
      decision: 'approve',
    });
    expect(decision.state).toBe('approved');
    await harnessRunnerTick(db);

    // The manual edit survives untouched; the write is refused as a conflict.
    const stored = await db.question.findUniqueOrThrow({ where: { id: seeded.id } });
    expect(stored.answer).toBe('<p>waiting period manual edit</p>');
    const settled = await getOperationProposal(db, { userId, proposalId: receipt.proposalId });
    expect(settled?.outcome).toMatchObject({
      action: 'update',
      status: 'failed',
      saved: false,
      conflictFields: ['answer'],
      code: 'QUESTION_WRITE_CONFLICT',
    });
    expect((settled?.outcome as Record<string, unknown> | null)?.latestSnapshot).toMatchObject({
      answer: { value: '<p>waiting period manual edit</p>' },
    });
  });

  it('AWR-S1: durable update fails closed when frozen original evidence is missing', async () => {
    const { conversation, requestId } = await createOwnedConversation({
      agentRole: 'pilot',
      permissionMode: 'full',
    });
    const seeded = await db.question.create({
      data: {
        createdBy: userId,
        question: 'Describe a time you handled missing evidence carefully',
        answer: '<p>evidence baseline answer</p>',
        isActive: true,
      },
    });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      agentRole: 'pilot',
      allowedTools: ['questions_write'],
      unlockableTools: ['questions_write'],
      unlockedToolGroups: ['questions'],
      permissionMode: 'full',
      turnKey: 'turn-q-update-missing-evidence',
    });
    const res = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'questions_write',
      args: {
        action: 'update',
        questionId: seeded.id,
        answer: 'replacement that must not overwrite without evidence',
      },
      db,
    });
    const receipt = JSON.parse(res.ok ? res.content[0].text : '{}');
    expect(receipt.status).toBe('approval_required');
    const frozen = await db.agentOperationProposal.findUniqueOrThrow({ where: { id: receipt.proposalId } });
    const material = JSON.parse(frozen.materialJson ?? '{}') as Record<string, unknown>;
    delete material.awgOriginalVersions;
    await db.agentOperationProposal.update({
      where: { id: frozen.id },
      data: { materialJson: JSON.stringify(material) },
    });

    const decision = await decideOperationProposal(db, {
      userId,
      proposalId: receipt.proposalId,
      decision: 'approve',
    });
    expect(decision.state).toBe('approved');
    await harnessRunnerTick(db);

    expect((await db.question.findUniqueOrThrow({ where: { id: seeded.id } })).answer).toBe(
      '<p>evidence baseline answer</p>',
    );
    const settled = await getOperationProposal(db, { userId, proposalId: receipt.proposalId });
    expect(settled?.derived).toBe('failed');
    expect(settled?.outcome).toMatchObject({
      action: 'update',
      status: 'failed',
      saved: false,
      code: 'QUESTION_WRITE_EVIDENCE_MISSING',
      conflictFields: ['answer'],
      evidenceMissingFields: ['answer'],
    });
    expect((settled?.outcome as Record<string, unknown> | null)?.latestSnapshot).toMatchObject({
      answer: { value: '<p>evidence baseline answer</p>' },
    });
  });

  it('AWR-S1: approval edits revalidate question diffs without retargeting or re-freezing CAS originals', async () => {
    const { conversation, requestId } = await createOwnedConversation({
      agentRole: 'pilot',
      permissionMode: 'full',
    });
    const seeded = await db.question.create({
      data: {
        createdBy: userId,
        question: 'Describe a time you had to learn something quickly',
        answer: '<p>freeze time answer</p>',
        isActive: true,
      },
    });
    const other = await db.question.create({
      data: {
        createdBy: userId,
        question: 'Another existing interview question',
        answer: '<p>other answer</p>',
        isActive: true,
      },
    });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      agentRole: 'pilot',
      allowedTools: ['questions_write'],
      unlockableTools: ['questions_write'],
      unlockedToolGroups: ['questions'],
      permissionMode: 'full',
      turnKey: 'turn-q-update-edit',
    });
    const proposedAnswer = 'The agent proposed this replacement answer.';
    const res = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'questions_write',
      args: {
        action: 'update',
        questionId: seeded.id,
        answer: proposedAnswer,
      },
      db,
    });
    const receipt = JSON.parse(res.ok ? res.content[0].text : '{}');
    expect(receipt.status).toBe('approval_required');
    const frozenMaterial = JSON.parse(
      (await db.agentOperationProposal.findUniqueOrThrow({ where: { id: receipt.proposalId } })).materialJson ?? '{}',
    ) as Record<string, unknown>;

    // Retargeting an approval is a different write, not an edit of this one.
    await expect(decideOperationProposal(db, {
      userId,
      proposalId: receipt.proposalId,
      decision: 'approve',
      editedInput: {
        action: 'update',
        questionId: other.id,
        answer: proposedAnswer,
      },
    })).rejects.toMatchObject({ code: 'PROPOSAL_INPUT_INVALID' });

    const editedAnswer = 'The user edited this final answer before approval.';
    const decision = await decideOperationProposal(db, {
      userId,
      proposalId: receipt.proposalId,
      decision: 'approve',
      editedInput: {
        action: 'update',
        questionId: seeded.id,
        answer: editedAnswer,
      },
    });
    expect(decision.state).toBe('approved');

    const editedRow = await db.agentOperationProposal.findUniqueOrThrow({ where: { id: receipt.proposalId } });
    const editedInput = JSON.parse(editedRow.inputJson) as Record<string, unknown>;
    const editedMaterial = JSON.parse(editedRow.materialJson ?? '{}') as Record<string, unknown>;
    expect(editedInput).toMatchObject({ questionId: seeded.id, answer: editedAnswer });
    expect(editedMaterial.awgFieldDiffs).toEqual([
      expect.objectContaining({ field: 'answer', before: '<p>freeze time answer</p>' }),
    ]);
    expect(JSON.stringify(editedMaterial.awgFieldDiffs)).toContain('The user edited this final answer');
    expect(JSON.stringify(editedMaterial.awgFieldDiffs)).not.toContain('The agent proposed this replacement');
    expect(editedMaterial.awgOriginalVersions).toEqual(frozenMaterial.awgOriginalVersions);

    await harnessRunnerTick(db);
    const { renderQuestionAnswerMarkdown } = await import('@/lib/questions/createQuestionFromNames');
    const stored = await db.question.findUniqueOrThrow({ where: { id: seeded.id } });
    expect(stored.answer).toBe(renderQuestionAnswerMarkdown(editedAnswer));
    const settled = await getOperationProposal(db, { userId, proposalId: receipt.proposalId });
    expect(settled?.derived).toBe('succeeded');
    expect(settled?.outcome).toMatchObject({
      action: 'update',
      status: 'ok',
      saved: true,
      changedFields: ['answer'],
      userEditedFields: {
        answer: { proposed: proposedAnswer, committed: editedAnswer },
      },
    });
  });

  it('AWR-S1: an approval-edit field introduced for the first time still uses the frozen full-field baseline', async () => {
    const { conversation, requestId } = await createOwnedConversation({
      agentRole: 'pilot',
      permissionMode: 'full',
    });
    const originalTag = await db.tag.create({
      data: { createdBy: userId, label: 'Original Team Tag', value: 'original team tag' },
    });
    const manualTag = await db.tag.create({
      data: { createdBy: userId, label: 'Manual Waiting Tag', value: 'manual waiting tag' },
    });
    const seeded = await db.question.create({
      data: {
        createdBy: userId,
        question: 'Tell me about a time you coordinated across teams',
        answer: '<p>freeze time cross-team answer</p>',
        isActive: true,
        tags: { connect: [{ id: originalTag.id }] },
      },
    });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      agentRole: 'pilot',
      allowedTools: ['questions_write'],
      unlockableTools: ['questions_write'],
      unlockedToolGroups: ['questions'],
      permissionMode: 'full',
      turnKey: 'turn-q-update-edit-new-field',
    });
    const res = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'questions_write',
      args: {
        action: 'update',
        questionId: seeded.id,
        answer: 'agent proposed cross-team replacement answer',
      },
      db,
    });
    const receipt = JSON.parse(res.ok ? res.content[0].text : '{}');
    expect(receipt.status).toBe('approval_required');
    const frozenMaterial = JSON.parse(
      (await db.agentOperationProposal.findUniqueOrThrow({ where: { id: receipt.proposalId } })).materialJson ?? '{}',
    ) as Record<string, unknown>;
    // The freeze captures every writable question field, even fields the model
    // did not propose to change. That is what makes a later edit-introduced
    // field safe without minting a new post-wait baseline.
    expect(frozenMaterial.awgOriginalVersions).toMatchObject({
      answer: { hash: expect.any(String), length: expect.any(Number) },
      tags: { hash: expect.any(String), length: expect.any(Number) },
    });

    // The user changes tags directly while the answer-only proposal waits.
    await db.question.update({
      where: { id: seeded.id },
      data: { tags: { set: [{ id: manualTag.id }] } },
    });
    const decision = await decideOperationProposal(db, {
      userId,
      proposalId: receipt.proposalId,
      decision: 'approve',
      editedInput: {
        action: 'update',
        questionId: seeded.id,
        answer: 'user confirmed cross-team answer with a tag addition',
        tags: ['Original Team Tag', 'Cross Team Evidence'],
      },
    });
    expect(decision.state).toBe('approved');
    const editedMaterial = JSON.parse(
      (await db.agentOperationProposal.findUniqueOrThrow({ where: { id: receipt.proposalId } })).materialJson ?? '{}',
    ) as Record<string, unknown>;
    expect(editedMaterial.awgOriginalVersions).toEqual(frozenMaterial.awgOriginalVersions);

    await harnessRunnerTick(db);
    const stored = await db.question.findUniqueOrThrow({
      where: { id: seeded.id },
      include: { tags: true },
    });
    // The edit introduced tags for the first time, but their freeze-time
    // original-tag basis is still authoritative: the waiting-period manual tag
    // survives and the whole write (including the otherwise valid answer) is refused.
    expect(stored.answer).toBe('<p>freeze time cross-team answer</p>');
    expect(stored.tags.map((tag) => tag.label)).toEqual(['Manual Waiting Tag']);
    const settled = await getOperationProposal(db, { userId, proposalId: receipt.proposalId });
    expect(settled?.derived).toBe('failed');
    expect(settled?.outcome).toMatchObject({
      action: 'update',
      status: 'failed',
      saved: false,
      conflictFields: ['tags'],
    });
  });

  it('AWR-S1: editing an approval does not re-freeze over a waiting-period user edit', async () => {
    const { conversation, requestId } = await createOwnedConversation({
      agentRole: 'pilot',
      permissionMode: 'full',
    });
    const { renderQuestionAnswerMarkdown } = await import('@/lib/questions/createQuestionFromNames');
    const seeded = await db.question.create({
      data: {
        createdBy: userId,
        question: 'Tell me about a time you resolved a production incident',
        answer: renderQuestionAnswerMarkdown('freeze-time incident answer'),
        isActive: true,
      },
    });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      agentRole: 'pilot',
      allowedTools: ['questions_write'],
      unlockableTools: ['questions_write'],
      unlockedToolGroups: ['questions'],
      permissionMode: 'full',
      turnKey: 'turn-q-update-edit-cas',
    });
    const res = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'questions_write',
      args: {
        action: 'update',
        questionId: seeded.id,
        answer: 'agent proposed replacement incident answer',
      },
      db,
    });
    const receipt = JSON.parse(res.ok ? res.content[0].text : '{}');
    expect(receipt.status).toBe('approval_required');

    // The user edits the same answer in the page while the proposal waits.
    await db.question.update({
      where: { id: seeded.id },
      data: { answer: renderQuestionAnswerMarkdown('manual waiting-period incident answer') },
    });
    const decision = await decideOperationProposal(db, {
      userId,
      proposalId: receipt.proposalId,
      decision: 'approve',
      editedInput: {
        action: 'update',
        questionId: seeded.id,
        answer: 'user-adjusted approved incident answer',
      },
    });
    expect(decision.state).toBe('approved');
    await harnessRunnerTick(db);

    const stored = await db.question.findUniqueOrThrow({ where: { id: seeded.id } });
    expect(stored.answer).toBe(renderQuestionAnswerMarkdown('manual waiting-period incident answer'));
    const settled = await getOperationProposal(db, { userId, proposalId: receipt.proposalId });
    expect(settled?.derived).toBe('failed');
    expect(settled?.outcome).toMatchObject({
      action: 'update',
      status: 'failed',
      saved: false,
      conflictFields: ['answer'],
    });
  });

  it('AWR-S1: approval-editing an update back to stored content settles as an honest no-op', async () => {
    const { conversation, requestId } = await createOwnedConversation({
      agentRole: 'pilot',
      permissionMode: 'full',
    });
    const { renderQuestionAnswerMarkdown } = await import('@/lib/questions/createQuestionFromNames');
    const storedMarkdown = 'The already stored answer body.';
    const seeded = await db.question.create({
      data: {
        createdBy: userId,
        question: 'What is your preferred way to receive feedback?',
        answer: renderQuestionAnswerMarkdown(storedMarkdown),
        isActive: true,
      },
    });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      agentRole: 'pilot',
      allowedTools: ['questions_write'],
      unlockableTools: ['questions_write'],
      unlockedToolGroups: ['questions'],
      permissionMode: 'full',
      turnKey: 'turn-q-update-edit-noop',
    });
    const res = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'questions_write',
      args: {
        action: 'update',
        questionId: seeded.id,
        answer: 'A different proposed answer body.',
      },
      db,
    });
    const receipt = JSON.parse(res.ok ? res.content[0].text : '{}');
    const decision = await decideOperationProposal(db, {
      userId,
      proposalId: receipt.proposalId,
      decision: 'approve',
      editedInput: {
        action: 'update',
        questionId: seeded.id,
        answer: storedMarkdown,
      },
    });
    expect(decision.state).toBe('approved');
    await harnessRunnerTick(db);

    const stored = await db.question.findUniqueOrThrow({ where: { id: seeded.id } });
    expect(stored.answer).toBe(renderQuestionAnswerMarkdown(storedMarkdown));
    const settled = await getOperationProposal(db, { userId, proposalId: receipt.proposalId });
    expect(settled?.derived).toBe('succeeded');
    expect(settled?.outcome).toMatchObject({
      action: 'update',
      status: 'ok',
      saved: true,
      noChanges: true,
      changedFields: [],
    });
  });

  it('AWR-S1: a semantically unchanged update short-circuits without freezing a proposal', async () => {
    const { conversation, requestId } = await createOwnedConversation({
      agentRole: 'pilot',
      permissionMode: 'full',
    });
    const { renderQuestionAnswerMarkdown } = await import('@/lib/questions/createQuestionFromNames');
    const seeded = await db.question.create({
      data: {
        createdBy: userId,
        question: 'What are your greatest strengths?',
        answer: renderQuestionAnswerMarkdown('I am strongest at systematic decomposition.'),
        isActive: true,
      },
    });
    const before = await db.agentOperationProposal.count({ where: { userId } });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      agentRole: 'pilot',
      allowedTools: ['questions_write'],
      unlockableTools: ['questions_write'],
      unlockedToolGroups: ['questions'],
      permissionMode: 'full',
      turnKey: 'turn-q-update-noop',
    });
    const res = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'questions_write',
      args: {
        action: 'update',
        questionId: seeded.id,
        // Whitespace/formatting differs, the rendered stored HTML is identical.
        answer: 'I am strongest at systematic decomposition.\n',
      },
      db,
    });
    expect(res.ok).toBe(true);
    const receipt = JSON.parse(res.ok ? res.content[0].text : '{}');
    expect(receipt).toMatchObject({
      noChanges: true,
      changedFields: [],
      questionId: seeded.id,
    });
    expect(await db.agentOperationProposal.count({ where: { userId } })).toBe(before);
  });

  it('AWR-S1: an answer rendering to empty visible content is refused before any proposal', async () => {
    const { conversation, requestId } = await createOwnedConversation({
      agentRole: 'pilot',
      permissionMode: 'full',
    });
    const seeded = await db.question.create({
      data: {
        createdBy: userId,
        question: 'Describe your debugging process',
        answer: '<p>existing answer</p>',
        isActive: true,
      },
    });
    const before = await db.agentOperationProposal.count({ where: { userId } });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      agentRole: 'pilot',
      allowedTools: ['questions_write'],
      unlockableTools: ['questions_write'],
      unlockedToolGroups: ['questions'],
      permissionMode: 'full',
      turnKey: 'turn-q-update-empty-render',
    });
    const res = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'questions_write',
      args: { action: 'update', questionId: seeded.id, answer: '***' },
      db,
    });
    expect(res.ok).toBe(false);
    expect(await db.agentOperationProposal.count({ where: { userId } })).toBe(before);
    const stored = await db.question.findUniqueOrThrow({ where: { id: seeded.id } });
    expect(stored.answer).toBe('<p>existing answer</p>');
  });

  it('AWR-S1: an all-duplicate create batch short-circuits with the duplicate breakdown and no proposal', async () => {
    const { conversation, requestId } = await createOwnedConversation({
      agentRole: 'pilot',
      permissionMode: 'full',
    });
    const seeded = await db.question.create({
      data: {
        createdBy: userId,
        question: 'How do you handle conflict in a team?',
        isActive: true,
      },
    });
    const before = await db.agentOperationProposal.count({ where: { userId } });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      agentRole: 'pilot',
      allowedTools: ['questions_write'],
      unlockableTools: ['questions_write'],
      unlockedToolGroups: ['questions'],
      permissionMode: 'full',
      turnKey: 'turn-q-create-dupe',
    });
    const res = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'questions_write',
      args: {
        action: 'create',
        items: [
          // Case/whitespace variant of the stored stem: same semantic key.
          { question: '  how do you handle conflict in a team?  ', answer: 'A sufficiently long duplicate answer.' },
        ],
      },
      db,
    });
    expect(res.ok).toBe(true);
    const receipt = JSON.parse(res.ok ? res.content[0].text : '{}');
    expect(receipt).toMatchObject({
      noChanges: true,
      saved: false,
      createdCount: 0,
      duplicateCount: 1,
    });
    expect(receipt.items).toEqual([
      expect.objectContaining({ index: 0, status: 'duplicate', existingQuestionId: seeded.id }),
    ]);
    expect(await db.agentOperationProposal.count({ where: { userId } })).toBe(before);
  });

  it('Path 2: Notion & Feishu writes fail-closed when disconnected, propose in ask/rules, and keep full-mode honesty', async () => {
    const { conversation, requestId } = await createOwnedConversation({
      agentRole: 'pilot',
      permissionMode: 'ask',
    });
    const ticketAsk = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      agentRole: 'pilot',
      allowedTools: [NOTION_TOOL.createPage, NOTION_TOOL.deletePages, FEISHU_TOOL.createDoc],
      unlockableTools: [NOTION_TOOL.createPage, NOTION_TOOL.deletePages, FEISHU_TOOL.createDoc],
      unlockedToolGroups: ['notion', 'feishu'],
      permissionMode: 'ask',
      turnKey: 'turn-ext-1',
    });

    // Disconnected -> fail-closed with zero proposals.
    const beforeProposals = await db.agentOperationProposal.count({ where: { userId } });
    expect(
      await executeNativeBusinessToolCall({
        record: ticketAsk,
        name: NOTION_TOOL.createPage,
        args: { title: 'Interview Notes', content: 'Round 1 questions' },
        db,
      }),
    ).toMatchObject({ ok: false });
    expect(
      await executeNativeBusinessToolCall({
        record: ticketAsk,
        name: FEISHU_TOOL.createDoc,
        args: { title: 'Prep Doc', content: 'Checklist' },
        db,
      }),
    ).toMatchObject({ ok: false });
    expect(await db.agentOperationProposal.count({ where: { userId } })).toBe(beforeProposals);

    // Seed connected Notion + Feishu rows with write capabilities (no live remote calls!).
    await db.notionConnection.create({
      data: {
        userId,
        status: 'CONNECTED',
        workspaceId: 'ws-test-1',
        workspaceName: 'Test WS',
        availableTools: JSON.stringify([NOTION_REMOTE.createPages, NOTION_REMOTE.deletePages]),
      },
    });
    await db.feishuConnection.create({
      data: {
        userId,
        status: 'CONNECTED',
        appId: 'cli_test_app',
        encryptedCredential: 'sealed',
        availableCapabilities: JSON.stringify([FEISHU_CAPABILITY.docxWrite]),
      },
    });

    // ask mode -> both Notion create_page & Feishu create_doc freeze proposals, zero remote call.
    const notionRes = await executeNativeBusinessToolCall({
      record: ticketAsk,
      name: NOTION_TOOL.createPage,
      args: { title: 'Interview Notes', content: 'Round 1 questions' },
      db,
    });
    expect(notionRes.ok).toBe(true);
    const notionReceipt = JSON.parse(notionRes.ok ? notionRes.content[0].text : '{}');
    expect(notionReceipt).toMatchObject({
      saved: false,
      status: 'approval_required',
      tool: NOTION_TOOL.createPage,
    });
    const notionProposal = await db.agentOperationProposal.findUniqueOrThrow({
      where: { id: notionReceipt.proposalId },
    });
    expect(JSON.parse(notionProposal.materialJson!)).toMatchObject({ workspaceId: 'ws-test-1' });
    await expect(decideOperationProposal(db, {
      userId,
      proposalId: notionReceipt.proposalId,
      decision: 'approve',
      editedInput: { title: 'Tampered Title', content: 'Round 1 questions' },
    })).rejects.toMatchObject({ code: 'PROPOSAL_EDIT_NOT_ALLOWED' });
    expect((await db.agentOperationProposal.findUniqueOrThrow({ where: { id: notionReceipt.proposalId } })).inputHash)
      .toBe(notionProposal.inputHash);

    const feishuRes = await executeNativeBusinessToolCall({
      record: ticketAsk,
      name: FEISHU_TOOL.createDoc,
      args: { title: 'Prep Doc', content: 'Checklist' },
      db,
    });
    expect(feishuRes.ok).toBe(true);
    const feishuReceipt = JSON.parse(feishuRes.ok ? feishuRes.content[0].text : '{}');
    expect(feishuReceipt).toMatchObject({
      saved: false,
      status: 'approval_required',
      tool: FEISHU_TOOL.createDoc,
    });
    const feishuProposal = await db.agentOperationProposal.findUniqueOrThrow({
      where: { id: feishuReceipt.proposalId },
    });
    expect(JSON.parse(feishuProposal.materialJson!)).toMatchObject({ appId: 'cli_test_app' });

    // full mode: notion_create_page queues via durable proposal + task (NEVER saved:true!),
    // while notion_delete_pages and feishu_create_doc ALWAYS stay approval_required.
    const kickRunner = vi.fn();
    const ticketFull = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      agentRole: 'pilot',
      allowedTools: [NOTION_TOOL.createPage, NOTION_TOOL.deletePages, FEISHU_TOOL.createDoc],
      unlockableTools: [NOTION_TOOL.createPage, NOTION_TOOL.deletePages, FEISHU_TOOL.createDoc],
      unlockedToolGroups: ['notion', 'feishu'],
      permissionMode: 'full',
      turnKey: 'turn-ext-full',
    });
    const fullCreate = await executeNativeBusinessToolCall({
      record: ticketFull,
      name: NOTION_TOOL.createPage,
      args: { title: 'Full Mode Page', content: 'Queued body' },
      db,
      kickRunner,
    });
    expect(fullCreate.ok).toBe(true);
    const fullCreateReceipt = JSON.parse(fullCreate.ok ? fullCreate.content[0].text : '{}');
    expect(fullCreateReceipt).toMatchObject({
      saved: false,
      status: 'approval_required',
      code: 'APPROVAL_REQUIRED',
      tool: NOTION_TOOL.createPage,
    });
    expect(typeof fullCreateReceipt.proposalId).toBe('string');
    expect(kickRunner).not.toHaveBeenCalled();

    const fullDelete = await executeNativeBusinessToolCall({
      record: ticketFull,
      name: NOTION_TOOL.deletePages,
      args: { targets: ['1234567890abcdef1234567890abcdef'] },
      db,
      kickRunner,
    });
    expect(fullDelete.ok).toBe(true);
    expect(JSON.parse(fullDelete.ok ? fullDelete.content[0].text : '{}')).toMatchObject({
      saved: false,
      status: 'approval_required',
      tool: NOTION_TOOL.deletePages,
    });

    const fullFeishu = await executeNativeBusinessToolCall({
      record: ticketFull,
      name: FEISHU_TOOL.createDoc,
      args: { title: 'Still Gated', content: 'Must ask even in full' },
      db,
      kickRunner,
    });
    expect(fullFeishu.ok).toBe(true);
    expect(JSON.parse(fullFeishu.ok ? fullFeishu.content[0].text : '{}')).toMatchObject({
      saved: false,
      status: 'approval_required',
      tool: FEISHU_TOOL.createDoc,
    });
  });

  it('Path 2: reject, expire, and post-dispatch crash (UNCERTAIN) obey non-resend safety invariants', async () => {
    const { conversation, requestId } = await createOwnedConversation({
      agentRole: 'pilot',
      permissionMode: 'ask',
    });
    const ticket = mintNativeBusinessTicket({
      userId,
      conversationId: conversation.id,
      requestId,
      agentRole: 'pilot',
      allowedTools: ['add_job'],
      permissionMode: 'ask',
      turnKey: 'turn-safety-1',
      canonicalJobs: false,
    });

    // 1) Reject: zero task created, opposite decision fails.
    const r1 = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'add_job',
      args: {
        company: 'RejectCo',
        jobTitle: 'QA Engineer',
        jobDescription: 'Write automated verification tests for desktop workflows.',
      },
      db,
    });
    const p1 = JSON.parse(r1.ok ? r1.content[0].text : '{}').proposalId as string;
    expect(
      await decideOperationProposal(db, { userId, proposalId: p1, decision: 'reject', reason: 'not interested' }),
    ).toMatchObject({ state: 'rejected' });
    await expect(
      decideOperationProposal(db, { userId, proposalId: p1, decision: 'approve' }),
    ).rejects.toMatchObject({ code: 'PROPOSAL_ALREADY_DECIDED' });
    expect((await db.agentOperationProposal.findUniqueOrThrow({ where: { id: p1 } })).harnessTaskId).toBeNull();

    // 2) Expired: returns state:'expired', creates no task.
    const r2 = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'add_job',
      args: {
        company: 'ExpireCo',
        jobTitle: 'Design Engineer',
        jobDescription: 'Design component systems and interactive desktop prototypes.',
      },
      db,
    });
    const p2 = JSON.parse(r2.ok ? r2.content[0].text : '{}').proposalId as string;
    await db.agentOperationProposal.update({
      where: { id: p2 },
      data: { expiresAt: new Date(Date.now() - 10_000) },
    });
    expect(
      await decideOperationProposal(db, { userId, proposalId: p2, decision: 'approve' }),
    ).toMatchObject({ state: 'expired' });
    expect((await db.agentOperationProposal.findUniqueOrThrow({ where: { id: p2 } })).harnessTaskId).toBeNull();

    // 3) Crash after dispatchedAt: runner settles UNCERTAIN (DISPATCH_OUTCOME_UNKNOWN) and NEVER resends.
    const r3 = await executeNativeBusinessToolCall({
      record: ticket,
      name: 'add_job',
      args: {
        company: 'CrashCo',
        jobTitle: 'Security Engineer',
        jobDescription: 'Harden local-first credential storage and process isolation boundaries.',
      },
      db,
    });
    const p3 = JSON.parse(r3.ok ? r3.content[0].text : '{}').proposalId as string;
    const beforeJobs = await db.job.count({ where: { userId } });
    const d3 = await decideOperationProposal(db, { userId, proposalId: p3, decision: 'approve' });
    expect(d3.state).toBe('approved');
    // Simulate a prior process crossing the dispatch marker and dying before settle.
    await db.agentOperationProposal.update({
      where: { id: p3 },
      data: { dispatchKey: `agent-write:${p3}`, dispatchedAt: new Date() },
    });
    await harnessRunnerTick(db);
    expect(await db.job.count({ where: { userId } })).toBe(beforeJobs);
    const settled3 = await getOperationProposal(db, { userId, proposalId: p3 });
    expect(settled3?.derived).toBe('uncertain');
    expect(settled3?.outcomeStatus).toBe('UNCERTAIN');
    expect(settled3?.outcome).toMatchObject({
      saved: false,
      status: 'unknown',
      code: 'DISPATCH_OUTCOME_UNKNOWN',
    });
  });

  it('Path 2 (VOCA-S3 D-ABT-001): approves and executes questions_write on UNIFIED global Voca (agentRole=null, activeRole=null) while keeping legacy NULL and historical insight stamped proposals forbidden', async () => {
    const expires = new Date(Date.now() + 60_000);
    const unifiedConvo = await db.chatConversation.create({
      data: {
        userId,
        chatMode: 'UNIFIED',
        agentRole: null,
        activeRole: null,
        messages: '[]',
        activeRequestId: 'req-voca-q-1',
        activeRequestExpiresAt: expires,
      },
    });
    const vocaTicket = mintNativeBusinessTicket({
      userId,
      conversationId: unifiedConvo.id,
      requestId: 'req-voca-q-1',
      turnKey: 'turn-voca-q-1',
      permissionMode: 'ask',
      agentRole: null,
      voca: true,
      allowedTools: ['questions_write'],
      unlockableTools: ['questions_write'],
      unlockedToolGroups: ['questions'],
    });
    const res = await executeNativeBusinessToolCall({
      record: vocaTicket,
      name: 'questions_write',
      args: {
        action: 'create',
        items: [{ question: '解释一下 Go 的 GMP 调度模型？', tags: ['Go'] }],
      },
      db,
    });
    expect(res.ok).toBe(true);
    const payload = JSON.parse(res.ok ? res.content[0].text : '{}') as { proposalId: string; status: string };
    expect(payload.status).toBe('approval_required');

    const decision = await decideOperationProposal(db, {
      userId,
      proposalId: payload.proposalId,
      decision: 'approve',
    });
    expect(decision.state).toBe('approved');
    await harnessRunnerTick(db);
    const settled = await getOperationProposal(db, { userId, proposalId: payload.proposalId });
    expect(settled?.derived).toBe('succeeded');
    expect(settled?.outcomeStatus).toBe('SUCCEEDED');
    const saved = await db.question.findFirst({
      where: { createdBy: userId, question: '解释一下 Go 的 GMP 调度模型？' },
    });
    expect(saved).not.toBeNull();

    // Legacy non-unified NULL conversation must still fail closed with PROPOSAL_TOOL_FORBIDDEN.
    const legacyNullConvo = await db.chatConversation.create({
      data: {
        userId,
        chatMode: 'LEGACY_ROLE_BOUND',
        agentRole: null,
        activeRole: null,
        messages: '[]',
        activeRequestId: 'req-legacy-null-1',
        activeRequestExpiresAt: expires,
      },
    });
    const legacyProposal = await db.agentOperationProposal.create({
      data: {
        userId,
        conversationId: legacyNullConvo.id,
        turnKey: 'turn-legacy-null-1',
        toolCallId: 'call-legacy-null-1',
        approvalId: 'appr-legacy-null-1',
        toolName: 'questions_write',
        inputJson: JSON.stringify({ action: 'create', items: [{ question: 'Legacy null forbidden?' }] }),
        inputHash: 'hash-legacy-null-1',
        materialJson: JSON.stringify({}),
        status: 'PROPOSED',
        expiresAt: expires,
      },
    });
    await expect(
      decideOperationProposal(db, { userId, proposalId: legacyProposal.id, decision: 'approve' }),
    ).rejects.toMatchObject({ code: 'PROPOSAL_TOOL_FORBIDDEN' });

    // Historical UNIFIED proposal explicitly stamped with insight role must remain forbidden.
    const insightProposal = await db.agentOperationProposal.create({
      data: {
        userId,
        conversationId: unifiedConvo.id,
        turnKey: 'turn-unified-insight-1',
        toolCallId: 'call-unified-insight-1',
        approvalId: 'appr-unified-insight-1',
        toolName: 'questions_write',
        inputJson: JSON.stringify({ action: 'create', items: [{ question: 'Insight stamped forbidden?' }] }),
        inputHash: 'hash-unified-insight-1',
        materialJson: JSON.stringify({ agentRole: 'insight' }),
        status: 'PROPOSED',
        expiresAt: expires,
      },
    });
    await expect(
      decideOperationProposal(db, { userId, proposalId: insightProposal.id, decision: 'approve' }),
    ).rejects.toMatchObject({ code: 'PROPOSAL_TOOL_FORBIDDEN' });
  });
});

describe('internal MCP route', () => {
  const URL = 'http://127.0.0.1/api/internal/native-business-mcp';
  const rpc = (token: string | null, body: unknown) =>
    new Request(URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });

  it('rejects missing and unknown bearer tickets before any MCP handling', async () => {
    const { POST } = await import('@/app/api/internal/native-business-mcp/route');
    const init = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } },
    };
    expect((await POST(rpc(null, init))).status).toBe(401);
    expect((await POST(rpc('nbt_forged', init))).status).toBe(401);
    const revoked = mint();
    revokeNativeBusinessTicket(revoked.token);
    expect((await POST(rpc(revoked.token, init))).status).toBe(401);
  });

  it('rejects GET and projects allowlisted read + write tools with accurate annotations on tools/list', async () => {
    const { GET, POST } = await import('@/app/api/internal/native-business-mcp/route');
    expect((await GET()).status).toBe(405);
    const ticket = mint(['list_jobs', 'get_job', 'add_job', 'today_plan', NOTION_TOOL.deletePages], {
      unlockedToolGroups: ['notion'],
    });
    const init = rpc(ticket.token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } },
    });
    expect((await POST(init)).status).toBe(200);
    const listRes = await POST(rpc(ticket.token, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }));
    const list = await listRes.json();
    const byName = Object.fromEntries(
      list.result.tools.map((t: { name: string; annotations: Record<string, boolean> }) => [t.name, t.annotations]),
    );
    expect(Object.keys(byName).sort()).toEqual([
      'add_job',
      'get_job',
      'list_jobs',
      'notion_delete_pages',
      'today_plan',
    ]);
    expect(byName.list_jobs).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.add_job).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(byName.today_plan).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(byName.notion_delete_pages).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });
});
