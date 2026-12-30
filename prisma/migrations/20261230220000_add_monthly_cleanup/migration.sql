-- One row per monthly cleanup: what it was about to delete, and how it went.
-- CreateTable
CREATE TABLE "CleanupRun" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "cutoff" DATETIME NOT NULL,
    "status" TEXT NOT NULL,
    "counts" JSONB,
    "note" TEXT,
    "startedAt" DATETIME NOT NULL,
    "finishedAt" DATETIME,
    "notifiedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE INDEX "CleanupRun_cutoff_idx" ON "CleanupRun"("cutoff");

-- The source ids of releases deleted for their age, so a source that lists one
-- without a date does not bring it back as a new release.
-- CreateTable
CREATE TABLE "DeletedRelease" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "origin" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "region" TEXT NOT NULL,
    "deletedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "DeletedRelease_origin_externalId_type_region_key" ON "DeletedRelease"("origin", "externalId", "type", "region");
