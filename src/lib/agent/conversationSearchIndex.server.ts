import "server-only";
/**
 * M3 cross-session scenario search — index lifecycle (contract 3B, BD-ARCHIVE D6).
 *
 * `ConversationSearchMirror` holds the extracted searchable text for
 * unarchived conversations and saved interview debriefs. The FTS5 trigram
 * virtual table and its row-level sync triggers live in the raw migration;
 * every write here flows through ordinary SQL and the triggers keep the FTS
 * index consistent inside the same transaction.
 *
 * Indexed fields (3B):
 * - conversations: title, M1 rolling summary (ConversationSummary.text),
 *   user messages and assistant final visible text. NEVER tool outputs,
 *   system prompts, hidden reasoning, or extracted file contents.
 * - interview debriefs: reflectionText + Q&A items + related company and
 *   job names.
 *
 * Archive isolation (D6): archiving a conversation OR its associated job
 * physically removes the affected mirror rows (the triggers remove the FTS
 * entries in the same transaction). Explicit restore rebuilds; hard delete
 * removes. Old databases are filled by a lazy low-priority backfill that
 * decodes gzip history once without mutating stored messages.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import type { UIMessage } from "ai";
import { decodeHistory } from "./historyCodec";
import { referencedHistoryJobs } from "./historyMaintenance";

export const SEARCH_DOC_KIND = {
  conversation: "conversation",
  interviewDebrief: "interview_debrief",
} as const;
export type SearchDocKind = (typeof SEARCH_DOC_KIND)[keyof typeof SEARCH_DOC_KIND];

export function conversationSearchDocId(conversationId: string): string {
  return `conv:${conversationId}`;
}
export function debriefSearchDocId(detailId: string): string {
  return `debrief:${detailId}`;
}

type Db = PrismaClient | Prisma.TransactionClient;

/** Bound on one mirror row's extracted text — plenty for any real transcript. */
const MAX_DOC_CHARS = 400_000;
/** Per-tick backfill bounds — the lazy pass stays a low-priority background task. */
const BACKFILL_USER_BATCH = 50;
const BACKFILL_TICK_USERS = 10;

type MessagePart = { type: string; text?: unknown; data?: { text?: unknown } };

/** Visible text only: user text + user-supplied pastes + assistant final text. */
export function visibleMessageText(message: { role: string; parts?: unknown[] }): string[] {
  if (message.role !== "user" && message.role !== "assistant") return [];
  const out: string[] = [];
  for (const raw of message.parts ?? []) {
    const part = raw as MessagePart;
    if (part.type === "text" && typeof part.text === "string") {
      out.push(part.text);
    } else if (part.type === "data-paste" && message.role === "user" && typeof part.data?.text === "string") {
      out.push(part.data.text);
    }
  }
  return out;
}

export function conversationIndexContent(input: {
  title: string | null;
  summaryText?: string | null;
  messages: UIMessage[];
}): string {
  const chunks: string[] = [];
  if (input.title?.trim()) chunks.push(input.title.trim());
  if (input.summaryText?.trim()) chunks.push(input.summaryText.trim());
  for (const message of input.messages) chunks.push(...visibleMessageText(message));
  return chunks.join("\n").slice(0, MAX_DOC_CHARS);
}

export function debriefIndexContent(input: {
  companyLabel?: string | null;
  opportunityTitle?: string | null;
  stepLabel?: string | null;
  reflectionText?: string | null;
  items: Array<{ questionText: string; answerNotes: string | null }>;
}): string {
  const chunks: string[] = [];
  if (input.companyLabel?.trim()) chunks.push(input.companyLabel.trim());
  if (input.opportunityTitle?.trim()) chunks.push(input.opportunityTitle.trim());
  if (input.stepLabel?.trim()) chunks.push(input.stepLabel.trim());
  if (input.reflectionText?.trim()) chunks.push(input.reflectionText.trim());
  for (const item of input.items) {
    if (item.questionText?.trim()) chunks.push(item.questionText.trim());
    if (item.answerNotes?.trim()) chunks.push(item.answerNotes.trim());
  }
  return chunks.join("\n").slice(0, MAX_DOC_CHARS);
}

async function removeSearchDoc(db: Db, docId: string): Promise<void> {
  await db.conversationSearchMirror.deleteMany({ where: { docId } });
}

/**
 * Rebuild one conversation's mirror row from its CURRENT stored state.
 * Purges the row instead when the conversation is archived or references an
 * archived job — D6 keeps archived content out of the index entirely.
 */
export async function refreshConversationSearchDoc(
  db: Db,
  input: { userId: string; conversationId: string },
): Promise<void> {
  const docId = conversationSearchDocId(input.conversationId);
  const row = await db.chatConversation.findFirst({
    where: { id: input.conversationId, userId: input.userId },
    select: { title: true, context: true, messages: true, archivedAt: true },
  });
  if (!row) return;
  if (row.archivedAt) {
    await removeSearchDoc(db, docId);
    return;
  }
  await upsertConversationSearchDoc(db, {
    userId: input.userId,
    conversationId: input.conversationId,
    title: row.title,
    context: row.context,
    rawMessages: row.messages,
  });
}

/**
 * Upsert one conversation mirror row from in-memory turn state — the request
 * lifecycle calls this inside its own write transaction so index and
 * transcript commit atomically. `rawMessages` is the stored (possibly gzip)
 * messages column.
 */
export async function upsertConversationSearchDoc(
  db: Db,
  input: {
    userId: string;
    conversationId: string;
    title: string | null;
    context: string | null;
    rawMessages: string;
  },
): Promise<void> {
  const docId = conversationSearchDocId(input.conversationId);
  const jobIds = referencedHistoryJobs(input.context, input.rawMessages);
  if (jobIds.length > 0) {
    const archived = await db.jobOpportunity.count({
      where: { userId: input.userId, id: { in: jobIds }, archivedAt: { not: null } },
    });
    if (archived > 0) {
      await removeSearchDoc(db, docId);
      return;
    }
  }
  const summary = await db.conversationSummary.findUnique({
    where: { conversationId: input.conversationId },
    select: { text: true },
  });
  let messages: UIMessage[];
  try {
    const parsed = JSON.parse(decodeHistory(input.rawMessages));
    messages = Array.isArray(parsed) ? (parsed as UIMessage[]) : [];
  } catch {
    messages = [];
  }
  const content = conversationIndexContent({
    title: input.title,
    summaryText: summary?.text,
    messages,
  });
  if (!content) {
    await removeSearchDoc(db, docId);
    return;
  }
  await db.conversationSearchMirror.upsert({
    where: { docId },
    create: {
      docId,
      userId: input.userId,
      kind: SEARCH_DOC_KIND.conversation,
      title: input.title,
      jobIds: JSON.stringify(jobIds),
      content,
    },
    update: {
      title: input.title,
      jobIds: JSON.stringify(jobIds),
      content,
    },
  });
}

/**
 * Rebuild one interview debrief's mirror row. Purges instead when the step,
 * attempt or opportunity was archived or the detail no longer exists.
 */
export async function refreshInterviewDebriefSearchDoc(
  db: Db,
  input: { userId: string; applicationProcessStepId: string },
): Promise<void> {
  const step = await db.applicationProcessStep.findFirst({
    where: { id: input.applicationProcessStepId, applicationAttempt: { userId: input.userId } },
    select: {
      label: true,
      interviewDetail: {
        select: {
          id: true,
          reflectionText: true,
          reflectionItems: {
            orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
            select: { questionText: true, answerNotes: true },
          },
        },
      },
      applicationAttempt: {
        select: {
          archivedAt: true,
          jobOpportunityId: true,
          jobOpportunity: {
            select: { title: true, archivedAt: true, company: { select: { label: true } } },
          },
        },
      },
    },
  });
  const detail = step?.interviewDetail;
  if (!step || !detail) return;
  const docId = debriefSearchDocId(detail.id);
  const attempt = step.applicationAttempt;
  if (attempt.archivedAt || attempt.jobOpportunity.archivedAt) {
    await removeSearchDoc(db, docId);
    return;
  }
  const content = debriefIndexContent({
    companyLabel: attempt.jobOpportunity.company.label,
    opportunityTitle: attempt.jobOpportunity.title,
    stepLabel: step.label,
    reflectionText: detail.reflectionText,
    items: detail.reflectionItems,
  });
  if (!content) {
    await removeSearchDoc(db, docId);
    return;
  }
  const jobIds = JSON.stringify([attempt.jobOpportunityId]);
  await db.conversationSearchMirror.upsert({
    where: { docId },
    create: {
      docId,
      userId: input.userId,
      kind: SEARCH_DOC_KIND.interviewDebrief,
      title: `${attempt.jobOpportunity.company.label} ${attempt.jobOpportunity.title}`.trim() || step.label,
      jobIds,
      content,
    },
    update: {
      title: `${attempt.jobOpportunity.company.label} ${attempt.jobOpportunity.title}`.trim() || step.label,
      jobIds,
      content,
    },
  });
}

/**
 * Rebuild a debrief mirror row by its detail id — used when the owning step
 * was hard-deleted (the cascade already removed the detail, so this is a
 * plain purge) and by save paths that know the detail id.
 */
export async function removeInterviewDebriefSearchDoc(
  db: Db,
  input: { detailId?: string; applicationProcessStepId?: string },
): Promise<void> {
  let detailId = input.detailId;
  if (!detailId && input.applicationProcessStepId) {
    const detail = await db.applicationInterviewDetail.findUnique({
      where: { applicationProcessStepId: input.applicationProcessStepId },
      select: { id: true },
    });
    detailId = detail?.id;
  }
  if (detailId) await removeSearchDoc(db, debriefSearchDocId(detailId));
}

/**
 * D6 job-archive cascade: physically remove every mirror doc whose recorded
 * job references include this opportunity — debriefs under it AND
 * conversations that mention it.
 */
export async function purgeSearchDocsForOpportunity(
  db: Db,
  input: { userId: string; jobOpportunityId: string },
): Promise<void> {
  await db.$executeRaw`
    DELETE FROM "ConversationSearchMirror"
    WHERE "userId" = ${input.userId}
      AND EXISTS (
        SELECT 1 FROM json_each("ConversationSearchMirror"."jobIds") je
        WHERE je.value = ${input.jobOpportunityId}
      )`;
}

/** Wipe a user's derived docs — restore replaces their business state wholesale. */
export async function purgeUserSearchDocs(db: Db, userId: string): Promise<void> {
  await db.conversationSearchMirror.deleteMany({ where: { userId } });
}

/**
 * Index the mirror-missing unarchived docs of one user. Used by the lazy
 * backfill, by job unarchive (a purged doc is exactly "missing"), and by the
 * post-restore rebuild. Self-correcting: docs referencing a still-archived
 * job are skipped by the refresh path itself.
 */
export async function backfillUserSearchIndex(
  db: Db,
  userId: string,
  limitPerKind = 200,
): Promise<number> {
  const conversations = await db.$queryRaw<Array<{ id: string }>>`
    SELECT c.id FROM "ChatConversation" c
    LEFT JOIN "ConversationSearchMirror" m ON m."docId" = 'conv:' || c.id
    WHERE m."docId" IS NULL AND c."userId" = ${userId} AND c."archivedAt" IS NULL
    ORDER BY c."updatedAt" DESC
    LIMIT ${limitPerKind}`;
  let indexed = 0;
  for (const { id } of conversations) {
    await refreshConversationSearchDoc(db, { userId, conversationId: id });
    indexed += 1;
  }
  const steps = await db.$queryRaw<Array<{ id: string }>>`
    SELECT s.id FROM "ApplicationInterviewDetail" d
    JOIN "ApplicationProcessStep" s ON s.id = d."applicationProcessStepId"
    JOIN "ApplicationAttempt" a ON a.id = s."applicationAttemptId"
    JOIN "JobOpportunity" o ON o.id = a."jobOpportunityId"
    LEFT JOIN "ConversationSearchMirror" m ON m."docId" = 'debrief:' || d.id
    WHERE m."docId" IS NULL AND a."userId" = ${userId}
      AND a."archivedAt" IS NULL AND o."archivedAt" IS NULL
    ORDER BY d."updatedAt" DESC
    LIMIT ${limitPerKind}`;
  for (const { id } of steps) {
    await refreshInterviewDebriefSearchDoc(db, { userId, applicationProcessStepId: id });
    indexed += 1;
  }
  return indexed;
}

/**
 * One lazy low-priority backfill pass: a bounded set of users with any
 * mirror-missing docs, each bounded in turn. Old databases catch up over a
 * few ticks; gzip-compressed conversations are decoded once for extraction
 * without touching their stored bytes.
 */
export async function backfillSearchIndexTick(
  db?: Db,
  limitPerKind = BACKFILL_USER_BATCH,
): Promise<number> {
  const client: Db = db ?? (await import("@/lib/db")).default;
  const users = await client.$queryRaw<Array<{ userId: string }>>`
    SELECT c."userId" FROM "ChatConversation" c
    LEFT JOIN "ConversationSearchMirror" m ON m."docId" = 'conv:' || c.id
    WHERE m."docId" IS NULL AND c."archivedAt" IS NULL
    UNION
    SELECT a."userId" FROM "ApplicationInterviewDetail" d
    JOIN "ApplicationProcessStep" s ON s.id = d."applicationProcessStepId"
    JOIN "ApplicationAttempt" a ON a.id = s."applicationAttemptId"
    JOIN "JobOpportunity" o ON o.id = a."jobOpportunityId"
    LEFT JOIN "ConversationSearchMirror" m ON m."docId" = 'debrief:' || d.id
    WHERE m."docId" IS NULL AND a."archivedAt" IS NULL AND o."archivedAt" IS NULL
    LIMIT ${BACKFILL_TICK_USERS}`;
  let indexed = 0;
  for (const { userId } of users) {
    indexed += await backfillUserSearchIndex(client, userId, limitPerKind);
  }
  return indexed;
}

const globals = globalThis as typeof globalThis & {
  searchIndexBackfillTimer?: ReturnType<typeof setInterval>;
  searchIndexBackfillBusy?: boolean;
};

/** Lazy low-priority backfill for pre-M3 databases — started from instrumentation. */
export function startConversationSearchIndexBackfill() {
  if (globals.searchIndexBackfillTimer || process.env.NEXT_PHASE === "phase-production-build") return;
  const tick = async () => {
    if (globals.searchIndexBackfillBusy) return;
    globals.searchIndexBackfillBusy = true;
    try {
      await backfillSearchIndexTick();
    } catch {
      console.warn("Conversation search index backfill unavailable; will retry.");
    } finally {
      globals.searchIndexBackfillBusy = false;
    }
  };
  globals.searchIndexBackfillTimer = setInterval(() => void tick(), 5 * 60_000);
  globals.searchIndexBackfillTimer.unref?.();
  void tick();
}
