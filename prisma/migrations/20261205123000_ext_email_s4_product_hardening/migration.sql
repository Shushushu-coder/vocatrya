-- EXT-EMAIL S4 product hardening: per-connection controlled folder selection
-- and auto-refresh settings, plus independent sync cursors per folder/label.

-- AlterTable
ALTER TABLE "EmailConnection" ADD COLUMN "folderSelectionJson" TEXT NOT NULL DEFAULT '["INBOX"]';
ALTER TABLE "EmailConnection" ADD COLUMN "autoRefreshEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "EmailConnection" ADD COLUMN "nextAutoRefreshAt" DATETIME;

-- Rebuild EmailSyncState to replace the single-cursor connectionId unique
-- constraint with a per-folder composite identity. Existing INBOX rows and
-- their cursor/bookkeeping payloads are copied verbatim.
PRAGMA foreign_keys=OFF;

CREATE TABLE "new_EmailSyncState" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "connectionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "cursorJson" TEXT,
    "folderKey" TEXT NOT NULL DEFAULT 'INBOX',
    "initialSyncCompletedAt" DATETIME,
    "syncWindowStartAt" DATETIME,
    "lastAttemptAt" DATETIME,
    "lastSuccessAt" DATETIME,
    "failureCount" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "EmailSyncState_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "EmailConnection" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

INSERT INTO "new_EmailSyncState" (
    "id",
    "connectionId",
    "userId",
    "cursorJson",
    "folderKey",
    "initialSyncCompletedAt",
    "syncWindowStartAt",
    "lastAttemptAt",
    "lastSuccessAt",
    "failureCount",
    "lastError",
    "createdAt",
    "updatedAt"
)
SELECT
    "id",
    "connectionId",
    "userId",
    "cursorJson",
    "folderKey",
    "initialSyncCompletedAt",
    "syncWindowStartAt",
    "lastAttemptAt",
    "lastSuccessAt",
    "failureCount",
    "lastError",
    "createdAt",
    "updatedAt"
FROM "EmailSyncState";

DROP TABLE "EmailSyncState";
ALTER TABLE "new_EmailSyncState" RENAME TO "EmailSyncState";

CREATE UNIQUE INDEX "EmailSyncState_connectionId_folderKey_key" ON "EmailSyncState"("connectionId", "folderKey");
CREATE INDEX "EmailSyncState_userId_idx" ON "EmailSyncState"("userId");

PRAGMA foreign_keys=ON;
