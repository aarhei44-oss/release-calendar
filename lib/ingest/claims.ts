import type { SourceTier, WindowGranularity } from "@/app/generated/prisma/client";
import { GATE_THRESHOLDS } from "./gate";
import {
  ORIGINS,
  dateGapDays,
  datesAgreeWithin,
  isSameDate,
  originsAreIndependent,
  type CandidateDate,
  type ClaimRecord,
  type Origin,
} from "./types";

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
 * A source can list the same event more than once with different dates. Each is
 * stored as its own claim, and one of them is weighed (see weighedEntry), so a
 * source never counts twice and never loses what it said.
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

/** What an origin said in the latest run among these: normally one claim, more if it listed the event more than once. */
function latest(claims: StoredClaim[]): StoredClaim[] {
  const newest = claims.reduce<StoredClaim | undefined>(
    (best, claim) => (!best || saidAt(claim).getTime() >= saidAt(best).getTime() ? claim : best),
    undefined,
  );
  if (!newest) return [];
  return newest.scanRunId ? claims.filter((claim) => claim.scanRunId === newest.scanRunId) : [newest];
}

/** The different dates one origin gives in one read. An undated listing beside a dated one says nothing more. */
function distinctEntries(records: ClaimRecord[]): ClaimRecord[] {
  const dated = records.filter((record) => record.date.kind !== "TBD");
  const distinct: ClaimRecord[] = [];
  for (const record of dated.length > 0 ? dated : records.slice(0, 1)) {
    if (!distinct.some((other) => isSameDate(other.date, record.date))) distinct.push(record);
  }
  // By date, so neither the stored numbering nor any choice depends on page order.
  return distinct.sort((a, b) => dateGapFromEpoch(a.date) - dateGapFromEpoch(b.date) || a.date.kind.localeCompare(b.date.kind));
}

const EPOCH: CandidateDate = { kind: "EXACT", date: new Date(0) };

function dateGapFromEpoch(date: CandidateDate): number {
  return dateGapDays(date, EPOCH) ?? 0;
}

/**
 * Which of several dates one origin gives is weighed: the one most other
 * independent sources support, then the one already showing, then the one it has
 * given for longest, then the earliest.
 */
function weighedEntry(entries: ClaimRecord[], others: ClaimRecord[], showing: CandidateDate | null): ClaimRecord {
  const support = (entry: ClaimRecord) =>
    new Set(
      others
        .filter(
          (other) =>
            originsAreIndependent(entry.origin, other.origin, ORIGINS) &&
            datesAgreeWithin(entry.date, other.date, GATE_THRESHOLDS.agreementDays),
        )
        .map((other) => other.origin),
    ).size;
  return [...entries].sort(
    (a, b) =>
      support(b) - support(a) ||
      Number(isSameDate(b.date, showing)) - Number(isSameDate(a.date, showing)) ||
      a.heldSince.getTime() - b.heldSince.getTime(),
  )[0];
}

export type StandingClaims = {
  /** What the gate weighs: one claim per origin. */
  claims: ClaimRecord[];
  /** Everything read this run, to be stored. `entry` numbers the different dates one origin gave. */
  observed: (ClaimRecord & { entry: number })[];
  /** Official origins that listed this product before and, when last read, no longer did. */
  removedFrom: Origin[];
};

export function buildStandingClaims(params: {
  history: StoredClaim[];
  observed: ObservedClaim[];
  /** Keyed by origin. An origin missing here has never been read, so it can neither stand nor withdraw. */
  reads: Map<Origin, OriginReads>;
  /**
   * Origins that were read this run except for this product's own row. What they
   * said about it before is restated, so that it goes on standing after a run
   * that counts as having read them.
   */
  unreadable?: ReadonlySet<Origin>;
  /** The date the event shows now, which settles which of a source's two dates is weighed. */
  showing?: CandidateDate | null;
  now: Date;
}): StandingClaims {
  const { history, reads, now } = params;

  const byOrigin = new Map<Origin, StoredClaim[]>();
  for (const claim of history) {
    if (!claim.origin) continue;
    byOrigin.set(claim.origin, [...(byOrigin.get(claim.origin) ?? []), claim]);
  }

  // What each origin said when it was last read. An origin with no read on
  // record predates that bookkeeping, so its latest claim is the best answer.
  const previous = new Map<Origin, StoredClaim[]>();
  for (const [origin, claims] of byOrigin) {
    const runIds = reads.get(origin)?.previousRunIds ?? [];
    previous.set(
      origin,
      latest(runIds.length > 0 ? claims.filter((c) => runIds.includes(c.scanRunId ?? "")) : claims),
    );
  }

  const heldSince = (claim: StoredClaim): Date =>
    claim.heldSince ??
    heldSinceFromHistory((byOrigin.get(claim.origin as Origin) ?? []).filter((c) => saidAt(c) <= saidAt(claim)));

  const entries = new Map<Origin, ClaimRecord[]>();
  const add = (record: ClaimRecord) => entries.set(record.origin, [...(entries.get(record.origin) ?? []), record]);

  for (const claim of params.observed) {
    const before = previous.get(claim.origin)?.find((earlier) => isSameDate(claimDateFromStored(earlier), claim.date));
    add({
      origin: claim.origin,
      tier: claim.tier,
      date: claim.date,
      // Unbroken only if it gave this date when last read. A date that
      // drifts by two days a night has not stopped moving, so this compares
      // exactly rather than within the gate's agreement window.
      heldSince: before ? heldSince(before) : now,
      seenInCurrentRun: true,
      lastSeenAt: now,
      confidenceWeight: claim.confidenceWeight,
      url: claim.url,
    });
  }

  for (const origin of params.unreadable ?? []) {
    if (entries.has(origin) || !reads.get(origin)?.readNow) continue;
    for (const claim of previous.get(origin) ?? []) {
      add({
        origin,
        tier: claim.tier,
        date: claimDateFromStored(claim),
        heldSince: heldSince(claim),
        seenInCurrentRun: true,
        lastSeenAt: now,
        confidenceWeight: claim.confidenceWeight,
        url: claim.url,
      });
    }
  }

  for (const [origin, claims] of byOrigin) {
    if (entries.has(origin)) continue;
    const runIds = reads.get(origin)?.standingRunIds ?? [];
    for (const claim of latest(claims.filter((c) => runIds.includes(c.scanRunId ?? "")))) {
      add({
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
  }

  for (const [origin, records] of entries) entries.set(origin, distinctEntries(records));
  const all = [...entries.values()].flat();
  const records = [...entries.values()].map((own) => weighedEntry(own, all, params.showing ?? null));

  const officialStands = records.some((claim) => claim.tier === "OFFICIAL");
  const removedFrom = officialStands
    ? []
    : [...byOrigin]
        .filter(([origin, claims]) => reads.has(origin) && !entries.has(origin) && latest(claims)[0]?.tier === "OFFICIAL")
        .map(([origin]) => origin);

  const observed = [...entries.values()].flatMap((own) =>
    own.map((record, entry) => ({ ...record, entry })).filter((record) => record.seenInCurrentRun),
  );
  return { claims: records, observed, removedFrom };
}
