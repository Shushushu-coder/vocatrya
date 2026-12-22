-- CONSULTING-NOTES S1: user-owned career consulting notes with reversible
-- archive, pin ordering and an optional DateOnly consultedOn carrier.
-- highlightsJson/tagsJson are validated at the service layer.

-- CreateTable
CREATE TABLE "CareerConsultingNote" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "title" TEXT NOT NULL DEFAULT '',
    "consultedOn" TEXT,
    "advisorName" TEXT NOT NULL DEFAULT '',
    "advisorBackground" TEXT NOT NULL DEFAULT '',
    "tagsJson" TEXT NOT NULL DEFAULT '[]',
    "highlightsJson" TEXT NOT NULL DEFAULT '[]',
    "content" TEXT NOT NULL DEFAULT '',
    "pinnedAt" DATETIME,
    "archivedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "CareerConsultingNote_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "CareerConsultingNote_userId_archivedAt_pinnedAt_updatedAt_idx" ON "CareerConsultingNote"("userId", "archivedAt", "pinnedAt", "updatedAt");

-- CreateIndex
CREATE INDEX "CareerConsultingNote_userId_consultedOn_idx" ON "CareerConsultingNote"("userId", "consultedOn");
