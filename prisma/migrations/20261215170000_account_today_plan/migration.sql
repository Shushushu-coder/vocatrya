-- CreateTable
CREATE TABLE "new_TodayPlanItem" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "conversationId" TEXT,
    "taskId" TEXT NOT NULL,
    "plannedOn" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "TodayPlanItem_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "TodayPlanItem_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "ChatConversation" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "TodayPlanItem_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_TodayPlanItem" ("id", "userId", "conversationId", "taskId", "plannedOn", "position", "createdAt", "updatedAt") SELECT "id", "userId", "conversationId", "taskId", "plannedOn", "position", "createdAt", "updatedAt" FROM "TodayPlanItem";
DROP TABLE "TodayPlanItem";
ALTER TABLE "new_TodayPlanItem" RENAME TO "TodayPlanItem";

-- CreateTable
CREATE TABLE "new_TodayPlanOperation" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "conversationId" TEXT,
    "operationKey" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "undoJson" TEXT,
    "resultJson" TEXT,
    "undoneAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TodayPlanOperation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "TodayPlanOperation_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "ChatConversation" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_TodayPlanOperation" ("id", "userId", "conversationId", "operationKey", "kind", "undoJson", "resultJson", "undoneAt", "createdAt") SELECT "id", "userId", "conversationId", "operationKey", "kind", "undoJson", "resultJson", "undoneAt", "createdAt" FROM "TodayPlanOperation";
DROP TABLE "TodayPlanOperation";
ALTER TABLE "new_TodayPlanOperation" RENAME TO "TodayPlanOperation";

-- CreateIndex
CREATE INDEX "TodayPlanItem_userId_plannedOn_idx" ON "TodayPlanItem"("userId", "plannedOn");

-- CreateIndex
CREATE INDEX "TodayPlanItem_userId_taskId_idx" ON "TodayPlanItem"("userId", "taskId");

-- CreateIndex
CREATE UNIQUE INDEX "TodayPlanItem_conversationId_taskId_key" ON "TodayPlanItem"("conversationId", "taskId");

-- CreateIndex
CREATE UNIQUE INDEX "TodayPlanOperation_operationKey_key" ON "TodayPlanOperation"("operationKey");

-- CreateIndex
CREATE INDEX "TodayPlanOperation_userId_conversationId_idx" ON "TodayPlanOperation"("userId", "conversationId");
