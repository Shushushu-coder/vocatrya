-- SMART-PATROL S1: patrol sources, discovered posting inbox, and local seen cursors.

-- CreateTable
CREATE TABLE "PatrolSource" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "companyName" TEXT NOT NULL,
    "listUrl" TEXT NOT NULL,
    "normalizedListUrl" TEXT NOT NULL,
    "adapterKind" TEXT NOT NULL DEFAULT 'AUTO',
    "seedKeywordsJson" TEXT NOT NULL,
    "matchMode" TEXT NOT NULL DEFAULT 'RELATED',
    "strictTermsJson" TEXT NOT NULL DEFAULT '[]',
    "relatedTermsJson" TEXT NOT NULL DEFAULT '[]',
    "termsCustomized" BOOLEAN NOT NULL DEFAULT false,
    "locationsJson" TEXT NOT NULL DEFAULT '[]',
    "isEnabled" BOOLEAN NOT NULL DEFAULT true,
    "baselineInitializedAt" DATETIME,
    "lastCheckedAt" DATETIME,
    "lastSuccessAt" DATETIME,
    "lastRunStatus" TEXT NOT NULL DEFAULT 'NEVER',
    "lastErrorCode" TEXT,
    "lastFoundTotal" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "PatrolSource_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "PatrolDiscoveredPosting" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "postingUrl" TEXT NOT NULL,
    "locationText" TEXT,
    "departmentText" TEXT,
    "publishedText" TEXT,
    "matchTier" TEXT NOT NULL,
    "matchedTerm" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'NEW',
    "acceptedJobOpportunityId" TEXT,
    "discoveredAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" DATETIME,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "PatrolDiscoveredPosting_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "PatrolDiscoveredPosting_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "PatrolSource" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "PatrolDiscoveredPosting_acceptedJobOpportunityId_fkey" FOREIGN KEY ("acceptedJobOpportunityId") REFERENCES "JobOpportunity" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "PatrolSeenFingerprint" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "firstSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PatrolSeenFingerprint_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "PatrolSeenFingerprint_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "PatrolSource" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "PatrolSource_userId_isEnabled_lastCheckedAt_idx" ON "PatrolSource"("userId", "isEnabled", "lastCheckedAt");

-- CreateIndex
CREATE UNIQUE INDEX "PatrolDiscoveredPosting_sourceId_fingerprint_key" ON "PatrolDiscoveredPosting"("sourceId", "fingerprint");

-- CreateIndex
CREATE INDEX "PatrolDiscoveredPosting_userId_status_discoveredAt_idx" ON "PatrolDiscoveredPosting"("userId", "status", "discoveredAt");

-- CreateIndex
CREATE UNIQUE INDEX "PatrolSeenFingerprint_sourceId_fingerprint_key" ON "PatrolSeenFingerprint"("sourceId", "fingerprint");

-- CreateIndex
CREATE INDEX "PatrolSeenFingerprint_sourceId_lastSeenAt_idx" ON "PatrolSeenFingerprint"("sourceId", "lastSeenAt");
