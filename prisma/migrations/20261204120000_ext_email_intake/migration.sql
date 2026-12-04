-- CreateTable
CREATE TABLE "EmailConnection" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "accountEmail" TEXT NOT NULL,
    "providerAccountId" TEXT,
    "displayName" TEXT,
    "status" TEXT NOT NULL DEFAULT 'DISCONNECTED',
    "revision" INTEGER NOT NULL DEFAULT 0,
    "grantedScope" TEXT,
    "encryptedCredential" TEXT,
    "credentialIv" TEXT,
    "pendingCipher" TEXT,
    "pendingIv" TEXT,
    "pendingStateHash" TEXT,
    "lastVerifiedAt" DATETIME,
    "connectedAt" DATETIME,
    "lastSyncAt" DATETIME,
    "lastError" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "EmailConnection_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "EmailSyncState" (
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

-- CreateTable
CREATE TABLE "EmailMessageScan" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "providerMessageId" TEXT NOT NULL,
    "internetMessageIdHash" TEXT,
    "threadKey" TEXT,
    "folderKey" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "fromAddress" TEXT NOT NULL,
    "fromDisplayName" TEXT,
    "receivedAt" DATETIME NOT NULL,
    "contentHash" TEXT NOT NULL,
    "scanStatus" TEXT NOT NULL,
    "classification" TEXT,
    "scanModel" TEXT,
    "scanErrorCode" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "EmailMessageScan_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "EmailConnection" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "EmailIntakeProposal" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "accountEmail" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "confidence" INTEGER NOT NULL DEFAULT 0,
    "sourceJson" TEXT NOT NULL,
    "extractionJson" TEXT NOT NULL,
    "matchJson" TEXT,
    "confirmInputHash" TEXT,
    "resultJson" TEXT,
    "errorCode" TEXT,
    "decidedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "EmailIntakeProposal_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "EmailConnection_userId_provider_accountEmail_key" ON "EmailConnection"("userId", "provider", "accountEmail");

-- CreateIndex
CREATE INDEX "EmailConnection_pendingStateHash_idx" ON "EmailConnection"("pendingStateHash");

-- CreateIndex
CREATE INDEX "EmailConnection_userId_status_idx" ON "EmailConnection"("userId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "EmailSyncState_connectionId_key" ON "EmailSyncState"("connectionId");

-- CreateIndex
CREATE INDEX "EmailSyncState_userId_idx" ON "EmailSyncState"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "EmailMessageScan_connectionId_providerMessageId_key" ON "EmailMessageScan"("connectionId", "providerMessageId");

-- CreateIndex
CREATE INDEX "EmailMessageScan_userId_scanStatus_idx" ON "EmailMessageScan"("userId", "scanStatus");

-- CreateIndex
CREATE INDEX "EmailMessageScan_connectionId_receivedAt_idx" ON "EmailMessageScan"("connectionId", "receivedAt");

-- CreateIndex
CREATE UNIQUE INDEX "EmailIntakeProposal_userId_dedupeKey_key" ON "EmailIntakeProposal"("userId", "dedupeKey");

-- CreateIndex
CREATE INDEX "EmailIntakeProposal_userId_status_idx" ON "EmailIntakeProposal"("userId", "status");

-- CreateIndex
CREATE INDEX "EmailIntakeProposal_userId_createdAt_idx" ON "EmailIntakeProposal"("userId", "createdAt");
