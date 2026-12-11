-- IQB-S1: user-owned interview question folders and per-folder manual ordering.

-- CreateTable
CREATE TABLE "QuestionFolder" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "QuestionFolder_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- AlterTable
ALTER TABLE "Question" ADD COLUMN "folderId" TEXT REFERENCES "QuestionFolder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Question" ADD COLUMN "folderSortOrder" INTEGER;

-- CreateIndex
CREATE UNIQUE INDEX "QuestionFolder_userId_nameKey_key" ON "QuestionFolder"("userId", "nameKey");

-- CreateIndex
CREATE INDEX "QuestionFolder_userId_createdAt_idx" ON "QuestionFolder"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "Question_createdBy_deletedAt_isActive_folderId_folderSortOrder_idx" ON "Question"("createdBy", "deletedAt", "isActive", "folderId", "folderSortOrder");
