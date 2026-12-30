-- Standing claims: which run each provider was last successfully read in, per
-- install, so its claims keep counting on nights when its page did not change.
-- CreateTable
CREATE TABLE "ProviderRead" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "providerKey" TEXT NOT NULL,
    "tcgProfileInstallId" TEXT NOT NULL,
    "scanRunId" TEXT NOT NULL,
    "payloadRunId" TEXT NOT NULL,
    "parserVersion" INTEGER NOT NULL,
    "readAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "ProviderRead_tcgProfileInstallId_fkey" FOREIGN KEY ("tcgProfileInstallId") REFERENCES "TcgProfileInstall" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "ProviderRead_providerKey_tcgProfileInstallId_key" ON "ProviderRead"("providerKey", "tcgProfileInstallId");

-- CreateIndex
CREATE INDEX "ProviderRead_tcgProfileInstallId_idx" ON "ProviderRead"("tcgProfileInstallId");

-- AlterTable
ALTER TABLE "SourceClaim" ADD COLUMN "heldSince" DATETIME;
ALTER TABLE "SourceClaim" ADD COLUMN "windowGranularity" TEXT;

-- AlterTable
ALTER TABLE "ReviewItem" ADD COLUMN "startNotifiedAt" DATETIME;
ALTER TABLE "ReviewItem" ADD COLUMN "endNotifiedAt" DATETIME;

-- Items from before alerts existed are history, not news: never announce them.
UPDATE "ReviewItem" SET "startNotifiedAt" = "createdAt", "endNotifiedAt" = "resolvedAt";
