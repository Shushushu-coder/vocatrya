-- DECK-STUDIO S1: user-owned presentation decks with reversible archive and
-- optional weak source references. slidesJson is validated at the service layer.

-- CreateTable
CREATE TABLE "PresentationDeck" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "themeId" TEXT NOT NULL,
    "slidesJson" TEXT NOT NULL,
    "sourceType" TEXT,
    "sourceId" TEXT,
    "pinnedAt" DATETIME,
    "archivedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "PresentationDeck_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "PresentationDeck_userId_category_archivedAt_idx" ON "PresentationDeck"("userId", "category", "archivedAt");

-- CreateIndex
CREATE INDEX "PresentationDeck_userId_pinnedAt_idx" ON "PresentationDeck"("userId", "pinnedAt");
