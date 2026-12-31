-- What each follower has yet to be shown about a date that moved.
-- CreateTable
CREATE TABLE "DateNotice" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "releaseEventId" TEXT NOT NULL,
    "oldDate" JSONB NOT NULL,
    "newDate" JSONB NOT NULL,
    "createdAt" DATETIME NOT NULL,
    "displayedAt" DATETIME,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "DateNotice_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "DateNotice_releaseEventId_fkey" FOREIGN KEY ("releaseEventId") REFERENCES "ReleaseEvent" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "DateNotice_userId_releaseEventId_key" ON "DateNotice"("userId", "releaseEventId");

-- CreateIndex
CREATE INDEX "DateNotice_releaseEventId_idx" ON "DateNotice"("releaseEventId");

-- Events merged into another one, so links to them still open.
-- CreateTable
CREATE TABLE "MergedEvent" (
    "fromEventId" TEXT NOT NULL PRIMARY KEY,
    "releaseEventId" TEXT NOT NULL,
    CONSTRAINT "MergedEvent_releaseEventId_fkey" FOREIGN KEY ("releaseEventId") REFERENCES "ReleaseEvent" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "MergedEvent_releaseEventId_idx" ON "MergedEvent"("releaseEventId");
