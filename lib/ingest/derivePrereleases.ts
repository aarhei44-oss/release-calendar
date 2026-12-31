import type { Region, ReleaseStatus } from "@/app/generated/prisma/client";
import * as ingestRepo from "@/data/ingest/ingestRepo";
import { moveUndatedPrerelease, replaceComputedPrerelease } from "@/data/ingest/mergeRepo";
import { logEvent } from "@/lib/logger";
import { isRecentEnough } from "./cutoff";
import { GATE_THRESHOLDS } from "./gate";
import { prereleaseOccurrencesFor, prereleaseScheduleFor } from "./prerelease";
import { datesAgreeWithin, hasDate, isPastDate, type CandidateDate } from "./types";

/**
 * The derived-prerelease pass: put a prerelease on the calendar for every shelf
 * date confident enough to imply one, and take it back off when that stops
 * being true.
 *
 * Runs after Apply rather than as a gate stage, because it is not reasoning
 * about evidence -- it is restating a date the gate has *already* settled,
 * through the game's published schedule (./prerelease.ts). Running it after
 * Apply also means it reads this run's freshly written shelf dates, including
 * the manual overrides applyVerdictToEvent respects, rather than a state the
 * run is about to change.
 *
 * ## What it owns, and what it must not touch
 *
 * Exactly the rows with a non-null `derivedFromEventId`. Those are invisible to
 * the gate (excluded from both findOrCreateReleaseEvent and
 * getIngestTrackedEvents), carry no source claims, and are reconciled from
 * scratch here every run. Source-backed prerelease events -- Wikipedia's Magic
 * and Lorcana columns, Riot's Pre-Rift -- belong to the gate, and this pass
 * only ever *reads* them, to stand out of their way.
 *
 * ## The two directions
 *
 * Forward: a SHELF event that is CONFIRMED with an exact date, in a game with a
 * schedule, wants one derived row per slot. Backward: a derived row whose
 * anchor no longer qualifies is archived. Archived rather than deleted -- see
 * ingestRepo.archiveDerivedPrereleaseEvent for why, but the short version is
 * that a set slipping a week must not silently unfollow everyone who was
 * following its prerelease.
 *
 * The exception is a row whose place a stated prerelease takes. That one is
 * merged into the stated event, so whoever followed it follows the event that is
 * on the calendar, and hears if its date differs (lib/notifications/dateMoves.ts).
 *
 * A stated prerelease without a date is not in the way: the calendar shows the
 * computed one instead of it, and what people attached to it moves to the
 * computed one, and back if that is retracted. So follows are always on the event
 * that is shown.
 *
 * Reconciliation is stateless: the desired set is computed fresh from the
 * anchors each run and compared against what exists. There is no incremental
 * bookkeeping to drift, so a run that crashed halfway through leaves nothing to
 * repair -- the next run simply computes the same answer again.
 */

/** The database access this pass uses, narrowed so a test fake only has to provide these seven. */
export type DerivePrereleaseDeps = Pick<
  typeof ingestRepo,
  | "getShelfAnchors"
  | "getSourcedPrereleaseDates"
  | "getDerivedPrereleaseEvents"
  | "upsertDerivedPrereleaseEvent"
  | "archiveDerivedPrereleaseEvent"
> & {
  replaceComputedPrerelease: typeof replaceComputedPrerelease;
  moveUndatedPrerelease: typeof moveUndatedPrerelease;
};

const DEFAULT_DEPS: DerivePrereleaseDeps = { ...ingestRepo, replaceComputedPrerelease, moveUndatedPrerelease };

export type DerivePrereleaseResult = {
  /** Derived rows written this run, whether newly created, moved with their anchor, or un-archived. */
  written: number;
  /** Derived rows taken off the calendar: their anchor stopped qualifying, or a source now states the prerelease. */
  retracted: number;
  errors: number;
};

/**
 * A shelf date only anchors a prerelease once the gate has called it CONFIRMED.
 *
 * Anything weaker would put a computed date on the calendar off the back of a
 * date that is itself still being argued about, and the derived event would
 * inherit none of that uncertainty visually -- it would just look like a fact.
 * CONFIRMED is the same bar the calendar already uses to mean "this is
 * happening", so the derived row is never more certain than its anchor.
 */
const ANCHOR_STATUS: ReleaseStatus = "CONFIRMED";

/**
 * RELEASED is CONFIRMED that has since happened (releaseLifecycle.ts), so a
 * released shelf event still anchors its prerelease. Requiring CONFIRMED alone
 * would retract every past prerelease the night after its set shipped -- the
 * lifecycle pass would be quietly erasing calendar history it just recorded.
 */
const QUALIFYING_ANCHOR_STATUSES: ReadonlySet<ReleaseStatus> = new Set<ReleaseStatus>([ANCHOR_STATUS, "RELEASED"]);

type DesiredRow = {
  key: string;
  productSetId: string;
  derivedFromEventId: string;
  derivedSlot: string;
  region: Region;
  date: CandidateDate;
  status: ReleaseStatus;
  confidence: number;
  sourceSummary: string;
};

/** NUL-separated for the same reason identity.ts's identityKey is: no component can forge a collision. */
function rowKey(anchorEventId: string, slotKey: string): string {
  return `${anchorEventId}\0${slotKey}`;
}

type ExistingRow = Awaited<ReturnType<DerivePrereleaseDeps["getDerivedPrereleaseEvents"]>>[number];

/** What the calendar should hold, from its current state: the rows to write, and the stated event that takes each other row's place, if one does. */
async function planPrereleases(installIds: string[], now: Date, deps: DerivePrereleaseDeps) {
  const [anchors, sourced, existing] = await Promise.all([
    deps.getShelfAnchors(installIds),
    deps.getSourcedPrereleaseDates(installIds),
    deps.getDerivedPrereleaseEvents(installIds),
  ]);

  // The prereleases a real source states, per (productSet, region).
  const sourcedByScope = new Map<string, { id: string; date: CandidateDate }[]>();
  const undatedByScope = new Map<string, string>();
  for (const event of sourced) {
    const key = scopeKey(event);
    if (!hasDate(event.date)) undatedByScope.set(key, event.id);
    else sourcedByScope.set(key, [...(sourcedByScope.get(key) ?? []), event]);
  }

  const existingKeys = new Set(existing.map((row) => rowKey(row.derivedFromEventId, row.derivedSlot ?? "")));
  const desired = new Map<string, DesiredRow>();
  /** The stated event covering each slot the schedule calls for. */
  const statedBySlot = new Map<string, string>();
  for (const anchor of anchors) {
    if (!QUALIFYING_ANCHOR_STATUSES.has(anchor.status)) continue;
    const schedule = prereleaseScheduleFor(anchor.game);
    if (!schedule) continue;

    const occurrences = prereleaseOccurrencesFor(anchor.game, anchor.date, anchor.product);
    const stated = sourcedByScope.get(scopeKey(anchor)) ?? [];

    for (const occurrence of occurrences) {
      const key = rowKey(anchor.id, occurrence.slotKey);
      // A real source already covers this occurrence. Stand down rather than
      // put a second, computed prerelease card a few days from a stated one --
      // to a reader those are two events, and only one of them is real. In a
      // game with one prerelease per release that goes for any stated date.
      const covering =
        stated.find((event) => agrees(event.date, occurrence.date)) ??
        (schedule.slots.length === 1 ? stated[0] : undefined);
      if (covering) {
        statedBySlot.set(key, covering.id);
        continue;
      }

      // A release early in a month outlives its prerelease by one cleanup, and
      // must not bring it back. A row still here is left for the cleanup, not
      // retracted: hiding it would be neither kept nor deleted.
      if (!isRecentEnough(occurrence.date, now) && !existingKeys.has(key)) continue;

      desired.set(key, {
        key,
        productSetId: anchor.productSetId,
        derivedFromEventId: anchor.id,
        derivedSlot: occurrence.slotKey,
        region: anchor.region,
        date: occurrence.date,
        // The derived row is exactly as trustworthy as the shelf date it was
        // computed from, so it inherits that confidence rather than inventing
        // one. Nothing here corroborates anything; it restates.
        // Written as what it is *now*, so the lifecycle pass never has to flip a
        // derived row that this pass would otherwise reset to CONFIRMED each night.
        status: isPastDate(occurrence.date, now) ? "RELEASED" : ANCHOR_STATUS,
        confidence: anchor.confidence,
        sourceSummary: `${occurrence.label}, derived from the confirmed release date. ${schedule.note}`,
      });
    }
  }

  /**
   * The stated event that is this unwanted row's prerelease: it covers the row's
   * slot, or has about the row's own date, or is the only one there can be
   * because the game holds one per release. With two weekends, the other
   * weekend's event is not this one. If the product is left with no dated
   * prerelease at all, it is the undated one, which the calendar then shows again.
   */
  const desiredScopes = new Set([...desired.values()].map(scopeKey));
  const replacementFor = (row: ExistingRow): string | null => {
    const key = rowKey(row.derivedFromEventId, row.derivedSlot ?? "");
    if (desired.has(key)) return null;
    const covering = statedBySlot.get(key);
    if (covering) return covering;
    const stated = sourcedByScope.get(scopeKey(row)) ?? [];
    if (stated.length === 0) return desiredScopes.has(scopeKey(row)) ? null : (undatedByScope.get(scopeKey(row)) ?? null);
    const near = stated.find((event) => agrees(event.date, row.date));
    if (near) return near.id;
    return prereleaseScheduleFor(row.game)?.slots.length === 1 ? stated[0].id : null;
  };
  // Earliest first: what was attached to an undated one goes to the first weekend of two.
  const rows = new Map([...desired].sort(([, a], [, b]) => startOf(a.date) - startOf(b.date)));
  return { desired: rows, existing, undatedByScope, replacementFor };
}

function scopeKey(event: { productSetId: string; region: Region }): string {
  return `${event.productSetId}\0${event.region}`;
}

function startOf(date: CandidateDate): number {
  if (date.kind === "TBD") return Infinity;
  return (date.kind === "EXACT" ? date.date : date.start).getTime();
}

function agrees(a: CandidateDate, b: CandidateDate): boolean {
  return datesAgreeWithin(a, b, GATE_THRESHOLDS.agreementDays);
}

/**
 * Moves whatever is attached to a prerelease that is already hidden, computed or
 * undated, to the one that is shown instead. A live run calls it before noting what
 * followers were shown, so that nobody is told of a change that is not this
 * run's. Returns the number of errors.
 */
export async function replaceHiddenPrereleases(
  params: { installIds: string[]; now: Date; scanRunId?: string },
  deps: DerivePrereleaseDeps = DEFAULT_DEPS,
): Promise<number> {
  const { existing, undatedByScope, replacementFor } = await planPrereleases(params.installIds, params.now, deps);
  let errors = 0;
  for (const row of existing) {
    const statedId = row.archivedAt !== null ? replacementFor(row) : null;
    if (statedId && !(await replaceRow(row.id, statedId, params, deps))) errors += 1;
  }
  for (const [scope, undatedId] of undatedByScope) {
    const [shown] = existing
      .filter((row) => row.archivedAt === null && scopeKey(row) === scope)
      .sort((a, b) => startOf(a.date) - startOf(b.date));
    if (shown && !(await attempt(() => deps.moveUndatedPrerelease(undatedId, shown.id), undatedId, shown.id, params.scanRunId))) {
      errors += 1;
    }
  }
  return errors;
}

function replaceRow(
  rowId: string,
  statedId: string,
  { now, scanRunId }: { now: Date; scanRunId?: string },
  deps: DerivePrereleaseDeps,
): Promise<boolean> {
  return attempt(() => deps.replaceComputedPrerelease(rowId, statedId, now), rowId, statedId, scanRunId);
}

/** False, and logged, if it failed. Both events are then as they were, for the next run to try again. */
async function attempt(move: () => Promise<void>, fromId: string, toId: string, scanRunId?: string): Promise<boolean> {
  try {
    await move();
    return true;
  } catch (error) {
    logEvent({
      action: "ingest.replacePrerelease",
      scanRunId,
      releaseEventId: fromId,
      replacedBy: toId,
      outcome: "error",
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

export async function derivePrereleaseEvents(
  params: { installIds: string[]; now: Date; scanRunId?: string },
  deps: DerivePrereleaseDeps = DEFAULT_DEPS,
): Promise<DerivePrereleaseResult> {
  const { installIds, now } = params;
  const result: DerivePrereleaseResult = { written: 0, retracted: 0, errors: 0 };
  if (installIds.length === 0) return result;
  const { desired, existing, replacementFor } = await planPrereleases(installIds, now, deps);

  // ---- Forward: write every row the schedules currently call for. ----
  for (const row of desired.values()) {
    try {
      await deps.upsertDerivedPrereleaseEvent({
        productSetId: row.productSetId,
        derivedFromEventId: row.derivedFromEventId,
        derivedSlot: row.derivedSlot,
        region: row.region,
        date: row.date,
        status: row.status,
        confidence: row.confidence,
        sourceSummary: row.sourceSummary,
        now,
      });
      result.written += 1;
    } catch (error) {
      result.errors += 1;
      logEvent({
        action: "ingest.derivePrerelease",
        scanRunId: params.scanRunId,
        productSetId: row.productSetId,
        releaseEventId: row.derivedFromEventId,
        derivedSlot: row.derivedSlot,
        outcome: "error",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // ---- Backward: retract what the schedules no longer call for. ----
  // Covers every way an anchor can stop qualifying at once -- deleted,
  // archived, un-confirmed, its date gone vague, its game's schedule changed --
  // because "not in the desired set" is the union of all of them. Only a row
  // that a stated event replaces, hidden or not, is merged instead of archived.
  for (const row of existing) {
    const statedId = replacementFor(row);
    if (statedId) {
      if (!(await replaceRow(row.id, statedId, params, deps))) result.errors += 1;
      else if (row.archivedAt === null) result.retracted += 1;
      continue;
    }
    if (row.archivedAt !== null) continue;
    if (desired.has(rowKey(row.derivedFromEventId, row.derivedSlot ?? ""))) continue;
    try {
      await deps.archiveDerivedPrereleaseEvent(row.id, now);
      result.retracted += 1;
    } catch (error) {
      result.errors += 1;
      logEvent({
        action: "ingest.retractPrerelease",
        scanRunId: params.scanRunId,
        releaseEventId: row.id,
        outcome: "error",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return result;
}
