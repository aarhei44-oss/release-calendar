import { lastDayOf, type CandidateDate } from "./types";

/**
 * The one age limit for releases: the first day of the previous month, UTC.
 *
 * The monthly cleanup (lib/ingest/cleanup.ts) deletes events that ended before
 * it, and intake refuses to read them. Source pages go on listing old products
 * for years, so if the two ever used different limits, cleanup would delete
 * events that the same night's run then created again.
 */
export function cleanupCutoff(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
}

/** Whether a date had ended before the cutoff. An undated release is never old. */
export function endedBefore(date: CandidateDate | null, cutoff: Date): boolean {
  const lastDay = lastDayOf(date);
  return lastDay !== null && lastDay < cutoff;
}

/** Whether a release may be ingested, judged as of `reference`. */
export function isRecentEnough(date: CandidateDate, reference: Date): boolean {
  return !endedBefore(date, cleanupCutoff(reference));
}
