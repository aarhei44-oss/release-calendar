import type { ReleaseStatus, SourceDisposition } from "@/app/generated/prisma/client";
import { computeConfidenceAndStatus, type ClaimForConfidence } from "./confidence";
import {
  ORIGINS,
  calendarDaysBetween,
  dateGapDays,
  datesAgreeWithin,
  hasDate,
  isPastDate,
  isSameDate,
  oneDateContainsOther,
  originsAreIndependent,
  serializeDate,
  tierRank,
  type CandidateDate,
  type ClaimRecord,
  type GateRule,
  type Origin,
  type OriginRegistry,
  type PendingMove,
  type PublishedState,
  type ReviewDetail,
  type ReviewIssue,
  type Verdict,
  type VerdictReason,
} from "./types";

/**
 * The gate: given every source's standing word about one release event, decide
 * what the calendar should show.
 *
 * The date is chosen by the first of these that applies:
 *
 *  1. An official date (G1).
 *  2. The date most independent sources agree on, within 3 days (G2).
 *  3. On a tie, the date already showing (G5).
 *  4. On a tie with nothing showing, a retailer's date once it has held for 7
 *     days (G3).
 *  5. One source alone: a prerelease date matching the game's schedule (G8), or
 *     a retailer's date once it has held for 7 days (G3).
 *
 * A chosen date more than 14 days from the one showing then has to stand for 3
 * days before it is applied (G6). Nothing here waits for a person: every
 * outcome either applies now or resolves itself as the evidence settles.
 *
 * Two properties are structural, not incidental:
 *
 *  - It is a pure function. No I/O, no imports that reach a database, and no
 *    reads of the system clock: `now` is an input. That is what makes replay
 *    (lib/ingest/replay.ts) meaningful.
 *  - It never deletes, archives or cancels anything. Silence is not evidence
 *    (G7), and only an actual announcement can say a product was cancelled. An
 *    event it finds CANCELLED was marked by a rule that used to infer it, so
 *    that status is always replaced (see repairedStatus).
 */

/**
 * Every tunable number the gate uses, in one place, because these are
 * judgement calls about the TCG release world rather than facts:
 *
 *  - agreementDays: release dates get restated with a day or two of slop
 *    across time zones and "street date vs. ship date" conventions. Three days
 *    absorbs that without absorbing a genuine one-week delay.
 *  - retailerHoldDays: retailer listings routinely carry placeholder dates
 *    (end-of-month, end-of-quarter) that get corrected within a few days.
 *  - largeShiftDays / largeShiftHoldDays: a date that jumps more than two weeks
 *    is as likely to be a parsing or identity error as a real delay. An error
 *    is usually gone within days; a delay is still there.
 */
export const GATE_THRESHOLDS = {
  /** Max distance, in days, at which two dates count as the same date. */
  agreementDays: 3,
  /** Calendar days a RETAILER date must have held before it can publish without agreement. */
  retailerHoldDays: 7,
  /** A published date moving further than this, in days, has to stand for a while first. */
  largeShiftDays: 14,
  /** Calendar days such a move must stand before it is applied. */
  largeShiftHoldDays: 3,
} as const;

const DEFAULT_CONFIDENCE_WEIGHT = 0.8;

export type GateInput = {
  /** Injected rather than read from Date.now() so every rule is testable at an exact boundary. */
  now: Date;
  /** Every *standing* claim about this event, at most one per origin (lib/ingest/claims.ts). */
  claims: ClaimRecord[];
  /** What the event currently shows, or null for an event created this run. */
  published: PublishedState | null;
  /** Defaults to the production ORIGINS; tests can substitute their own lineage. */
  origins?: OriginRegistry;
  /**
   * Dates this event is independently expected to fall on: the prerelease dates
   * a game's published schedule implies for its shelf date
   * (lib/ingest/prerelease.ts), supplied for PRERELEASE groups only. Empty for
   * every other event, which makes G8 inert.
   */
  expectedDates?: CandidateDate[];
  /** The big move already waiting on this event, if any. */
  pendingMove?: PendingMove | null;
  /** Official origins that used to list this product and, when last read, no longer did. */
  removedFrom?: Origin[];
};

/** The date the evidence supports, before pins and big moves are considered. */
type Choice =
  | { kind: "PUBLISH"; rule: GateRule; reason: VerdictReason; date: CandidateDate; origins: Origin[] }
  | { kind: "HOLD"; rule: GateRule; reason: VerdictReason; origins: Origin[] };

export function evaluateGate(input: GateInput): Verdict {
  const { claims, published, now } = input;
  const choice = chooseDate(input);

  if (choice.kind === "HOLD") {
    return finish(input, {
      action: claims.length === 0 ? "STALE" : "HOLD",
      rule: choice.rule,
      reason: choice.reason,
      supportingOrigins: choice.origins,
      ...keepShowing(claims, published),
    });
  }

  // A pinned date outranks the rules until they reach the same one, at which
  // point the pin has nothing left to protect and is released.
  if (published?.pinned && !isSameDate(published.date, choice.date)) {
    return finish(input, {
      action: "HOLD",
      rule: choice.rule,
      reason: "PINNED",
      supportingOrigins: choice.origins,
      ...keepShowing(claims, published),
    });
  }

  const shift = shiftDays(published, choice.date);
  if (shift > GATE_THRESHOLDS.largeShiftDays) {
    // The clock carries over while the evidence keeps giving that date (to
    // within the agreement window); a different date starts its own.
    const pending = input.pendingMove ?? null;
    const since =
      pending && datesAgreeWithin(pending.date, choice.date, GATE_THRESHOLDS.agreementDays) ? pending.since : now;
    if (calendarDaysBetween(since, now) < GATE_THRESHOLDS.largeShiftHoldDays) {
      return finish(
        input,
        {
          action: "FLAG",
          rule: "G6",
          reason: "LARGE_SHIFT",
          supportingOrigins: choice.origins,
          ...keepShowing(claims, published),
        },
        { date: choice.date, since, shift, origins: choice.origins },
      );
    }
  }

  const scored = scoreClaims(claims, choice.date);
  return finish(input, {
    action: "PUBLISH",
    rule: choice.rule,
    reason: choice.reason,
    date: choice.date,
    // A released event stays released while its sources keep restating the same
    // past date, which they do long after a product ships. A date that has moved
    // to somewhere still in the future is a real slip, so it falls through to
    // the score and the event stops being "released".
    status: published?.status === "RELEASED" && isPastDate(choice.date, now) ? "RELEASED" : scored.status,
    confidence: scored.confidence,
    supportingOrigins: choice.origins,
  });
}

// ---------------------------------------------------------------------------
// Choosing a date
// ---------------------------------------------------------------------------

function chooseDate(input: GateInput): Choice {
  const { claims, published, now } = input;
  const registry = input.origins ?? ORIGINS;

  // G7 -- no source stands behind this event. That changes nothing: not being
  // listed is not an announcement.
  if (claims.length === 0) return { kind: "HOLD", rule: "G7", reason: "ABSENT", origins: [] };

  const dated = claims.filter((claim) => hasDate(claim.date));
  if (dated.length === 0) return { kind: "HOLD", rule: "NONE", reason: "NO_DATED_CLAIMS", origins: [] };

  // G4 -- SPECULATIVE sources tell us a product is coming at all; they never
  // put a date on the calendar, and never veto one either. Filtered out rather
  // than given a low weight, because enough agreement can overcome a weight.
  const eligible = dated.filter((claim) => claim.tier !== "SPECULATIVE");
  if (eligible.length === 0) {
    return { kind: "HOLD", rule: "G4", reason: "SPECULATIVE_ONLY", origins: uniqueOrigins(dated) };
  }

  const publish = (rule: GateRule, reason: VerdictReason, claim: ClaimRecord): Choice => ({
    kind: "PUBLISH",
    rule,
    reason,
    date: claim.date,
    origins: uniqueOrigins(eligible.filter((other) => agree(other, claim))),
  });
  const heldLongEnough = (claim: ClaimRecord) =>
    claim.tier === "RETAILER" && calendarDaysBetween(claim.heldSince, now) >= GATE_THRESHOLDS.retailerHoldDays;

  // ----- G1: an official date, whatever anyone else says. -----
  const official = eligible.filter((claim) => claim.tier === "OFFICIAL");
  if (official.length > 0) {
    const leaders = bestSupported(official, eligible, registry);
    const settled = commonGround(leaders);
    if (settled.length > 0) return publish("G1", "OFFICIAL_SINGLE", preferred(settled));
    // Two publishers disagreeing with equal support. No game has two official
    // origins today; if one ever does, the date showing stays, and failing that
    // the longest-standing one is used.
    if (published?.date) return { kind: "HOLD", rule: "G5", reason: "CONFLICT", origins: [] };
    return publish("G1", "OFFICIAL_SINGLE", preferred(leaders));
  }

  const leaders = bestSupported(eligible, eligible, registry);
  const settled = commonGround(leaders);
  const support = independentSupport(leaders[0], eligible, registry);

  // ----- G2: more independent sources agree on this date than on any other. -----
  if (settled.length > 0 && support >= 2) {
    // The sources behind it agree to within three days, so this only picks
    // which of their near-identical dates to show.
    const backers = eligible.filter((claim) => settled.some((leader) => agree(leader, claim)));
    return publish("G2", "INDEPENDENT_AGREEMENT", preferred(backers));
  }

  // ----- G5: a tie. Keep what is showing; otherwise the retailer's date. -----
  if (settled.length === 0) {
    if (published?.date) return { kind: "HOLD", rule: "G5", reason: "CONFLICT", origins: [] };
    const retailer = leaders.filter(heldLongEnough);
    if (retailer.length > 0) return publish("G3", "RETAILER_STREAK", preferred(retailer));
    return { kind: "HOLD", rule: "NONE", reason: "CONTRADICTED", origins: [] };
  }

  // ----- One source alone. -----
  // G8 -- it states a date the game's own schedule independently predicts, so it
  // has been checked against something other than itself. Prerelease dates need
  // this: often only one community source states them at all.
  const onSchedule = settled.filter((claim) =>
    (input.expectedDates ?? []).some((expected) =>
      datesAgreeWithin(expected, claim.date, GATE_THRESHOLDS.agreementDays),
    ),
  );
  if (onSchedule.length > 0) return publish("G8", "SCHEDULE_CORROBORATED", preferred(onSchedule));

  // G3 -- a retailer's date that has stopped moving.
  const retailer = settled.filter(heldLongEnough);
  if (retailer.length > 0) return publish("G3", "RETAILER_STREAK", preferred(retailer));

  return { kind: "HOLD", rule: "NONE", reason: "AWAITING_CORROBORATION", origins: [] };
}

function agree(a: ClaimRecord, b: ClaimRecord): boolean {
  return datesAgreeWithin(a.date, b.date, GATE_THRESHOLDS.agreementDays);
}

/**
 * Whether two claims cannot both be right. A quarter and a day inside it can:
 * one is only vaguer, so it neither disputes the day nor counts as agreeing.
 */
function disagree(a: ClaimRecord, b: ClaimRecord): boolean {
  return !agree(a, b) && !oneDateContainsOther(a.date, b.date);
}

/**
 * How many independent sources give this claim's date. Origins that share an
 * ancestor count once: a mirror agreeing with its own source is one source with
 * two URLs. Lineages are chains, so picking greedily finds the largest set.
 */
function independentSupport(claim: ClaimRecord, claims: ClaimRecord[], registry: OriginRegistry): number {
  const counted: Origin[] = [];
  for (const other of claims) {
    if (!agree(claim, other)) continue;
    if (counted.every((origin) => originsAreIndependent(origin, other.origin, registry))) counted.push(other.origin);
  }
  return counted.length;
}

/** The candidates whose date has the most independent support among all claims. */
function bestSupported(candidates: ClaimRecord[], claims: ClaimRecord[], registry: OriginRegistry): ClaimRecord[] {
  const support = candidates.map((claim) => independentSupport(claim, claims, registry));
  const most = Math.max(...support);
  return candidates.filter((_, index) => support[index] === most);
}

/** The leaders that no other leader disagrees with. Empty means a tie between different dates. */
function commonGround(leaders: ClaimRecord[]): ClaimRecord[] {
  return leaders.filter((leader) => leaders.every((other) => !disagree(leader, other)));
}

/**
 * Picks one claim among several that do not disagree: an exact day over a span,
 * then the higher tier, then the longest-standing. The last two comparisons
 * exist only so the same inputs always give the same answer.
 */
function preferred(claims: ClaimRecord[]): ClaimRecord {
  return [...claims].sort(
    (a, b) =>
      Number(a.date.kind !== "EXACT") - Number(b.date.kind !== "EXACT") ||
      tierRank(a.tier) - tierRank(b.tier) ||
      a.heldSince.getTime() - b.heldSince.getTime() ||
      a.origin.localeCompare(b.origin) ||
      JSON.stringify(serializeDate(a.date)).localeCompare(JSON.stringify(serializeDate(b.date))),
  )[0];
}

function uniqueOrigins(claims: ClaimRecord[]): Origin[] {
  return [...new Set(claims.map((claim) => claim.origin))];
}

/**
 * How far this date is from the one showing, or 0 when one only narrows the
 * other. An event showing "Q4 2026" that gets a day inside the quarter has not
 * moved, and measuring from the quarter's first day would call 16 October a
 * 15-day move. The same goes for a retailer's day giving way to an official
 * month that contains it.
 */
function shiftDays(published: PublishedState | null, date: CandidateDate): number {
  if (!published?.date) return 0;
  if (oneDateContainsOther(published.date, date)) return 0;
  return dateGapDays(published.date, date) ?? 0;
}

// ---------------------------------------------------------------------------
// Keeping what is showing
// ---------------------------------------------------------------------------

function keepShowing(
  claims: ClaimRecord[],
  published: PublishedState | null,
): Pick<Verdict, "date" | "status" | "confidence"> {
  const date = published?.date ?? null;
  return {
    date,
    status: published?.status === "CANCELLED" ? repairedStatus(claims, date) : (published?.status ?? "RUMORED"),
    confidence: scoreClaims(claims, date).confidence,
  };
}

/**
 * The status of an event wrongly marked CANCELLED. The rule that inferred
 * cancellations from silence is gone, and nothing records an official
 * announcement, so every CANCELLED found here came from that rule. If a
 * standing claim still supports the date, the event goes back to what its
 * evidence says; otherwise it is only a rumour.
 */
function repairedStatus(claims: ClaimRecord[], date: CandidateDate | null): ReleaseStatus {
  const supporting = claims.filter(
    (claim) => claim.tier !== "SPECULATIVE" && datesAgreeWithin(claim.date, date, GATE_THRESHOLDS.agreementDays),
  );
  return supporting.length > 0 ? scoreClaims(claims, date).status : "RUMORED";
}

// ---------------------------------------------------------------------------
// Issues: what admins are told and the decision log records
// ---------------------------------------------------------------------------

type PendingShift = { date: CandidateDate; since: Date; shift: number; origins: Origin[] };

function finish(
  input: GateInput,
  verdict: Omit<Verdict, "issues" | "releasePin">,
  pending: PendingShift | null = null,
): Verdict {
  const { published } = input;
  return {
    ...verdict,
    releasePin: verdict.action === "PUBLISH" && published?.pinned === true,
    issues: findIssues(input, verdict, pending),
  };
}

function findIssues(
  input: GateInput,
  verdict: Pick<Verdict, "action" | "date" | "supportingOrigins">,
  pending: PendingShift | null,
): ReviewIssue[] {
  const { claims, published, now } = input;
  const issues: ReviewIssue[] = [];
  const detail = (extra: Partial<ReviewDetail>): ReviewDetail => ({
    publishedDate: serializeDate(published?.date ?? null),
    proposedDate: null,
    gapDays: null,
    claims: claims.map((claim) => ({
      origin: claim.origin,
      tier: claim.tier,
      date: serializeDate(claim.date) ?? { kind: "TBD" },
      heldDays: calendarDaysBetween(claim.heldSince, now),
      seenInCurrentRun: claim.seenInCurrentRun,
      lastSeenAt: claim.lastSeenAt.toISOString(),
      ...(claim.url ? { url: claim.url } : {}),
    })),
    ...extra,
  });

  if (pending) {
    const applies = new Date(pending.since.getTime() + GATE_THRESHOLDS.largeShiftHoldDays * MS_PER_DAY);
    issues.push({
      reason: "LARGE_SHIFT",
      summary:
        `${pending.origins.join(", ")} moved it from ${describeDate(published?.date ?? null)} to ` +
        `${describeDate(pending.date)}. Applies on ${isoDay(applies)} if the evidence still says so.`,
      detail: detail({
        proposedDate: serializeDate(pending.date),
        gapDays: pending.shift,
        pendingSince: pending.since.toISOString(),
      }),
    });
  }

  // Only while the release is ahead of us. Nobody needs to hear that two sites
  // remember a past date differently.
  const disputed = claims.filter((claim) => claim.tier !== "SPECULATIVE" && hasDate(claim.date));
  const upcoming = verdict.date
    ? !isOver(verdict.date, now)
    : disputed.some((claim) => !isOver(claim.date, now));
  if (upcoming) {
    let widest: number | null = null;
    for (const a of disputed) {
      for (const b of disputed) {
        if (disagree(a, b)) widest = Math.max(widest ?? 0, dateGapDays(a.date, b.date) ?? 0);
      }
    }
    if (widest !== null) {
      const says = disputed.map((claim) => `${claim.origin} says ${describeDate(claim.date)}`).join("; ");
      issues.push({
        reason: "CONFLICT",
        summary: `${says}. Showing ${describeDate(verdict.date)}, ${whyShown(verdict)}.`,
        detail: detail({ publishedDate: serializeDate(verdict.date), gapDays: widest }),
      });
    }
  }

  // Not on the release day itself: official "upcoming" pages drop a product
  // the day it ships.
  const removedFrom = input.removedFrom ?? [];
  const lastDay = lastDayOf(verdict.date);
  if (removedFrom.length > 0 && lastDay !== null && lastDay > now) {
    issues.push({
      reason: "REMOVED_FROM_OFFICIAL",
      summary:
        `${removedFrom.join(", ")} no longer lists it. It may have been cancelled, but nobody has said so; ` +
        `still showing ${describeDate(verdict.date)}.`,
      detail: detail({}),
    });
  }

  return issues;
}

function whyShown(verdict: Pick<Verdict, "action" | "date" | "supportingOrigins">): string {
  if (verdict.action === "PUBLISH") return `from ${verdict.supportingOrigins.join(", ")}`;
  return verdict.date ? "the date it already had" : "because no date has enough support yet";
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function isoDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function describeDate(date: CandidateDate | null): string {
  if (!date || date.kind === "TBD") return "no date";
  return date.kind === "EXACT" ? isoDay(date.date) : `${isoDay(date.start)} to ${isoDay(date.end)}`;
}

/** Whether a date's last day is over. Unlike isPastDate this counts windows, because it decides noise, not status. */
function isOver(date: CandidateDate, now: Date): boolean {
  const lastDay = lastDayOf(date);
  return lastDay !== null && lastDay.getTime() + MS_PER_DAY <= now.getTime();
}

function lastDayOf(date: CandidateDate | null): Date | null {
  if (!date || date.kind === "TBD") return null;
  return date.kind === "EXACT" ? date.date : date.end;
}

// ---------------------------------------------------------------------------
// Status and confidence
// ---------------------------------------------------------------------------

/**
 * Confidence and the CONFIRMED/ANNOUNCED/RUMORED label, via ./confidence's
 * noisy-OR scoring of the standing claims against the settled date.
 *
 * Confidence is a display signal only: it never decides which date is shown.
 */
function scoreClaims(
  claims: ClaimRecord[],
  settledDate: CandidateDate | null,
): { confidence: number; status: ReleaseStatus } {
  const forConfidence: ClaimForConfidence[] = claims.map((claim) => ({
    tier: claim.tier,
    disposition: dispositionAgainst(claim.date, settledDate),
    confidenceWeight: claim.confidenceWeight ?? DEFAULT_CONFIDENCE_WEIGHT,
  }));
  return computeConfidenceAndStatus(forConfidence);
}

function dispositionAgainst(claimDate: CandidateDate, settledDate: CandidateDate | null): SourceDisposition {
  if (!settledDate || !hasDate(settledDate) || !hasDate(claimDate)) return "SUPPORTS";
  return datesAgreeWithin(claimDate, settledDate, GATE_THRESHOLDS.agreementDays) ? "SUPPORTS" : "CONTRADICTS";
}
