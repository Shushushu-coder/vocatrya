import "server-only";
/**
 * M3 cross-session scenario search — read path (contract 3A/3C).
 *
 * Trigram FTS5 over the mirror handles every term of >= 3 chars (CJK and
 * Latin alike). Shorter terms — typical two-character Chinese words — cannot
 * produce trigram tokens, so they fall back to a bounded LIKE on the same
 * mirror table (userId + LIMIT only). Both paths merge and dedupe.
 *
 * The mirror already carries D6 archive isolation: archived conversations,
 * conversations referencing archived jobs, and debriefs under archived
 * opportunities are physically absent, so the query never needs an archive
 * join — it is structurally impossible to hit archived content.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import { SEARCH_DOC_KIND } from "./conversationSearchIndex.server";

type Db = PrismaClient | Prisma.TransactionClient;

export type PastConversationsSearchScope = "all" | "conversations" | "interview_debriefs";

export type PastConversationSearchHit = {
  docId: string;
  kind: "conversation" | "interview_debrief";
  /** conversationId for kind=conversation, interview detail id for debriefs. */
  sourceId: string;
  title: string | null;
  snippet: string;
  jobIds: string[];
};

export type PastConversationsSearchOutput =
  | { status: "ok"; query: string; results: PastConversationSearchHit[]; truncated: boolean }
  | { status: "unavailable"; reason: string };

const FTS_TABLE = "ConversationSearchFts";
const MIRROR_TABLE = "ConversationSearchMirror";
/** Contract 3C: per-hit snippet and total output bounds. */
const SNIPPET_MAX_CHARS = 300;
const OUTPUT_MAX_CHARS = 4_000;
const SEARCH_MAX_LIMIT = 8;
const SEARCH_DEFAULT_LIMIT = 5;
/** FTS candidate cap before JS-side term-coverage ranking. */
const FTS_FETCH_LIMIT = 40;
const MAX_TERMS = 8;

const TERM_SPLIT = /[\s,，。.!！?？;；:：、'‘’"“”()（）[\]【】{}<>《》/\\|@#$%^&*~`_=+\-　]+/u;
const WORD_CHAR = /[\p{L}\p{N}]/u;

function charLen(text: string): number {
  return Array.from(text).length;
}

function extractTerms(query: string): { ftsTerms: string[]; likeTerms: string[] } {
  const terms = [
    ...new Set(
      query
        .split(TERM_SPLIT)
        .map((term) => term.trim())
        .filter((term) => term.length > 0 && WORD_CHAR.test(term)),
    ),
  ].slice(0, MAX_TERMS);
  const ftsTerms: string[] = [];
  const likeTerms: string[] = [];
  for (const term of terms) {
    (charLen(term) >= 3 ? ftsTerms : likeTerms).push(term);
  }
  return { ftsTerms, likeTerms };
}

function ftsMatchExpression(terms: string[]): string {
  // Each term becomes a quoted phrase (trigram substring semantics). Double
  // quotes inside a term are escaped the FTS5 way.
  return terms.map((term) => `"${term.replace(/"/g, '""')}"`).join(" OR ");
}

type MirrorRow = {
  docId: string;
  kind: string;
  title: string | null;
  jobIds: string;
  content: string;
  updatedAt: string;
};

function kindFilter(scope: PastConversationsSearchScope): string[] {
  if (scope === "conversations") return [SEARCH_DOC_KIND.conversation];
  if (scope === "interview_debriefs") return [SEARCH_DOC_KIND.interviewDebrief];
  return [SEARCH_DOC_KIND.conversation, SEARCH_DOC_KIND.interviewDebrief];
}

function matchedTermCount(content: string, lowerTerms: string[]): number {
  const haystack = content.toLocaleLowerCase();
  let hits = 0;
  for (const term of lowerTerms) {
    if (haystack.includes(term)) hits += 1;
  }
  return hits;
}

function buildSnippet(content: string, lowerTerms: string[]): string {
  const chars = Array.from(content);
  if (chars.length <= SNIPPET_MAX_CHARS) return content;
  const haystack = content.toLocaleLowerCase();
  let firstUtf16 = -1;
  for (const term of lowerTerms) {
    const at = haystack.indexOf(term);
    if (at >= 0 && (firstUtf16 < 0 || at < firstUtf16)) firstUtf16 = at;
  }
  const center = firstUtf16 > 0 ? Array.from(content.slice(0, firstUtf16)).length : 0;
  const start = Math.max(
    0,
    Math.min(center - Math.floor(SNIPPET_MAX_CHARS / 2), chars.length - SNIPPET_MAX_CHARS),
  );
  const snippet = chars.slice(start, start + SNIPPET_MAX_CHARS).join("");
  return `${start > 0 ? "…" : ""}${snippet}${start + SNIPPET_MAX_CHARS < chars.length ? "…" : ""}`;
}

function sourceIdOf(docId: string): string {
  return docId.replace(/^conv:|^debrief:/, "");
}

async function ftsTableExists(db: Db): Promise<boolean> {
  const rows = await db.$queryRaw<Array<{ name: string }>>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FTS_TABLE}`;
  return rows.length > 0;
}

/**
 * search_past_conversations read path. Read-only, userId-scoped, excludes the
 * current conversation, honors scope/jobId/limit and the 300/4000 char caps.
 */
export async function searchPastConversations(
  input: {
    userId: string;
    query: string;
    scope?: PastConversationsSearchScope;
    jobId?: string;
    limit?: number;
    excludeConversationId?: string | null;
  },
  db: Db = prisma,
): Promise<PastConversationsSearchOutput> {
  const query = input.query.trim();
  if (!query) return { status: "ok", query: input.query, results: [], truncated: false };
  const scope = input.scope ?? "all";
  const kinds = kindFilter(scope);
  const limit = Math.min(Math.max(input.limit ?? SEARCH_DEFAULT_LIMIT, 1), SEARCH_MAX_LIMIT);
  const excludeDocId = input.excludeConversationId ? `conv:${input.excludeConversationId}` : "";
  const { ftsTerms, likeTerms } = extractTerms(query);
  const allTerms = [...ftsTerms, ...likeTerms];
  if (allTerms.length === 0) return { status: "ok", query: input.query, results: [], truncated: false };

  const kindList = kinds.map((k) => `'${k}'`).join(", ");
  const jobClause = input.jobId
    ? `AND EXISTS (SELECT 1 FROM json_each(m."jobIds") je WHERE je.value = ?)`
    : "";
  const jobArgs = input.jobId ? [input.jobId] : [];

  const byDocId = new Map<string, MirrorRow>();
  try {
    if (ftsTerms.length > 0 && (await ftsTableExists(db))) {
      const match = ftsMatchExpression(ftsTerms);
      const rows = await db.$queryRawUnsafe<MirrorRow[]>(
        `SELECT m."docId", m."kind", m."title", m."jobIds", m."content", m."updatedAt"
         FROM "${FTS_TABLE}" f
         JOIN "${MIRROR_TABLE}" m ON m.rowid = f.rowid
         WHERE f."${FTS_TABLE}" MATCH ?
           AND m."userId" = ?
           AND m."kind" IN (${kindList})
           AND m."docId" != ?
           ${jobClause}
         ORDER BY f.rank
         LIMIT ${FTS_FETCH_LIMIT}`,
        match,
        input.userId,
        excludeDocId,
        ...jobArgs,
      );
      for (const row of rows) byDocId.set(row.docId, row);
    }
    if (likeTerms.length > 0) {
      const likeClauses = likeTerms.map(() => `m."content" LIKE '%' || ? || '%' ESCAPE '\\'`).join(" OR ");
      const rows = await db.$queryRawUnsafe<MirrorRow[]>(
        `SELECT m."docId", m."kind", m."title", m."jobIds", m."content", m."updatedAt"
         FROM "${MIRROR_TABLE}" m
         WHERE m."userId" = ?
           AND m."kind" IN (${kindList})
           AND m."docId" != ?
           ${jobClause}
           AND (${likeClauses})
         ORDER BY m."updatedAt" DESC
         LIMIT ${FTS_FETCH_LIMIT}`,
        input.userId,
        excludeDocId,
        ...jobArgs,
        ...likeTerms.map(escapeLike),
      );
      for (const row of rows) if (!byDocId.has(row.docId)) byDocId.set(row.docId, row);
    }
  } catch {
    return { status: "unavailable", reason: "Conversation search index is not available in this install." };
  }

  const lowerTerms = allTerms.map((term) => term.toLocaleLowerCase());
  const ranked = [...byDocId.values()]
    .map((row) => ({ row, coverage: matchedTermCount(row.content, lowerTerms) }))
    .sort((a, b) => {
      if (b.coverage !== a.coverage) return b.coverage - a.coverage;
      return b.row.updatedAt < a.row.updatedAt ? -1 : b.row.updatedAt > a.row.updatedAt ? 1 : 0;
    })
    .map((entry) => entry.row);

  const results: PastConversationSearchHit[] = [];
  let budget = OUTPUT_MAX_CHARS;
  let truncated = false;
  for (const row of ranked) {
    if (results.length >= limit) {
      truncated = true;
      break;
    }
    const snippet = buildSnippet(row.content, lowerTerms);
    const serialized = snippet.length + (row.title?.length ?? 0) + row.docId.length + 64;
    if (budget - serialized < 0) {
      truncated = true;
      break;
    }
    budget -= serialized;
    let jobIds: string[] = [];
    try {
      const parsed = JSON.parse(row.jobIds);
      if (Array.isArray(parsed)) jobIds = parsed.filter((v): v is string => typeof v === "string");
    } catch {
      jobIds = [];
    }
    results.push({
      docId: row.docId,
      kind: row.kind === SEARCH_DOC_KIND.interviewDebrief ? "interview_debrief" : "conversation",
      sourceId: sourceIdOf(row.docId),
      title: row.title,
      snippet,
      jobIds,
    });
  }
  return { status: "ok", query: input.query, results, truncated };
}

function escapeLike(term: string): string {
  return term.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}
