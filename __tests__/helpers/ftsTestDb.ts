import fs from "node:fs";
import path from "node:path";
import type { PrismaClient } from "@prisma/client";

const REPO_ROOT = path.resolve(__dirname, "../..");
const MIGRATION_SUFFIX = "conversation_search_fts5";

export function conversationSearchMigrationSql(): string {
  const dir = fs
    .readdirSync(path.join(REPO_ROOT, "prisma", "migrations"))
    .find((name) => name.endsWith(MIGRATION_SUFFIX));
  if (!dir) throw new Error(`Missing ${MIGRATION_SUFFIX} migration`);
  return fs.readFileSync(
    path.join(REPO_ROOT, "prisma", "migrations", dir, "migration.sql"),
    "utf8",
  );
}

/**
 * Split a migration.sql into executable statements. `db push` already creates
 * the mirror table (it is a real Prisma model); tests apply only the raw-SQL
 * parts — the FTS5 virtual table and its sync triggers.
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let buf = "";
  let inTrigger = false;
  for (const rawLine of sql.split(/\r?\n/)) {
    const line = rawLine.replace(/--.*$/, "");
    if (!line.trim()) continue;
    buf += `${line}\n`;
    const t = line.trim();
    if (/^CREATE\s+TRIGGER\b/i.test(t)) inTrigger = true;
    if (t.endsWith(";") && (!inTrigger || /\bEND\s*;?\s*$/i.test(t))) {
      if (buf.trim()) statements.push(buf.trim());
      buf = "";
      inTrigger = false;
    }
  }
  if (buf.trim()) statements.push(buf.trim());
  return statements;
}

/** Apply the FTS5 virtual table + triggers over a `db push` database. Idempotent per object. */
export async function applyConversationSearchSchema(
  prisma: PrismaClient,
): Promise<void> {
  const existing = new Set(
    (
      await prisma.$queryRaw<Array<{ name: string }>>`
        SELECT name FROM sqlite_master WHERE name LIKE 'ConversationSearch%'`
    ).map((row) => row.name),
  );
  for (const statement of splitSqlStatements(conversationSearchMigrationSql())) {
    if (!/^CREATE\s+(VIRTUAL TABLE|TRIGGER)/i.test(statement)) continue;
    // CREATE VIRTUAL TABLE "ConversationSearchFts" / CREATE TRIGGER "…_ai" — skip what exists.
    const objectName = statement.match(/^CREATE\s+(?:VIRTUAL TABLE|TRIGGER)\s+"([^"]+)"/i)?.[1];
    if (objectName && existing.has(objectName)) continue;
    await prisma.$executeRawUnsafe(statement);
  }
}
