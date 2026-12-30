import { Prisma } from "@/app/generated/prisma/client";
import type { CleanupStatus } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/prisma";

/** The monthly cleanup's database access. What to delete is decided in lib/ingest/cleanup.ts. */

/** Counts recorded before a cleanup deletes anything, and sent to admins after it. */
export type CleanupCounts = {
  datedEvents: number;
  undatedEvents: number;
  /** Comments, personal notes, follows, reactions and dismissals, deleted with their event. */
  userRows: number;
  claims: number;
  productSets: number;
  idPins: number;
  payloads: number;
  runs: number;
};

export type CleanupTargets = {
  eventIds: string[];
  /** Those of them whose sources must not bring them back (DeletedRelease). */
  rememberEventIds: string[];
  productSetIds: string[];
  payloadIds: string[];
  /** Runs created, provider runs started, diffs written and coverage gaps closed before this go... */
  historyBefore: Date;
  /** ...except for these runs. */
  keepRunIds: string[];
};

const EVENT_DATE_COLUMNS = {
  dateType: true,
  dateExact: true,
  dateStart: true,
  dateEnd: true,
  windowGranularity: true,
  windowStart: true,
  windowEnd: true,
} as const;

/** Every event of every game, hidden and disabled ones included, with any date move still waiting on it. */
export async function listEventsForCleanup() {
  const events = await prisma.releaseEvent.findMany({
    select: {
      id: true,
      productSetId: true,
      archivedAt: true,
      lastSeenAt: true,
      createdAt: true,
      ...EVENT_DATE_COLUMNS,
      productSet: { select: { name: true, code: true, tcgProfileInstallId: true } },
      reviewItems: { where: { reason: "LARGE_SHIFT", resolvedAt: null }, select: { detail: true } },
    },
  });
  return events.map(({ productSet, ...event }) => ({
    ...event,
    installId: productSet.tcgProfileInstallId,
    name: productSet.name ?? productSet.code,
  }));
}

/** Every claim in these installs, reduced to who mentioned which event, and when. */
export async function listClaimsForCleanup(installIds: string[]) {
  const claims = await prisma.sourceClaim.findMany({
    where: { releaseEvent: { productSet: { tcgProfileInstallId: { in: installIds } } } },
    select: {
      releaseEventId: true,
      origin: true,
      scanRunId: true,
      lastVerifiedAt: true,
      createdAt: true,
      releaseEvent: { select: { productSet: { select: { tcgProfileInstallId: true } } } },
    },
  });
  return claims.map(({ releaseEvent, ...claim }) => ({
    ...claim,
    installId: releaseEvent.productSet.tcgProfileInstallId,
  }));
}

/** Products whose every event is in `eventIds`, including those that have no events at all. */
export async function listProductSetsLeftEmpty(eventIds: string[]): Promise<string[]> {
  const sets = await prisma.productSet.findMany({
    where: { releaseEvents: { every: { id: { in: eventIds } } } },
    select: { id: true },
  });
  return sets.map((set) => set.id);
}

export async function listPayloadsBefore(before: Date) {
  return prisma.rawPayload.findMany({
    where: { fetchedAt: { lt: before } },
    select: { id: true, providerKey: true, scanRunId: true },
  });
}

/** The runs behind every provider's last read: whose claims stand, and whose stored page they came from. */
export async function listProviderReadRuns() {
  return prisma.providerRead.findMany({ select: { providerKey: true, scanRunId: true, payloadRunId: true } });
}

export async function countCleanupTargets(targets: CleanupTargets): Promise<Omit<CleanupCounts, "datedEvents" | "undatedEvents">> {
  const ofEvent = { where: { releaseEventId: { in: targets.eventIds } } };
  const userRows = await Promise.all([
    prisma.userNote.count(ofEvent),
    prisma.eventPersonalNote.count(ofEvent),
    prisma.eventFollow.count(ofEvent),
    prisma.eventReaction.count(ofEvent),
    prisma.eventDismissal.count(ofEvent),
  ]);
  return {
    userRows: userRows.reduce((sum, count) => sum + count, 0),
    claims: await prisma.sourceClaim.count(ofEvent),
    productSets: targets.productSetIds.length,
    idPins: await prisma.setIdentity.count({ where: { productSetId: { in: targets.productSetIds } } }),
    payloads: targets.payloadIds.length,
    runs: await prisma.scanRun.count({
      where: { createdAt: { lt: targets.historyBefore }, id: { notIn: targets.keepRunIds } },
    }),
  };
}

/** Records the source ids of these events' products, which are about to go. */
async function rememberDeleted(tx: Prisma.TransactionClient, eventIds: string[], deletedAt: Date) {
  const events = await tx.releaseEvent.findMany({
    where: { id: { in: eventIds } },
    select: {
      type: true,
      region: true,
      productSet: { select: { identities: { select: { origin: true, externalId: true } } } },
    },
  });
  for (const { type, region, productSet } of events) {
    for (const { origin, externalId } of productSet.identities) {
      const key = { origin, externalId, type, region };
      await tx.deletedRelease.upsert({
        where: { origin_externalId_type_region: key },
        update: { deletedAt },
        create: { ...key, deletedAt },
      });
    }
  }
}

/**
 * Extends what is remembered about one product to every source id it now has,
 * after a merge or a new pin gave it more. Otherwise a source listing the
 * deleted release under one of those would bring it back. Kinds of release the
 * product has live again are left alone.
 */
export async function rememberForAllPins(tx: Prisma.TransactionClient, productSetId: string, now: Date) {
  const pins = await tx.setIdentity.findMany({ where: { productSetId }, select: { origin: true, externalId: true } });
  if (pins.length === 0) return;
  const deleted = await tx.deletedRelease.findMany({
    where: { OR: pins },
    select: { type: true, region: true },
    distinct: ["type", "region"],
  });
  for (const { type, region } of deleted) {
    if ((await tx.releaseEvent.count({ where: { productSetId, type, region, archivedAt: null } })) > 0) continue;
    for (const pin of pins) {
      const key = { ...pin, type, region };
      await tx.deletedRelease.upsert({
        where: { origin_externalId_type_region: key },
        update: {},
        create: { ...key, deletedAt: now },
      });
    }
  }
}

export async function rememberForNewPins(productSetIds: string[], now: Date) {
  for (const productSetId of productSetIds) {
    await prisma.$transaction((tx) => rememberForAllPins(tx, productSetId, now));
  }
}

export async function listDeletedReleases() {
  return prisma.deletedRelease.findMany({ select: { origin: true, externalId: true, type: true, region: true } });
}

/** Far longer than a cleanup takes; the default of 5 seconds is not enough for the first one. */
const DELETE_TIMEOUT_MS = 120_000;

/**
 * Deletes everything and marks the cleanup done, all or nothing: a run that
 * dies halfway has deleted nothing, so the next one starts from the same state.
 * Whatever is attached to an event or product goes with it (onDelete: Cascade).
 */
export async function deleteCleanupTargets(cleanupId: string, targets: CleanupTargets, finishedAt: Date): Promise<void> {
  const { historyBefore, keepRunIds } = targets;
  await prisma.$transaction(
    async (tx) => {
      await rememberDeleted(tx, targets.rememberEventIds, finishedAt);
      await tx.releaseEvent.deleteMany({ where: { id: { in: targets.eventIds } } });
      // Re-checked here, so a product that gained an event meanwhile survives.
      await tx.productSet.deleteMany({ where: { id: { in: targets.productSetIds }, releaseEvents: { none: {} } } });
      await tx.rawPayload.deleteMany({ where: { id: { in: targets.payloadIds } } });
      await tx.providerRun.deleteMany({ where: { startedAt: { lt: historyBefore }, scanRunId: { notIn: keepRunIds } } });
      await tx.runDiff.deleteMany({ where: { createdAt: { lt: historyBefore }, scanRunId: { notIn: keepRunIds } } });
      await tx.scanRun.deleteMany({ where: { createdAt: { lt: historyBefore }, id: { notIn: keepRunIds } } });
      await tx.coverageGap.deleteMany({ where: { closedAt: { lt: historyBefore } } });
      await tx.cleanupRun.update({
        where: { id: cleanupId },
        data: { status: "SUCCEEDED", note: null, finishedAt, notifiedAt: null },
      });
    },
    { timeout: DELETE_TIMEOUT_MS },
  );
}

// ---------------------------------------------------------------------------
// The record of each cleanup
// ---------------------------------------------------------------------------

export async function isCleanupDone(cutoff: Date): Promise<boolean> {
  return (await prisma.cleanupRun.count({ where: { cutoff, status: "SUCCEEDED" } })) > 0;
}

/** Starts this cutoff's cleanup, taking over the row of an earlier attempt that didn't succeed. */
export async function startCleanup(cutoff: Date, startedAt: Date) {
  const unfinished = await prisma.cleanupRun.findFirst({ where: { cutoff, status: { not: "SUCCEEDED" } } });
  return unfinished ?? (await prisma.cleanupRun.create({ data: { cutoff, status: "STARTED", startedAt } }));
}

export async function recordCleanupCounts(id: string, counts: CleanupCounts, startedAt: Date) {
  return prisma.cleanupRun.update({ where: { id }, data: { counts, startedAt } });
}

/** Records an attempt that deleted nothing. Admins hear of it once, not on every attempt with the same outcome. */
export async function recordCleanupStopped(params: { id: string; status: CleanupStatus; note: string; finishedAt: Date }) {
  const { id, ...data } = params;
  const before = await prisma.cleanupRun.findUniqueOrThrow({ where: { id }, select: { status: true } });
  return prisma.cleanupRun.update({
    where: { id },
    data: { ...data, ...(before.status === data.status ? {} : { notifiedAt: null }) },
  });
}

export async function getUnannouncedCleanups() {
  return prisma.cleanupRun.findMany({
    where: { notifiedAt: null, status: { not: "STARTED" } },
    orderBy: { startedAt: "asc" },
  });
}

export async function markCleanupsAnnounced(ids: string[], now: Date) {
  await prisma.cleanupRun.updateMany({ where: { id: { in: ids } }, data: { notifiedAt: now } });
}
