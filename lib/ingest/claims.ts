import type { SourceTier, WindowGranularity } from "@/app/generated/prisma/client";
import { isSameDate, type CandidateDate, type ClaimRecord, type Origin } from "./types";

/**
 * Works out what each source currently says about one event, from its stored
 * claims plus what this run read.
 *
 * A source's last word stands until its page is read again and says something
 * else. So a claim counts when this run read it, or when the source was not
 * read this run (page unchanged, blocked, or unparseable) and the claim came
 * from its last successful read. A source that *was* read and no longer lists
 * the product has withdrawn its claim.
 *
 * Pure, so the rules are testable without a database.
 */

/** A stored SourceClaim reduced to what this module needs (see ingestRepo.getClaimHistoryForEvent). */
export type StoredClaim = {
  origin: string | null;
  scanRunId: string | null;
  tier: SourceTier;
  confidenceWeight: number;
  url: string;
  dateExact: Date | null;
  dateStart: Date | null;
  dateEnd: Date | null;
  windowGranularity?: WindowGranularity | null;
  heldSince?: Date | null;
  lastVerifiedAt: Date | null;
  createdAt: Date;
};

/** What one provider said about one event this run. */
export type ObservedClaim = {
  origin: Origin;
  tier: SourceTier;
  date: CandidateDate;
  url: string;
  confidenceWeight?: number;
};

/** How one origin stands for one game, across the provider(s) that speak for it. */
export type OriginReads = {
  /** A provider for this origin was successfully read this run. */
  readNow: boolean;
  /** Runs whose claims still stand: the last successful read of each provider *not* read this run. */
  standingRunIds: string[];
  /** The last successful read of every provider, including those read again this run. */
  previousRunIds: string[];
};

/**
 * Reconstructs a claim's date from the flat columns. A span with no granularity
 * comes back as a RANGE; for a claim stored before that column existed it may
 * really have been a WINDOW, which only matters until the source is next read.
 */
export function claimDateFromStored(claim: StoredClaim): CandidateDate {
  if (claim.dateExact) return { kind: "EXACT", date: claim.dateExact };
  if (claim.dateStart && claim.dateEnd) {
    return claim.windowGranularity
      ? { kind: "WINDOW", granularity: claim.windowGranularity, start: claim.dateStart, end: claim.dateEnd }
      : { kind: "RANGE", start: claim.dateStart, end: claim.dateEnd };
  }
  return { kind: "TBD" };
}

function saidAt(claim: StoredClaim): Date {
  return claim.lastVerifiedAt ?? claim.createdAt;
}

/**
 * When an origin started saying the date in its latest claim, from history
 * alone. Used for claims from before `heldSince` was stored; runs in which the
 * origin was silent cannot be told apart from ones in which it was not read.
 */
function heldSinceFromHistory(claims: StoredClaim[]): Date {
  const newestFirst = [...claims].sort((a, b) => saidAt(b).getTime() - saidAt(a).getTime());
  const date = claimDateFromStored(newestFirst[0]);
  let since = saidAt(newestFirst[0]);
  for (const claim of newestFirst) {
    if (!isSameDate(claimDateFromStored(claim), date)) break;
    since = claim.heldSince ?? saidAt(claim);
    if (claim.heldSince) break;
  }
  return since;
}

function latest(claims: StoredClaim[]): StoredClaim | undefined {
  return claims.reduce<StoredClaim | undefined>(
    (newest, claim) => (!newest || saidAt(claim).getTime() >= saidAt(newest).getTime() ? claim : newest),
    undefined,
  );
}

/**
 * One claim per origin. A source that lists the same event twice in one read is
 * weighed and stored as one claim: the one matching what it said last time, so
 * the answer doesn't depend on page order, otherwise the last one with a date.
 */
function oneObservationPerOrigin(observed: ObservedClaim[], previous: Map<Origin, StoredClaim>): ObservedClaim[] {
  const byOrigin = new Map<Origin, ObservedClaim>();
  for (const claim of observed) {
    const existing = byOrigin.get(claim.origin);
    const before = previous.get(claim.origin);
    if (existing) {
      const matchesBefore = before !== undefined && isSameDate(claimDateFromStored(before), existing.date);
      if (existing.date.kind !== "TBD" && (matchesBefore || claim.date.kind === "TBD")) continue;
    }
    byOrigin.set(claim.origin, claim);
  }
  return [...byOrigin.values()];
}

export type StandingClaims = {
  claims: ClaimRecord[];
  /** Official origins that listed this product before and, when last read, no longer did. */
  removedFrom: Origin[];
};

export function buildStandingClaims(params: {
  history: StoredClaim[];
  observed: ObservedClaim[];
  /** Keyed by origin. An origin missing here has never been read, so it can neither stand nor withdraw. */
  reads: Map<Origin, OriginReads>;
  now: Date;
}): StandingClaims {
  const { history, reads, now } = params;

  const byOrigin = new Map<Origin, StoredClaim[]>();
  for (const claim of history) {
    if (!claim.origin) continue;
    byOrigin.set(claim.origin, [...(byOrigin.get(claim.origin) ?? []), claim]);
  }

  // The claim each origin made when it was last read. An origin with no read on
  // record predates that bookkeeping, so its latest claim is the best answer.
  const previous = new Map<Origin, StoredClaim>();
  for (const [origin, claims] of byOrigin) {
    const runIds = reads.get(origin)?.previousRunIds ?? [];
    const claim = latest(runIds.length > 0 ? claims.filter((c) => runIds.includes(c.scanRunId ?? "")) : claims);
    if (claim) previous.set(origin, claim);
  }

  const heldSince = (claim: StoredClaim): Date =>
    claim.heldSince ??
    heldSinceFromHistory((byOrigin.get(claim.origin as Origin) ?? []).filter((c) => saidAt(c) <= saidAt(claim)));

  const records: ClaimRecord[] = [];
  const standing = new Set<Origin>();

  for (const claim of oneObservationPerOrigin(params.observed, previous)) {
    standing.add(claim.origin);
    const before = previous.get(claim.origin);
    records.push({
      origin: claim.origin,
      tier: claim.tier,
      date: claim.date,
      // Unbroken only if it said the same thing when last read. A date that
      // drifts by two days a night has not stopped moving, so this compares
      // exactly rather than within the gate's agreement window.
      heldSince: before && isSameDate(claimDateFromStored(before), claim.date) ? heldSince(before) : now,
      seenInCurrentRun: true,
      lastSeenAt: now,
      confidenceWeight: claim.confidenceWeight,
      url: claim.url,
    });
  }

  for (const [origin, claims] of byOrigin) {
    if (standing.has(origin)) continue;
    const runIds = reads.get(origin)?.standingRunIds ?? [];
    const claim = latest(claims.filter((c) => runIds.includes(c.scanRunId ?? "")));
    if (!claim) continue;
    standing.add(origin);
    records.push({
      origin,
      tier: claim.tier,
      date: claimDateFromStored(claim),
      heldSince: heldSince(claim),
      seenInCurrentRun: false,
      lastSeenAt: saidAt(claim),
      confidenceWeight: claim.confidenceWeight,
      url: claim.url,
    });
  }

  const officialStands = records.some((claim) => claim.tier === "OFFICIAL");
  const removedFrom = officialStands
    ? []
    : [...byOrigin]
        .filter(([origin, claims]) => reads.has(origin) && !standing.has(origin) && latest(claims)?.tier === "OFFICIAL")
        .map(([origin]) => origin);

  return { claims: records, removedFrom };
}
