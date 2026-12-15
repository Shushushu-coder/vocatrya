import "server-only";

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import { resolveJobsReadFamily, type JobsReadFamily } from "@/lib/career/jobsReadDispatch";
import { resolveResumeReadFamily, type ResumeReadFamily } from "@/lib/career/resumeReadDispatch";
import { log } from "@/lib/telemetry";

export const WORKSPACE_SQL_ROW_LIMIT = 50;
export const WORKSPACE_SQL_ROW_PROBE_LIMIT = WORKSPACE_SQL_ROW_LIMIT + 1;
export const WORKSPACE_SQL_MAX_BYTES = 16 * 1024;
// Success metadata (status/counts/families/elapsed time) rides beside the
// rows in the same JSON tool result, so the row array budget keeps a small
// fixed reserve for that envelope.
const WORKSPACE_SQL_ROW_BYTES_BUDGET = WORKSPACE_SQL_MAX_BYTES - 512;
export const WORKSPACE_SQL_TIMEOUT_MS = 2000;
export const WORKSPACE_SQL_INPUT_MAX_CHARS = 4000;

export const WORKSPACE_SQL_VIEWS = [
  "v_active_jobs",
  "v_interviews",
  "v_questions",
  "v_tasks",
  "v_resumes",
] as const;

export type WorkspaceSqlViewName = (typeof WORKSPACE_SQL_VIEWS)[number];

/**
 * Public virtual-view schemas. The SQL CTEs project exactly these names; the
 * same list is returned on column errors so the model can repair in-loop.
 * userId is deliberately absent: ownership is bound server-side.
 */
export const WORKSPACE_SQL_VIEW_COLUMNS: Record<WorkspaceSqlViewName, readonly string[]> = {
  v_active_jobs: [
    "jobId",
    "jobFamily",
    "title",
    "company",
    "status",
    "location",
    "jobType",
    "workplaceType",
    "source",
    "jobUrl",
    "salaryRange",
    "deadlineAt",
    "deadlineOn",
    "deadlinePrecision",
    "applied",
    "description",
    "notes",
    "recruitmentCohort",
    "recruitmentBatch",
    "discoveryStatus",
    "sortOrder",
    "pinnedAt",
    "createdAt",
    "updatedAt",
  ],
  v_interviews: [
    "interviewId",
    "stepId",
    "interviewFamily",
    "jobId",
    "attemptId",
    "jobTitle",
    "company",
    "label",
    "status",
    "scheduledAt",
    "scheduledAtPrecision",
    "scheduledAtZone",
    "completedAt",
    "result",
    "notes",
    "format",
    "reflectionText",
    "reflectionCompletedAt",
    "createdAt",
  ],
  v_questions: [
    "questionId",
    "question",
    "answer",
    "folderId",
    "folderName",
    "category",
    "sourceKind",
    "locale",
    "tags",
    "createdVia",
    "createdAt",
    "updatedAt",
  ],
  v_tasks: [
    "taskId",
    "title",
    "description",
    "status",
    "priority",
    "percentComplete",
    "dueAt",
    "dueOn",
    "duePrecision",
    "activityType",
    "createdAt",
    "updatedAt",
  ],
  v_resumes: [
    "resumeId",
    "resumeFamily",
    "title",
    "targetJobId",
    "currentVersionId",
    "versionNumber",
    "versionStatus",
    "locale",
    "headerSnapshot",
    "contentText",
    "createdAt",
    "updatedAt",
    "frozenAt",
    "label",
  ],
};

type SqlToken = {
  kind: "word" | "quoted" | "string" | "number" | "punct";
  value: string;
  upper: string;
  depth: number;
};

export type WorkspaceSqlValidation =
  | { ok: true; sql: string; cteNames: string[] }
  | { ok: false; error: string };

function tokenizeWorkspaceSql(sql: string): SqlToken[] | { error: string } {
  const tokens: SqlToken[] = [];
  let depth = 0;
  let i = 0;
  const push = (kind: SqlToken["kind"], value: string) => {
    tokens.push({ kind, value, upper: value.toUpperCase(), depth });
  };
  while (i < sql.length) {
    const ch = sql[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") return { error: "SQL comments are not allowed." };
    if (ch === "/" && sql[i + 1] === "*") return { error: "SQL comments are not allowed." };
    if (ch === ";") return { error: "Only one SELECT statement is allowed; semicolons are not accepted." };
    if (ch === "?" || ch === ":" || ch === "@" || ch === "$") {
      return { error: "SQL bind parameters are not accepted in query_workspace_sql input." };
    }
    if (ch === "'") {
      const start = i;
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      if (i > sql.length || sql[i - 1] !== "'") return { error: "Unterminated SQL string literal." };
      push("string", sql.slice(start, i));
      continue;
    }
    if (ch === '"' || ch === "`") {
      const quote = ch;
      const start = i;
      i += 1;
      let value = "";
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            value += quote;
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        value += sql[i];
        i += 1;
      }
      if (!closed) return { error: "Unterminated quoted identifier." };
      void start;
      push("quoted", value);
      continue;
    }
    if (ch === "[") {
      i += 1;
      let value = "";
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === "]") {
          i += 1;
          closed = true;
          break;
        }
        value += sql[i];
        i += 1;
      }
      if (!closed) return { error: "Unterminated quoted identifier." };
      push("quoted", value);
      continue;
    }
    if (ch === "(") {
      push("punct", ch);
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ")") {
      depth -= 1;
      if (depth < 0) return { error: "Unbalanced parentheses in SQL." };
      push("punct", ch);
      i += 1;
      continue;
    }
    if (",.*+-/%=<>!|&~".includes(ch)) {
      push("punct", ch);
      i += 1;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < sql.length && /[0-9A-Fa-fxX._]/.test(sql[i])) i += 1;
      push("number", sql.slice(start, i));
      continue;
    }
    const start = i;
    while (i < sql.length) {
      const c = sql[i];
      if (/\s/.test(c) || "(),.*+-/%=<>!|&~;'\"".includes(c) || c === "`" || c === "[" || c === "]") break;
      if ((c === "-" && sql[i + 1] === "-") || (c === "/" && sql[i + 1] === "*")) break;
      i += 1;
    }
    if (i === start) return { error: `Unsupported SQL character: ${ch}` };
    push("word", sql.slice(start, i));
  }
  if (depth !== 0) return { error: "Unbalanced parentheses in SQL." };
  return tokens;
}

const FORBIDDEN_SQL_WORDS = new Set([
  "PRAGMA",
  "ATTACH",
  "DETACH",
  "VACUUM",
  "INSERT",
  "UPDATE",
  "DELETE",
  "DROP",
  "ALTER",
  "CREATE",
  "REPLACE",
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "SAVEPOINT",
  "RELEASE",
  "TRANSACTION",
  "TRIGGER",
  "ANALYZE",
  "REINDEX",
  "EXPLAIN",
  "LOAD_EXTENSION",
]);

const VIEW_NAME_SET = new Set<string>(WORKSPACE_SQL_VIEWS);
const CLAUSE_END_WORDS = new Set([
  "WHERE",
  "GROUP",
  "HAVING",
  "ORDER",
  "LIMIT",
  "OFFSET",
  "UNION",
  "INTERSECT",
  "EXCEPT",
]);

function isIdentifierToken(token: SqlToken | undefined): token is SqlToken {
  return token?.kind === "word" || token?.kind === "quoted";
}

function identifierName(token: SqlToken): string {
  return token.kind === "quoted" ? token.value.toLowerCase() : token.value.toLowerCase();
}

function skipBalanced(tokens: SqlToken[], openIndex: number): number | null {
  if (tokens[openIndex]?.value !== "(") return null;
  const startDepth = tokens[openIndex].depth;
  for (let i = openIndex + 1; i < tokens.length; i += 1) {
    if (tokens[i].value === ")" && tokens[i].depth === startDepth) return i;
  }
  return null;
}

function parseWithClause(tokens: SqlToken[]): { cteNames: string[]; mainSelectIndex: number } | { error: string } {
  let pos = 1;
  if (tokens[pos]?.upper === "RECURSIVE") pos += 1;
  const names: string[] = [];
  const seen = new Set<string>();
  while (pos < tokens.length) {
    const nameToken = tokens[pos];
    if (!isIdentifierToken(nameToken)) return { error: "WITH must name each common table expression." };
    const name = identifierName(nameToken);
    if (VIEW_NAME_SET.has(name)) {
      return { error: `CTE name '${name}' conflicts with a protected workspace view.` };
    }
    if (seen.has(name)) return { error: `Duplicate CTE name '${name}'.` };
    seen.add(name);
    names.push(name);
    pos += 1;

    // Optional column-name list: skip it structurally. The body validation
    // below still decides what the CTE may read.
    if (tokens[pos]?.value === "(") {
      const close = skipBalanced(tokens, pos);
      if (close === null) return { error: "Unbalanced CTE column list." };
      pos = close + 1;
    }
    if (tokens[pos]?.upper !== "AS") return { error: "Each CTE must use AS (...)." };
    pos += 1;
    if (tokens[pos]?.upper === "NOT" && tokens[pos + 1]?.upper === "MATERIALIZED") pos += 2;
    else if (tokens[pos]?.upper === "MATERIALIZED") pos += 1;
    if (tokens[pos]?.value !== "(") return { error: "Each CTE body must be a parenthesized SELECT." };
    const bodyOpen = pos;
    const bodyClose = skipBalanced(tokens, bodyOpen);
    if (bodyClose === null) return { error: "Unbalanced CTE body." };
    const firstBodyToken = tokens[bodyOpen + 1];
    if (firstBodyToken?.upper !== "SELECT" && firstBodyToken?.upper !== "WITH") {
      return { error: "Each CTE body must be a SELECT query." };
    }
    pos = bodyClose + 1;
    if (tokens[pos]?.value === ",") {
      pos += 1;
      continue;
    }
    break;
  }
  if (tokens[pos]?.upper !== "SELECT") {
    return { error: "WITH must be followed by one SELECT query." };
  }
  return { cteNames: names, mainSelectIndex: pos };
}

function validateTableFactor(
  tokens: SqlToken[],
  index: number,
  cteNames: Set<string>,
): string | null {
  const token = tokens[index];
  if (!token) return "Missing table reference after FROM or JOIN.";
  if (token.value === "(") {
    const inner = tokens[index + 1];
    if (inner?.upper !== "SELECT" && inner?.upper !== "WITH") {
      return "Only SELECT subqueries are allowed in FROM or JOIN.";
    }
    return null;
  }
  if (!isIdentifierToken(token)) return "FROM and JOIN must reference an allowed workspace view or CTE.";
  if (tokens[index + 1]?.value === ".") {
    return "Schema-qualified table names are not allowed.";
  }
  if (tokens[index + 1]?.value === "(") {
    return "Table-valued functions are not allowed in FROM or JOIN.";
  }
  const name = identifierName(token);
  if (!VIEW_NAME_SET.has(name) && !cteNames.has(name)) {
    return `Table '${token.value}' is not exposed. Use only: ${WORKSPACE_SQL_VIEWS.join(", ")} or a CTE defined in your query.`;
  }
  return null;
}

/**
 * Conservative validator for the model-supplied subset. It deliberately
 * rejects unknown table factors rather than trying to prove they are safe;
 * comma-joins are still covered by scanning top-level commas in every FROM
 * clause. Comments, bind parameters and semicolons never reach SQLite.
 */
export function validateWorkspaceSql(input: string): WorkspaceSqlValidation {
  const sql = input.trim();
  if (!sql) return { ok: false, error: "SQL must be a non-empty SELECT query." };
  if (sql.length > WORKSPACE_SQL_INPUT_MAX_CHARS) {
    return { ok: false, error: `SQL is too long (maximum ${WORKSPACE_SQL_INPUT_MAX_CHARS} characters).` };
  }
  const tokenized = tokenizeWorkspaceSql(sql);
  if (!Array.isArray(tokenized)) return { ok: false, error: tokenized.error };
  const tokens = tokenized;
  if (tokens.length === 0) return { ok: false, error: "SQL must be a non-empty SELECT query." };

  let cteNames: string[] = [];
  if (tokens[0].upper === "WITH") {
    const parsed = parseWithClause(tokens);
    if ("error" in parsed) return { ok: false, error: parsed.error };
    cteNames = parsed.cteNames;
  } else if (tokens[0].upper !== "SELECT") {
    return { ok: false, error: "Only a single read-only SELECT or WITH ... SELECT query is allowed." };
  }

  const cteSet = new Set(cteNames);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.kind === "word") {
      if (FORBIDDEN_SQL_WORDS.has(token.upper)) {
        return { ok: false, error: `Forbidden SQL keyword: ${token.value}.` };
      }
      if (token.upper === "LOAD_EXTENSION") {
        return { ok: false, error: "SQLite extension loading is not allowed." };
      }
    }
    if (token.upper !== "FROM" && token.upper !== "JOIN") continue;
    const error = validateTableFactor(tokens, i + 1, cteSet);
    if (error) return { ok: false, error };
  }

  // Validate comma-separated table factors in each FROM clause at the same
  // parenthesis depth. JOIN forms are already covered by the JOIN scan above.
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].upper !== "FROM") continue;
    const depth = tokens[i].depth;
    for (let j = i + 1; j < tokens.length; j += 1) {
      const token = tokens[j];
      if (token.depth < depth) break;
      if (token.depth === depth && token.value === ")") break;
      if (token.depth === depth && CLAUSE_END_WORDS.has(token.upper)) break;
      if (token.depth === depth && token.value === ",") {
        const error = validateTableFactor(tokens, j + 1, cteSet);
        if (error) return { ok: false, error };
      }
    }
  }

  return { ok: true, sql, cteNames };
}

function isoMs(column: string): string {
  return `CASE WHEN ${column} IS NULL THEN NULL WHEN typeof(${column}) = 'text' THEN ${column} ELSE strftime('%Y-%m-%dT%H:%M:%fZ', ${column} / 1000.0, 'unixepoch') END`;
}

function canonicalJobsCte(): string {
  const latestStatus = `
    CASE
      WHEN jo.status = 'EXPIRED' THEN 'expired'
      WHEN latest.id IS NULL THEN 'draft'
      WHEN latest.outcome = 'HIRED' THEN 'offer-accepted'
      WHEN latest.outcome = 'WITHDRAWN' THEN 'offer-declined'
      WHEN latest.outcome = 'REJECTED' THEN 'rejected'
      WHEN latest.outcome = 'TRANSFERRED' THEN 'transferred'
      WHEN latest.outcome = 'OFFER' THEN 'offer'
      WHEN latest.currentStageCategory IN ('INTERVIEW', 'SCREENING', 'ASSESSMENT') THEN 'interview'
      WHEN latest.currentStageCategory = 'OFFER' THEN 'offer'
      WHEN latest.currentStageCategory = 'SUBMITTED' OR latest.submittedAt IS NOT NULL THEN 'applied'
      ELSE 'draft'
    END`;
  return `
    SELECT
      jo.id AS jobId,
      'canonical' AS jobFamily,
      jo.title AS title,
      co.label AS company,
      ${latestStatus} AS status,
      jo.locationText AS location,
      jo.employmentType AS jobType,
      jo.workplaceType AS workplaceType,
      jo.sourceLabel AS source,
      jo.sourceUrl AS jobUrl,
      jo.salaryText AS salaryRange,
      ${isoMs("jo.deadline")} AS deadlineAt,
      jo.deadlineOn AS deadlineOn,
      jo.deadlinePrecision AS deadlinePrecision,
      CASE WHEN EXISTS (
        SELECT 1 FROM "ApplicationAttempt" appliedAttempt
        WHERE appliedAttempt.jobOpportunityId = jo.id
          AND appliedAttempt.archivedAt IS NULL
          AND (appliedAttempt.submittedAt IS NOT NULL OR appliedAttempt.currentStageCategory <> 'DRAFT')
      ) THEN 1 ELSE 0 END AS applied,
      COALESCE(jdv.rawContent, jo.notes, '') AS description,
      jo.notes AS notes,
      jo.recruitmentCohort AS recruitmentCohort,
      jo.recruitmentBatch AS recruitmentBatch,
      NULL AS discoveryStatus,
      jo.sortOrder AS sortOrder,
      ${isoMs("jo.pinnedAt")} AS pinnedAt,
      ${isoMs("jo.createdAt")} AS createdAt,
      ${isoMs("jo.updatedAt")} AS updatedAt
    FROM "JobOpportunity" jo
    JOIN "Company" co ON co.id = jo.companyId AND co.createdBy = jo.userId
    LEFT JOIN "JobDescriptionVersion" jdv ON jdv.id = jo.currentJdVersionId
    LEFT JOIN "ApplicationAttempt" latest ON latest.id = (
      SELECT aa.id FROM "ApplicationAttempt" aa
      WHERE aa.jobOpportunityId = jo.id AND aa.archivedAt IS NULL
      ORDER BY COALESCE(aa.submittedAt, aa.createdAt) DESC, aa.createdAt DESC, aa.id DESC
      LIMIT 1
    )
    WHERE jo.userId = ? AND jo.archivedAt IS NULL
  `;
}

function legacyJobsCte(): string {
  return `
    SELECT
      j.id AS jobId,
      'legacy' AS jobFamily,
      jt.label AS title,
      co.label AS company,
      st.value AS status,
      loc.label AS location,
      j.jobType AS jobType,
      j.workplaceType AS workplaceType,
      src.label AS source,
      j.jobUrl AS jobUrl,
      j.salaryRange AS salaryRange,
      ${isoMs("j.dueDate")} AS deadlineAt,
      NULL AS deadlineOn,
      CASE WHEN j.dueDate IS NULL THEN NULL ELSE 'instant' END AS deadlinePrecision,
      CASE WHEN j.applied THEN 1 ELSE 0 END AS applied,
      j.description AS description,
      NULL AS notes,
      NULL AS recruitmentCohort,
      NULL AS recruitmentBatch,
      j.discoveryStatus AS discoveryStatus,
      j.sortOrder AS sortOrder,
      ${isoMs("j.pinnedAt")} AS pinnedAt,
      ${isoMs("j.createdAt")} AS createdAt,
      NULL AS updatedAt
    FROM "Job" j
    JOIN "JobStatus" st ON st.id = j.statusId
    JOIN "JobTitle" jt ON jt.id = j.jobTitleId AND jt.createdBy = j.userId
    JOIN "Company" co ON co.id = j.companyId AND co.createdBy = j.userId
    LEFT JOIN "Location" loc ON loc.id = j.locationId AND loc.createdBy = j.userId
    LEFT JOIN "JobSource" src ON src.id = j.jobSourceId AND src.createdBy = j.userId
    WHERE j.userId = ?
      AND st.value <> 'archived'
      AND (j.discoveryStatus IS NULL OR j.discoveryStatus <> 'dismissed')
  `;
}

function canonicalInterviewsCte(): string {
  return `
    SELECT
      ps.id AS interviewId,
      ps.id AS stepId,
      'canonical' AS interviewFamily,
      jo.id AS jobId,
      aa.id AS attemptId,
      jo.title AS jobTitle,
      co.label AS company,
      ps.label AS label,
      ps.status AS status,
      ${isoMs("ps.scheduledAt")} AS scheduledAt,
      ps.scheduledAtPrecision AS scheduledAtPrecision,
      ps.scheduledAtZone AS scheduledAtZone,
      ${isoMs("ps.completedAt")} AS completedAt,
      ps.result AS result,
      ps.notes AS notes,
      aid.interviewFormat AS format,
      aid.reflectionText AS reflectionText,
      ${isoMs("aid.reflectionCompletedAt")} AS reflectionCompletedAt,
      ${isoMs("ps.createdAt")} AS createdAt
    FROM "ApplicationProcessStep" ps
    JOIN "ApplicationAttempt" aa ON aa.id = ps.applicationAttemptId
    JOIN "JobOpportunity" jo ON jo.id = aa.jobOpportunityId
    JOIN "Company" co ON co.id = jo.companyId AND co.createdBy = jo.userId
    LEFT JOIN "ApplicationInterviewDetail" aid ON aid.applicationProcessStepId = ps.id
    WHERE aa.userId = ?
      AND aa.archivedAt IS NULL
      AND jo.archivedAt IS NULL
      AND ps.category = 'INTERVIEW'
  `;
}

function legacyInterviewsCte(): string {
  return `
    SELECT
      i.id AS interviewId,
      NULL AS stepId,
      'legacy' AS interviewFamily,
      j.id AS jobId,
      NULL AS attemptId,
      jt.label AS jobTitle,
      co.label AS company,
      'Interview' AS label,
      NULL AS status,
      NULL AS scheduledAt,
      NULL AS scheduledAtPrecision,
      NULL AS scheduledAtZone,
      NULL AS completedAt,
      NULL AS result,
      NULL AS notes,
      NULL AS format,
      NULL AS reflectionText,
      NULL AS reflectionCompletedAt,
      ${isoMs("i.createdAt")} AS createdAt
    FROM "Interview" i
    JOIN "Job" j ON j.id = i.jobId
    JOIN "JobStatus" st ON st.id = j.statusId
    JOIN "JobTitle" jt ON jt.id = j.jobTitleId AND jt.createdBy = j.userId
    JOIN "Company" co ON co.id = j.companyId AND co.createdBy = j.userId
    WHERE j.userId = ?
      AND st.value <> 'archived'
      AND (j.discoveryStatus IS NULL OR j.discoveryStatus <> 'dismissed')
  `;
}

function questionsCte(): string {
  return `
    SELECT
      q.id AS questionId,
      q.question AS question,
      q.answer AS answer,
      q.folderId AS folderId,
      qf.name AS folderName,
      q.category AS category,
      q.sourceKind AS sourceKind,
      q.locale AS locale,
      (
        SELECT group_concat(t.label, ', ')
        FROM "_QuestionToTag" qt
        JOIN "Tag" t ON t.id = qt.B
        WHERE qt.A = q.id AND t.createdBy = q.createdBy
      ) AS tags,
      q.createdVia AS createdVia,
      ${isoMs("q.createdAt")} AS createdAt,
      ${isoMs("q.updatedAt")} AS updatedAt
    FROM "Question" q
    LEFT JOIN "QuestionFolder" qf ON qf.id = q.folderId AND qf.userId = q.createdBy
    WHERE q.createdBy = ?
      AND q.deletedAt IS NULL
      AND q.isActive = 1
  `;
}

function tasksCte(): string {
  return `
    SELECT
      t.id AS taskId,
      t.title AS title,
      t.description AS description,
      t.status AS status,
      t.priority AS priority,
      t.percentComplete AS percentComplete,
      ${isoMs("t.dueDate")} AS dueAt,
      t.dueOn AS dueOn,
      t.duePrecision AS duePrecision,
      at.label AS activityType,
      ${isoMs("t.createdAt")} AS createdAt,
      ${isoMs("t.updatedAt")} AS updatedAt
    FROM "Task" t
    LEFT JOIN "ActivityType" at ON at.id = t.activityTypeId AND at.createdBy = t.userId
    WHERE t.userId = ?
  `;
}

function canonicalResumesCte(): string {
  return `
    SELECT
      rv.id AS resumeId,
      'canonical' AS resumeFamily,
      rv.name AS title,
      rv.targetJobOpportunityId AS targetJobId,
      rv.currentVersionId AS currentVersionId,
      rvv.versionNumber AS versionNumber,
      rvv.status AS versionStatus,
      rvv.locale AS locale,
      rvv.headerSnapshot AS headerSnapshot,
      COALESCE((
        SELECT group_concat(ordered.content, char(10))
        FROM (
          SELECT e.content AS content
          FROM "ResumeVariantSection" s
          JOIN "ResumeVariantSectionItem" item ON item.resumeVariantSectionId = s.id
          JOIN "ResumeExpression" e ON e.resumeVariantSectionItemId = item.id
          WHERE s.resumeVariantVersionId = rvv.id
            AND s.hiddenAt IS NULL
            AND item.hiddenAt IS NULL
            AND e.hiddenAt IS NULL
          ORDER BY s.sortOrder ASC, item.sortOrder ASC, e.sortOrder ASC
        ) AS ordered
      ), '') AS contentText,
      ${isoMs("rv.createdAt")} AS createdAt,
      ${isoMs("rv.updatedAt")} AS updatedAt,
      ${isoMs("rvv.frozenAt")} AS frozenAt,
      rvv.label AS label
    FROM "ResumeVariant" rv
    LEFT JOIN "ResumeVariantVersion" rvv ON rvv.id = rv.currentVersionId
    WHERE rv.userId = ? AND rv.archivedAt IS NULL
  `;
}

function legacyResumesCte(): string {
  return `
    SELECT
      r.id AS resumeId,
      'legacy' AS resumeFamily,
      r.title AS title,
      NULL AS targetJobId,
      NULL AS currentVersionId,
      NULL AS versionNumber,
      NULL AS versionStatus,
      NULL AS locale,
      NULL AS headerSnapshot,
      TRIM(
        COALESCE((
          SELECT group_concat(s.content, char(10))
          FROM "ResumeSection" rs
          JOIN "Summary" s ON s.id = rs.summaryId
          WHERE rs.resumeId = r.id
        ), '') || char(10) ||
        COALESCE((
          SELECT group_concat(w.description, char(10))
          FROM "ResumeSection" rs
          JOIN "WorkExperience" w ON w.resumeSectionId = rs.id
          WHERE rs.resumeId = r.id
        ), '') || char(10) ||
        COALESCE((
          SELECT group_concat(ed.institution || ' ' || ed.degree || ' ' || COALESCE(ed.description, ''), char(10))
          FROM "ResumeSection" rs
          JOIN "Education" ed ON ed.resumeSectionId = rs.id
          WHERE rs.resumeId = r.id
        ), '')
      ) AS contentText,
      ${isoMs("r.createdAt")} AS createdAt,
      ${isoMs("r.updatedAt")} AS updatedAt,
      NULL AS frozenAt,
      NULL AS label
    FROM "Resume" r
    JOIN "Profile" p ON p.id = r.profileId
    WHERE p.userId = ?
  `;
}

function buildWorkspaceSqlPrefix(families: {
  jobs: Exclude<JobsReadFamily, "blocked">;
  resumes: Exclude<ResumeReadFamily, "blocked">;
}): { prefix: string; userIdBindings: number } {
  const parts = [
    `v_active_jobs AS (${families.jobs === "ab" ? canonicalJobsCte() : legacyJobsCte()})`,
    `v_interviews AS (${families.jobs === "ab" ? canonicalInterviewsCte() : legacyInterviewsCte()})`,
    `v_questions AS (${questionsCte()})`,
    `v_tasks AS (${tasksCte()})`,
    `v_resumes AS (${families.resumes === "ab" ? canonicalResumesCte() : legacyResumesCte()})`,
  ];
  const prefix = `WITH ${parts.join(",\n")}\n`;
  const userIdBindings = (prefix.match(/\?/g) ?? []).length;
  return { prefix, userIdBindings };
}

// The child is intentionally dependency-free JavaScript: Next standalone does
// not need to trace another worker file, and the parent can hard-kill the OS
// process even while DatabaseSync is inside a synchronous native SQLite call.
const SQLITE_CHILD_RUNNER = `
const { DatabaseSync } = require('node:sqlite');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  let payload;
  try { payload = JSON.parse(input); } catch {
    process.stdout.write(JSON.stringify({ ok: false, error: 'invalid runner payload' }));
    return;
  }
  const finish = (value) => {
    try { process.stdout.write(JSON.stringify(value)); } catch (error) {
      process.stdout.write(JSON.stringify({ ok: false, error: 'failed to serialize sqlite result' }));
    }
  };
  let valueTruncated = false;
  const printable = (value) => {
    if (typeof value === 'bigint') {
      return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)
        ? Number(value)
        : value.toString();
    }
    if (value instanceof Uint8Array) {
      valueTruncated = true;
      return '[blob ' + value.byteLength + ' bytes]';
    }
    if (typeof value === 'string' && Buffer.byteLength(value, 'utf8') > 2048) {
      valueTruncated = true;
      let used = 0;
      let units = 0;
      for (const ch of value) {
        const size = Buffer.byteLength(ch, 'utf8');
        if (used + size > 2048) break;
        used += size;
        units += ch.length;
      }
      return value.slice(0, units) + '…[truncated]';
    }
    return value;
  };
  let db;
  try {
    db = new DatabaseSync(payload.databasePath, { readOnly: true, timeout: 750 });
    db.exec('PRAGMA query_only = ON');
    const statement = db.prepare(payload.sql);
    const rows = statement.all(...payload.params).map((row) => {
      const out = {};
      for (const [key, value] of Object.entries(row)) out[key] = printable(value);
      return out;
    });
    finish({ ok: true, rows, valueTruncated });
  } catch (error) {
    finish({
      ok: false,
      error: error && typeof error.message === 'string' ? error.message : String(error),
      code: error && typeof error.code === 'string' ? error.code : null,
    });
  } finally {
    if (db) {
      try { db.close(); } catch { /* closing must never replace the result */ }
    }
  }
});
`;

type ChildRowsResult =
  | { ok: true; rows: Record<string, unknown>[]; valueTruncated?: boolean }
  | { ok: false; error: string; code?: string | null };

function runSqliteChild(input: {
  databasePath: string;
  sql: string;
  params: string[];
  timeoutMs: number;
}): Promise<
  | { kind: "completed"; result: ChildRowsResult }
  | { kind: "timeout" }
  | { kind: "spawn_error"; error: string }
> {
  return new Promise((resolve) => {
    let child;
    try {
      const minimalEnv: NodeJS.ProcessEnv = {
        NODE_ENV: process.env.NODE_ENV ?? "production",
      };
      for (const key of ["PATH", "Path", "SystemRoot", "WINDIR", "TEMP", "TMP"]) {
        if (process.env[key]) minimalEnv[key] = process.env[key];
      }
      child = spawn(process.execPath, ["--no-warnings", "--eval", SQLITE_CHILD_RUNNER], {
        stdio: ["pipe", "pipe", "pipe"],
        env: minimalEnv,
        windowsHide: true,
      });
    } catch (error) {
      resolve({ kind: "spawn_error", error: error instanceof Error ? error.message : String(error) });
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    const finish = (value: Parameters<typeof resolve>[0]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* close/error settles below or timeout already fired */ }
      finish({ kind: "timeout" });
    }, input.timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      if (stdout.length < 512 * 1024) stdout += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 8192) stderr += chunk;
    });
    child.once("error", (error) => {
      finish({ kind: "spawn_error", error: error.message });
    });
    child.once("close", () => {
      if (timedOut) {
        finish({ kind: "timeout" });
        return;
      }
      if (!stdout.trim()) {
        finish({ kind: "spawn_error", error: stderr.trim() || "sqlite runner exited without a result" });
        return;
      }
      try {
        finish({ kind: "completed", result: JSON.parse(stdout) as ChildRowsResult });
      } catch {
        finish({ kind: "spawn_error", error: "sqlite runner returned malformed output" });
      }
    });
    try {
      child.stdin?.end(JSON.stringify({
        databasePath: input.databasePath,
        sql: input.sql,
        params: input.params,
      }));
    } catch {
      try { child.kill(); } catch { /* ignore */ }
      finish({ kind: "spawn_error", error: "failed to start sqlite runner input" });
    }
  });
}

export function resolveWorkspaceSqlitePath(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  const url = env.DATABASE_URL?.trim();
  if (!url) throw new Error("DATABASE_URL is not configured.");
  if (!/^file:/i.test(url)) throw new Error("query_workspace_sql requires a SQLite file: DATABASE_URL.");
  if (/^file:\/\//i.test(url)) return fileURLToPath(url);
  let raw = url.slice("file:".length);
  raw = raw.split("?")[0] ?? raw;
  try { raw = decodeURIComponent(raw); } catch { /* SQLite paths may contain literal percent signs. */ }
  if (!raw) throw new Error("DATABASE_URL does not name a SQLite file.");
  if (path.isAbsolute(raw)) return path.normalize(raw);
  // Prisma SQLite resolves relative file: paths against the schema directory.
  // In this repository schema.prisma lives in <repo>/prisma; desktop uses an
  // absolute path, so this branch is the dev/web compatibility path.
  return path.resolve(cwd, "prisma", raw);
}

function truncateUtf8(value: string, maxBytes: number): string {
  let used = 0;
  let units = 0;
  for (const ch of value) {
    const size = Buffer.byteLength(ch, "utf8");
    if (used + size > maxBytes) break;
    used += size;
    units += ch.length;
  }
  return value.slice(0, units);
}

function shrinkRowForBudget(row: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...row };
  for (const [key, value] of Object.entries(copy)) {
    if (typeof value === "string" && Buffer.byteLength(value, "utf8") > 512) {
      copy[key] = `${truncateUtf8(value, 512)}…[truncated]`;
    }
  }
  for (let round = 0; round < 8; round += 1) {
    if (Buffer.byteLength(JSON.stringify(copy), "utf8") <= WORKSPACE_SQL_ROW_BYTES_BUDGET / 2) return copy;
    let longestKey: string | null = null;
    let longest = 0;
    for (const [key, value] of Object.entries(copy)) {
      if (typeof value !== "string") continue;
      const size = Buffer.byteLength(value, "utf8");
      if (size > longest) {
        longest = size;
        longestKey = key;
      }
    }
    if (!longestKey || longest <= 64) break;
    copy[longestKey] = `${truncateUtf8(String(copy[longestKey]), 64)}…[truncated]`;
  }
  return copy;
}

function boundSerializedRows(rows: Record<string, unknown>[]): {
  rows: Record<string, unknown>[];
  bytesTruncated: boolean;
} {
  const output: Record<string, unknown>[] = [];
  let bytesTruncated = false;
  for (const row of rows) {
    const candidate = [...output, row];
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= WORKSPACE_SQL_ROW_BYTES_BUDGET) {
      output.push(row);
      continue;
    }
    const shrunk = shrinkRowForBudget(row);
    const shrunkCandidate = [...output, shrunk];
    if (Buffer.byteLength(JSON.stringify(shrunkCandidate), "utf8") <= WORKSPACE_SQL_ROW_BYTES_BUDGET) {
      output.push(shrunk);
    }
    bytesTruncated = true;
    break;
  }
  const serialized = JSON.stringify(output);
  if (Buffer.byteLength(serialized, "utf8") > WORKSPACE_SQL_ROW_BYTES_BUDGET) {
    return { rows: [], bytesTruncated: true };
  }
  return { rows: output, bytesTruncated };
}

export type WorkspaceSqlResult =
  | {
      status: "ok";
      rows: Record<string, unknown>[];
      rowCount: number;
      truncated: boolean;
      bytesTruncated: boolean;
      elapsedMs: number;
      limit: number;
      families: { jobs: string; resumes: string };
    }
  | { status: "invalid_sql"; error: string }
  | {
      status: "sql_error";
      error: string;
      message: string;
      availableColumns: Record<WorkspaceSqlViewName, readonly string[]>;
    }
  | { status: "timeout"; error: string; timeoutMs: number }
  | { status: "unavailable"; reason: string };

function columnRepairMessage(error: string): string {
  return [
    `SQLite rejected the query: ${error}`,
    "Use only these virtual view columns; userId is bound by the server and is never accepted or returned.",
  ].join(" ");
}

function sqliteErrorLooksRepairable(error: string): boolean {
  const lower = error.toLowerCase();
  return lower.includes("no such column") || lower.includes("no such table") || lower.includes("ambiguous column");
}

function unavailableReason(family: string, reason: string): string {
  return `query_workspace_sql is unavailable because the active career data surface is ${family} (${reason}). No partial or fabricated rows were returned.`;
}

export async function executeWorkspaceSqlQuery(input: {
  userId: string;
  sql: string;
  db?: PrismaClient;
  databasePath?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<WorkspaceSqlResult> {
  const validation = validateWorkspaceSql(input.sql);
  if (!validation.ok) return { status: "invalid_sql", error: validation.error };

  const db = input.db ?? prisma;
  const env = input.env ?? process.env;
  let jobsFamily: JobsReadFamily;
  let resumesFamily: ResumeReadFamily;
  try {
    const [jobs, resumes] = await Promise.all([
      resolveJobsReadFamily(db, env),
      resolveResumeReadFamily(db, env),
    ]);
    jobsFamily = jobs.family;
    resumesFamily = resumes.family;
    if (jobsFamily === "blocked") {
      return { status: "unavailable", reason: unavailableReason("blocked", jobs.reason) };
    }
    if (resumesFamily === "blocked") {
      return { status: "unavailable", reason: unavailableReason("blocked", resumes.reason) };
    }
  } catch (error) {
    log.error("[workspace-sql] runtime family resolution failed", { error: String(error) });
    return {
      status: "unavailable",
      reason: "query_workspace_sql could not verify the active career data surface, so it failed closed without querying SQLite.",
    };
  }

  let databasePath = input.databasePath;
  try {
    databasePath = databasePath ?? resolveWorkspaceSqlitePath(env);
  } catch (error) {
    return {
      status: "unavailable",
      reason: error instanceof Error ? error.message : "Unable to resolve the SQLite database path.",
    };
  }

  const families = {
    jobs: jobsFamily === "ab" ? "canonical" : "legacy",
    resumes: resumesFamily === "ab" ? "canonical" : "legacy",
  } as const;
  const { prefix, userIdBindings } = buildWorkspaceSqlPrefix({
    jobs: jobsFamily as Exclude<JobsReadFamily, "blocked">,
    resumes: resumesFamily as Exclude<ResumeReadFamily, "blocked">,
  });
  const executableSql = `${prefix}SELECT * FROM (\n${validation.sql}\n) LIMIT ${WORKSPACE_SQL_ROW_PROBE_LIMIT}`;
  const timeoutMs = input.timeoutMs ?? WORKSPACE_SQL_TIMEOUT_MS;
  const startedAt = Date.now();
  const child = await runSqliteChild({
    databasePath,
    sql: executableSql,
    params: Array.from({ length: userIdBindings }, () => input.userId),
    timeoutMs,
  });
  const elapsedMs = Date.now() - startedAt;

  if (child.kind === "timeout") {
    return {
      status: "timeout",
      error: `Query exceeded the ${timeoutMs} ms execution budget and its isolated SQLite process was terminated.`,
      timeoutMs,
    };
  }
  if (child.kind === "spawn_error") {
    log.error("[workspace-sql] sqlite runner failed", { error: child.error });
    return {
      status: "unavailable",
      reason: "The isolated SQLite query runner could not execute the query. No data was returned.",
    };
  }
  if (!child.result.ok) {
    const error = child.result.error || "SQLite query failed.";
    if (sqliteErrorLooksRepairable(error)) {
      return {
        status: "sql_error",
        error,
        message: columnRepairMessage(error),
        availableColumns: WORKSPACE_SQL_VIEW_COLUMNS,
      };
    }
    return {
      status: "sql_error",
      error,
      message: `SQLite rejected the query: ${error}`,
      availableColumns: WORKSPACE_SQL_VIEW_COLUMNS,
    };
  }

  const hitRowCap = child.result.rows.length > WORKSPACE_SQL_ROW_LIMIT;
  const cappedRows = child.result.rows.slice(0, WORKSPACE_SQL_ROW_LIMIT);
  const bounded = boundSerializedRows(cappedRows);
  return {
    status: "ok",
    rows: bounded.rows,
    rowCount: bounded.rows.length,
    truncated: hitRowCap,
    bytesTruncated: bounded.bytesTruncated || child.result.valueTruncated === true,
    elapsedMs,
    limit: WORKSPACE_SQL_ROW_LIMIT,
    families,
  };
}
