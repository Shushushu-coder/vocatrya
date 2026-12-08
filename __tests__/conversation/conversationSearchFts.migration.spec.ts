// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import {
  copyMigrationBySuffix,
  makeAbTestDbUrl,
  migrateDeploy,
  preparePrismaProject,
} from "../helpers/abSchemaTestDb";

const REPO_ROOT = path.resolve(__dirname, "../..");
const MIGRATION_SUFFIX = "conversation_search_fts5";
const MIGRATION_DIR = path.join(
  REPO_ROOT,
  "prisma",
  "migrations",
  fs
    .readdirSync(path.join(REPO_ROOT, "prisma", "migrations"))
    .find((name) => name.endsWith(MIGRATION_SUFFIX)) ?? "",
);

describe("ConversationSearch FTS5 migration", () => {
  it("is additive only — mirror table, FTS5 virtual table, sync triggers; no rewrite", () => {
    const sql = fs.readFileSync(
      path.join(MIGRATION_DIR, "migration.sql"),
      "utf8",
    );
    expect(sql).toMatch(/CREATE TABLE\s+"ConversationSearchMirror"/i);
    expect(sql).toMatch(
      /CREATE VIRTUAL TABLE\s+"ConversationSearchFts"\s+USING fts5/i,
    );
    expect(sql).toMatch(/tokenize='trigram'/i);
    expect(sql).toMatch(/CREATE TRIGGER\s+"ConversationSearchMirror_ai"/i);
    expect(sql).toMatch(/CREATE TRIGGER\s+"ConversationSearchMirror_ad"/i);
    expect(sql).toMatch(/CREATE TRIGGER\s+"ConversationSearchMirror_au"/i);
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/^\s*UPDATE\b/im);
    expect(sql).not.toMatch(/^\s*DELETE\b/im);
    expect(sql).not.toMatch(/\bRENAME\b/i);
    expect(sql).not.toMatch(/\bALTER\b/i);
  });

  it("deploys on an existing database and the trigram index answers CJK and Latin matches", async () => {
    const ctx = makeAbTestDbUrl();
    const schemaPath = preparePrismaProject(ctx.dir, {
      excludeSuffix: [MIGRATION_SUFFIX],
    });
    const prisma = new PrismaClient({ datasources: { db: { url: ctx.url } } });
    try {
      migrateDeploy(ctx.url, schemaPath);
      copyMigrationBySuffix(ctx.dir, MIGRATION_SUFFIX);
      migrateDeploy(ctx.url, schemaPath);

      const objects = await prisma.$queryRaw<Array<{ name: string; type: string }>>`
        SELECT name, type FROM sqlite_master
        WHERE name IN ('ConversationSearchMirror', 'ConversationSearchFts',
                       'ConversationSearchMirror_ai', 'ConversationSearchMirror_ad', 'ConversationSearchMirror_au')
      `;
      const names = objects.map((o) => o.name).sort();
      expect(names).toEqual([
        "ConversationSearchFts",
        "ConversationSearchMirror",
        "ConversationSearchMirror_ad",
        "ConversationSearchMirror_ai",
        "ConversationSearchMirror_au",
      ]);

      // The insert trigger keeps the FTS index consistent in the same write.
      await prisma.$executeRaw`
        INSERT INTO "ConversationSearchMirror" ("docId", "userId", "kind", "title", "jobIds", "content")
        VALUES ('conv:test', 'u1', 'conversation', 't', '[]', '分布式缓存一致性讨论 Redis clustering')
      `;
      const zh = await prisma.$queryRawUnsafe<Array<{ docId: string }>>(
        `SELECT m."docId" FROM "ConversationSearchFts" f
         JOIN "ConversationSearchMirror" m ON m.rowid = f.rowid
         WHERE f."ConversationSearchFts" MATCH '"分布式缓存"'`,
      );
      expect(zh.map((r) => r.docId)).toEqual(["conv:test"]);
      const en = await prisma.$queryRawUnsafe<Array<{ docId: string }>>(
        `SELECT m."docId" FROM "ConversationSearchFts" f
         JOIN "ConversationSearchMirror" m ON m.rowid = f.rowid
         WHERE f."ConversationSearchFts" MATCH '"Redis"'`,
      );
      expect(en.map((r) => r.docId)).toEqual(["conv:test"]);

      // Delete trigger removes the FTS entry in the same statement's scope.
      await prisma.$executeRaw`DELETE FROM "ConversationSearchMirror" WHERE "docId" = 'conv:test'`;
      const after = await prisma.$queryRawUnsafe<Array<{ n: number }>>(
        `SELECT COUNT(*) AS n FROM "ConversationSearchFts"
         WHERE "ConversationSearchFts" MATCH '"Redis"'`,
      );
      expect(Number(after[0].n)).toBe(0);
    } finally {
      await prisma.$disconnect();
    }
  }, 120_000);
});
