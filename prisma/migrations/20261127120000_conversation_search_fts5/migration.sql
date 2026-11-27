-- M3 cross-session scenario search (contract 3A/3B): a derived mirror of
-- searchable text for unarchived conversations and saved interview debriefs,
-- plus an FTS5 trigram index kept consistent by row-level triggers.
-- Both tables are derived state (BD-ARCHIVE D6): they are excluded from
-- backup and rebuilt from business tables after a restore. The mirror is a
-- plain table so the LIKE fallback and every sync hook can use normal SQL;
-- the FTS5 virtual table cannot be expressed in Prisma schema, so this
-- migration carries its full DDL by hand.

-- CreateTable
CREATE TABLE "ConversationSearchMirror" (
    "docId" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "title" TEXT,
    "jobIds" TEXT NOT NULL DEFAULT '[]',
    "content" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE INDEX "ConversationSearchMirror_userId_kind_idx" ON "ConversationSearchMirror"("userId", "kind");

-- External-content FTS5 index over the mirror's implicit rowid. Trigram
-- tokenization gives substring semantics for CJK (>=3 chars) and Latin.
CREATE VIRTUAL TABLE "ConversationSearchFts" USING fts5(
    content,
    content='ConversationSearchMirror',
    content_rowid='rowid',
    tokenize='trigram'
);

-- Insert/delete/update triggers keep the FTS index consistent inside the
-- same transaction that writes the mirror row.
CREATE TRIGGER "ConversationSearchMirror_ai" AFTER INSERT ON "ConversationSearchMirror" BEGIN
    INSERT INTO "ConversationSearchFts"(rowid, content) VALUES (new.rowid, new.content);
END;

CREATE TRIGGER "ConversationSearchMirror_ad" AFTER DELETE ON "ConversationSearchMirror" BEGIN
    INSERT INTO "ConversationSearchFts"("ConversationSearchFts", rowid, content) VALUES('delete', old.rowid, old.content);
END;

CREATE TRIGGER "ConversationSearchMirror_au" AFTER UPDATE ON "ConversationSearchMirror" BEGIN
    INSERT INTO "ConversationSearchFts"("ConversationSearchFts", rowid, content) VALUES('delete', old.rowid, old.content);
    INSERT INTO "ConversationSearchFts"(rowid, content) VALUES (new.rowid, new.content);
END;
