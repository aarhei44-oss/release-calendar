-- Where each product's name came from, so a better source's name is kept.
-- AlterTable
ALTER TABLE "ProductSet" ADD COLUMN "nameOrigin" TEXT;

-- One source can list the same event twice with different dates. `entry` keeps
-- both; every existing claim is its run's only one, which is entry 0.
-- AlterTable
ALTER TABLE "SourceClaim" ADD COLUMN "entry" INTEGER NOT NULL DEFAULT 0;

-- DropIndex
DROP INDEX "SourceClaim_scanRunId_origin_releaseEventId_key";

-- CreateIndex
CREATE UNIQUE INDEX "SourceClaim_scanRunId_origin_releaseEventId_entry_key" ON "SourceClaim"("scanRunId", "origin", "releaseEventId", "entry");

-- Duplicates merged into another product: the redirect for the old address, and
-- the record admins are alerted from.
-- CreateTable
CREATE TABLE "ProductMerge" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tcgProfileInstallId" TEXT NOT NULL,
    "productSetId" TEXT NOT NULL,
    "fromSlug" TEXT,
    "fromName" TEXT,
    "fromCode" TEXT NOT NULL,
    "evidence" TEXT NOT NULL,
    "mergedAt" DATETIME NOT NULL,
    "notifiedAt" DATETIME,
    CONSTRAINT "ProductMerge_tcgProfileInstallId_fkey" FOREIGN KEY ("tcgProfileInstallId") REFERENCES "TcgProfileInstall" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ProductMerge_productSetId_fkey" FOREIGN KEY ("productSetId") REFERENCES "ProductSet" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "ProductMerge_tcgProfileInstallId_fromSlug_key" ON "ProductMerge"("tcgProfileInstallId", "fromSlug");

-- CreateIndex
CREATE INDEX "ProductMerge_productSetId_idx" ON "ProductMerge"("productSetId");
