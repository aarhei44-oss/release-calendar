-- How many products each provider's page yielded per game, to spot a sudden drop.
-- AlterTable
ALTER TABLE "ProviderRun" ADD COLUMN "productCounts" JSONB;

-- What the pipeline suspects the calendar is missing, and what admins were told.
-- CreateTable
CREATE TABLE "CoverageGap" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "check" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "tcgProfileInstallId" TEXT,
    "summary" TEXT NOT NULL,
    "openedAt" DATETIME NOT NULL,
    "closedAt" DATETIME,
    "closedNote" TEXT,
    "startNotifiedAt" DATETIME,
    "endNotifiedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "CoverageGap_tcgProfileInstallId_fkey" FOREIGN KEY ("tcgProfileInstallId") REFERENCES "TcgProfileInstall" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "CoverageGap_closedAt_idx" ON "CoverageGap"("closedAt");

-- CreateIndex
CREATE INDEX "CoverageGap_tcgProfileInstallId_idx" ON "CoverageGap"("tcgProfileInstallId");
