import * as cleanupRepo from "@/data/ingest/cleanupRepo";
import type { CleanupCounts, CleanupTargets } from "@/data/ingest/cleanupRepo";
import * as ingestRepo from "@/data/ingest/ingestRepo";
import { logEvent } from "@/lib/logger";
import { cleanupCutoff, endedBefore } from "./cutoff";
import { normalizeRun } from "./normalize";
import { getProvider } from "./providers/registry";
import { deserializeDate, fromEventDateColumns, lastDayOf, type Candidate } from "./types";

/**
 * The monthly cleanup: permanently deletes old releases with everything
 * attached to them, then the products, stored pages and run history nothing
 * needs any more.
 *
 * The first ingest run of each month does it before fetching anything. Whether
 * a month is done is read from the CleanupRun table, not from the date, so a
 * cleanup that failed or was refused is simply tried again by the next run.
 *
 * Deleted releases don't come back because intake uses the same cutoff
 * (./cutoff.ts), including for prereleases computed from a release date, and
 * refuses undated listings of what was deleted (findReturning).
 */

/** How long after its last source dropped it an undated release is deleted. */
export const UNLISTED_DAYS = 30;
/** Stored pages are kept this long, and longer where a later run may still have to read one. */
export const PAYLOAD_DAYS = 30;
/** Run history and diffs are kept this long. */
export const HISTORY_DAYS = 90;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function daysBefore(now: Date, days: number): Date {
  return new Date(now.getTime() - days * MS_PER_DAY);
}

function startOfDay(now: Date): Date {
  return new Date(Math.floor(now.getTime() / MS_PER_DAY) * MS_PER_DAY);
}

// ---------------------------------------------------------------------------
// Which events go
// ---------------------------------------------------------------------------

export type CleanupEvent = Awaited<ReturnType<typeof cleanupRepo.listEventsForCleanup>>[number];
export type CleanupClaim = Awaited<ReturnType<typeof cleanupRepo.listClaimsForCleanup>>[number];

function saidAt(claim: CleanupClaim): Date {
  return claim.lastVerifiedAt ?? claim.createdAt;
}

/** One source's coverage of one game, which is the scope its page is read in. */
function readerKey(claim: CleanupClaim): string {
  return `${claim.installId}\0${claim.origin}`;
}

/** Pure: the undated events that no source has listed for UNLISTED_DAYS. */
export function findUnlisted(events: CleanupEvent[], claims: CleanupClaim[], now: Date): CleanupEvent[] {
  // Every read of each source, seen through the claims it left: a source's claim
  // about an event stands until the first later run in which that source said
  // anything about the same game.
  const readsOf = new Map<string, Map<string, Date>>();
  const claimsOf = new Map<string, CleanupClaim[]>();
  for (const claim of claims) {
    claimsOf.set(claim.releaseEventId, [...(claimsOf.get(claim.releaseEventId) ?? []), claim]);
    if (!claim.origin || !claim.scanRunId) continue;
    const reads = readsOf.get(readerKey(claim)) ?? new Map<string, Date>();
    const known = reads.get(claim.scanRunId);
    if (!known || saidAt(claim) < known) reads.set(claim.scanRunId, saidAt(claim));
    readsOf.set(readerKey(claim), reads);
  }

  const listedUntil = (claim: CleanupClaim): Date => {
    // Claims from before sources were tracked say only when they were made.
    if (!claim.origin || !claim.scanRunId) return saidAt(claim);
    let until = now;
    for (const [runId, readAt] of readsOf.get(readerKey(claim)) ?? []) {
      if (runId !== claim.scanRunId && readAt > saidAt(claim) && readAt < until) until = readAt;
    }
    return until;
  };

  const limit = daysBefore(now, UNLISTED_DAYS);
  return events.filter((event) => {
    if (lastDayOf(fromEventDateColumns(event)) !== null) return false;
    const said = claimsOf.get(event.id) ?? [];
    if (said.length === 0) return (event.lastSeenAt ?? event.createdAt) <= limit;
    return said.every((claim) => listedUntil(claim) <= limit);
  });
}

/** Pure: whether an event is still ahead, by its own date or by a date move waiting to be applied to it. */
export function isUpcoming(event: CleanupEvent, now: Date): boolean {
  const today = startOfDay(now);
  const dates = [
    fromEventDateColumns(event),
    ...event.reviewItems.map((item) => deserializeDate(ingestRepo.reviewDetailOf(item.detail).proposedDate ?? null)),
  ];
  return dates.some((date) => (lastDayOf(date) ?? 0) >= today);
}

// ---------------------------------------------------------------------------
// What must not come back
// ---------------------------------------------------------------------------

type DeletedRelease = Awaited<ReturnType<typeof cleanupRepo.listDeletedReleases>>[number];

/**
 * Pure: the candidates that would recreate a release deleted for its age. A
 * source can go on listing it with no date, or with one just inside the cutoff,
 * and the cutoff alone lets both in. One that gives a date still ahead is let
 * through: that is a real new release under an old id.
 */
export function findReturning(candidates: Candidate[], deleted: DeletedRelease[], now: Date): Set<Candidate> {
  const key = (origin: string, externalId: string, type: string, region: string) =>
    [origin, externalId, type, region].join("\0");
  const known = new Set(deleted.map((row) => key(row.origin, row.externalId, row.type, row.region)));
  const today = startOfDay(now);
  return new Set(
    candidates.filter(
      (candidate) =>
        Object.entries(candidate.externalIds).some(([origin, id]) =>
          known.has(key(origin, id, candidate.type, candidate.region)),
        ) && (lastDayOf(candidate.date) ?? 0) < today,
    ),
  );
}

// ---------------------------------------------------------------------------
// Which stored pages and runs go
// ---------------------------------------------------------------------------

/**
 * Stored pages past their age, except those a later run may still have to read
 * for a source's last word: what each provider was last read from, its newest
 * page, and its newest page that parses. The last two differ while a source is
 * serving something our parser can't read.
 */
async function expiredPayloads(before: Date) {
  const old = await cleanupRepo.listPayloadsBefore(before);
  const reads = await cleanupRepo.listProviderReadRuns();
  const needed = new Set(reads.map((read) => `${read.providerKey}\0${read.payloadRunId}`));
  const neededIds = new Set<string>();

  for (const providerKey of new Set(old.map((payload) => payload.providerKey))) {
    const stored = await ingestRepo.listStoredPayloadRefs(providerKey, Number.MAX_SAFE_INTEGER);
    if (stored.length > 0) neededIds.add(stored[0].id);
    for (const { id } of stored) {
      const payload = await ingestRepo.getStoredPayload(id);
      if (!payload || normalizeRun([{ ...payload, status: "OK" }], getProvider).candidates.length === 0) continue;
      neededIds.add(id);
      break;
    }
  }

  const isNeeded = (payload: (typeof old)[number]) =>
    neededIds.has(payload.id) || needed.has(`${payload.providerKey}\0${payload.scanRunId}`);
  return {
    payloadIds: old.filter((payload) => !isNeeded(payload)).map((payload) => payload.id),
    // The runs behind a kept page or a standing claim stay in the history too.
    keepRunIds: [
      ...new Set([
        ...old.filter(isNeeded).map((payload) => payload.scanRunId),
        ...reads.flatMap((read) => [read.scanRunId, read.payloadRunId]),
      ]),
    ],
  };
}

// ---------------------------------------------------------------------------
// The pass
// ---------------------------------------------------------------------------

export type CleanupOutcome =
  | { status: "SKIPPED" }
  | { status: "SUCCEEDED"; counts: CleanupCounts }
  | { status: "REFUSED" | "FAILED"; note: string };

/**
 * Runs this month's cleanup if it hasn't succeeded yet. The caller must hold the
 * ingest lock.
 *
 * Never throws: a cleanup that can't finish must not stop the night's ingest.
 * `force` runs it again in a month that is already done, for the admin button.
 */
export async function runMonthlyCleanup(params: { now: Date; force?: boolean }): Promise<CleanupOutcome> {
  const { now } = params;
  const cutoff = cleanupCutoff(now);
  let cleanupId: string | null = null;
  let outcome: CleanupOutcome;
  try {
    if (!params.force && (await cleanupRepo.isCleanupDone(cutoff))) return { status: "SKIPPED" };
    cleanupId = (await cleanupRepo.startCleanup(cutoff, now)).id;
    outcome = await cleanUp(cleanupId, cutoff, now);
  } catch (error) {
    outcome = { status: "FAILED", note: error instanceof Error ? error.message : String(error) };
  }

  if (cleanupId && (outcome.status === "REFUSED" || outcome.status === "FAILED")) {
    await cleanupRepo
      .recordCleanupStopped({ id: cleanupId, status: outcome.status, note: outcome.note, finishedAt: now })
      .catch(() => {}); // The database is what failed; the log line below still says so.
  }
  logEvent({
    action: "ingest.monthlyCleanup",
    cutoff: cutoff.toISOString(),
    outcome: outcome.status === "SUCCEEDED" ? "success" : outcome.status === "REFUSED" ? "refused" : "error",
    ...(outcome.status === "SUCCEEDED" ? outcome.counts : {}),
    ...("note" in outcome ? { error: outcome.note } : {}),
  });
  return outcome;
}

async function cleanUp(cleanupId: string, cutoff: Date, now: Date): Promise<CleanupOutcome> {
  const events = await cleanupRepo.listEventsForCleanup();
  const undated = events.filter((event) => lastDayOf(fromEventDateColumns(event)) === null);
  const claims = await cleanupRepo.listClaimsForCleanup([...new Set(undated.map((event) => event.installId))]);

  const old = events.filter((event) => endedBefore(fromEventDateColumns(event), cutoff));
  const unlisted = findUnlisted(undated, claims, now);
  const doomed = [...old, ...unlisted];
  const eventIds = doomed.map((event) => event.id);

  const targets: CleanupTargets = {
    eventIds,
    // Not hidden ones: some are old duplicates of a product that is still live.
    rememberEventIds: old.filter((event) => event.archivedAt === null).map((event) => event.id),
    productSetIds: await cleanupRepo.listProductSetsLeftEmpty(eventIds),
    ...(await expiredPayloads(daysBefore(now, PAYLOAD_DAYS))),
    historyBefore: daysBefore(now, HISTORY_DAYS),
  };
  const counts: CleanupCounts = {
    datedEvents: old.length,
    undatedEvents: unlisted.length,
    ...(await cleanupRepo.countCleanupTargets(targets)),
  };
  await cleanupRepo.recordCleanupCounts(cleanupId, counts, now);

  const upcoming = doomed.filter((event) => isUpcoming(event, now));
  if (upcoming.length > 0) {
    const names = upcoming.slice(0, 5).map((event) => event.name ?? event.id);
    return {
      status: "REFUSED",
      note: `it would have deleted ${upcoming.length} upcoming: ${names.join(", ")}${upcoming.length > names.length ? "..." : ""}`,
    };
  }

  await cleanupRepo.deleteCleanupTargets(cleanupId, targets, now);
  return { status: "SUCCEEDED", counts };
}
