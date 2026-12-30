import { z } from "zod";
import type { ProviderStatus } from "@/app/generated/prisma/client";
import { parseFlexibleDate } from "@/lib/ingest/dateParsing";
import { emptyBody, packPayloadBody } from "../fetch";
import { ParseError } from "../normalize";
import { primaryDate, type CandidateDate, type RawPayloadRecord } from "../types";

/**
 * Everything the concrete providers share: the intake cutoff, date coercion,
 * and the RawPayload framing helpers.
 */

/** Every provider drops rows older than the cutoff as it parses, measured from when the page was fetched. */
export { isRecentEnough } from "../cutoff";

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

const QUARTER = /^Q([1-4])\s+(\d{4})$/i;

/**
 * Separators the wikis use for a date range: an en or em dash, a spaced hyphen,
 * or the word "to". A bare hyphen is deliberately not in the list -- it would
 * split "2026-07-25" down the middle.
 */
const RANGE_SPLIT = /\s*(?:–|—|\s-\s|\sto\s)\s*/;

/**
 * Turns a provider's date text into a CandidateDate.
 *
 * Delegates the common formats to ./dateParsing's parseFlexibleDate ("May 9,
 * 2012", "2026-07-25", "December 1993") and adds two forms that parser never
 * needed:
 *
 *  - Quarters ("Q4 2026", "Q3 2027"), which is how Lorcana's and Riftbound's
 *    Wikipedia tables state a set that has a slot but not a date yet.
 *  - Ranges ("July 1999 – March 2003"), which is how Bulbapedia states an
 *    ongoing promo *series* rather than a single release. Parsing these
 *    matters more than it looks: left as TBD they would sail straight through
 *    the intake cutoff, and a decade of discontinued promo lines would
 *    take up permanent residence on the calendar as dateless rumours. Read as
 *    a range starting in 1999, they are dropped like any other old row.
 *
 * Never throws. Unrecognised text becomes TBD, which is the honest answer for
 * "the source said something we do not understand" -- and, unlike a guess, is
 * something the gate already knows how to hold.
 */
export function parseCandidateDateText(raw: string): CandidateDate {
  const text = raw.trim().replace(/\s+/g, " ");
  if (!text) return { kind: "TBD" };

  const parts = text.split(RANGE_SPLIT);
  if (parts.length === 2) {
    const start = parseSingleDateText(parts[0]);
    if (start.kind !== "TBD") {
      const end = parseSingleDateText(parts[1]);
      // An open-ended range ("January 2023 – Present") keeps its start, which
      // drops a series that began long ago as an old release.
      if (end.kind === "TBD") return start;
      const startAt = primaryDate(start);
      const endAt = end.kind === "EXACT" ? end.date : end.end;
      if (startAt && endAt && endAt.getTime() >= startAt.getTime()) {
        return { kind: "RANGE", start: startAt, end: endAt };
      }
      return start;
    }
  }

  return parseSingleDateText(text);
}

/** "April 23-29, 2027" / "June 11 - 17, 2027" */
const SAME_MONTH_DAY_RANGE = /^([A-Za-z]+)\s+(\d{1,2})\s*-\s*(\d{1,2}),\s*(\d{4})$/;
/** "April 30 - May 6, 2027", where the year belongs to the last day. */
const CROSS_MONTH_DAY_RANGE = /^([A-Za-z]+\s+\d{1,2})\s*-\s*([A-Za-z]+\s+\d{1,2}),\s*(\d{4})$/;

/**
 * As parseCandidateDateText, for publishers that state a span of days with the
 * year only once. Both forms are rewritten into one that function understands.
 */
export function parseDaySpanText(raw: string): CandidateDate {
  const text = raw.trim().replace(/\s+/g, " ");

  const sameMonth = SAME_MONTH_DAY_RANGE.exec(text);
  if (sameMonth) {
    const [, month, startDay, endDay, year] = sameMonth;
    return parseCandidateDateText(`${month} ${startDay}, ${year} - ${month} ${endDay}, ${year}`);
  }

  const crossMonth = CROSS_MONTH_DAY_RANGE.exec(text);
  if (crossMonth) {
    const [, start, end, year] = crossMonth;
    const span = parseCandidateDateText(`${start}, ${year} - ${end}, ${year}`);
    // Read back as one day, it ran backwards: "December 29 - January 4, 2027" began the year before.
    return span.kind === "RANGE" ? span : parseCandidateDateText(`${start}, ${Number(year) - 1} - ${end}, ${year}`);
  }

  return parseCandidateDateText(text);
}

function parseSingleDateText(raw: string): CandidateDate {
  const text = raw.trim().replace(/\s+/g, " ");
  if (!text) return { kind: "TBD" };

  const quarter = QUARTER.exec(text);
  if (quarter) {
    const index = Number(quarter[1]) - 1;
    const year = Number(quarter[2]);
    return {
      kind: "WINDOW",
      granularity: "QUARTER",
      start: new Date(Date.UTC(year, index * 3, 1)),
      end: new Date(Date.UTC(year, index * 3 + 3, 0)),
    };
  }

  const parsed = parseFlexibleDate(text);
  switch (parsed.dateType) {
    case "EXACT":
      return { kind: "EXACT", date: parsed.dateExact };
    case "WINDOW":
      return { kind: "WINDOW", granularity: parsed.windowGranularity, start: parsed.windowStart, end: parsed.windowEnd };
    case "TBD":
      return { kind: "TBD" };
  }
}

/**
 * Parses a plain `YYYY-MM-DD` (Scryfall's `released_at`, YGOPRODeck's
 * `tcg_date`) or the naive `YYYY-MM-DDTHH:MM:SS` tcgcsv sends.
 *
 * Anchored to UTC on purpose. The upstreams state a calendar date with no zone;
 * reading it in the server's local zone would move the whole calendar by a day
 * whenever the deploy host's zone changed, and would make a test's answer
 * depend on the machine it ran on.
 */
export function parseIsoDateUtc(raw: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/.exec(raw.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month || date.getUTCDate() !== day) return null;
  return date;
}

// ---------------------------------------------------------------------------
// Payload framing
// ---------------------------------------------------------------------------

/** A payload row for a fetch that produced a body. */
export function okPayload(args: {
  scanRunId: string;
  providerKey: string;
  value: unknown;
  fetchedAt: Date;
  etag?: string | null;
  status?: ProviderStatus;
}): RawPayloadRecord {
  const { body, contentHash } = packPayloadBody(args.value);
  return {
    scanRunId: args.scanRunId,
    providerKey: args.providerKey,
    contentHash,
    body,
    fetchedAt: args.fetchedAt,
    status: args.status ?? "OK",
    etag: args.etag ?? null,
  };
}

/**
 * A payload row for a fetch that produced nothing: a 304, or a body byte-identical
 * to the one already stored.
 *
 * The contentHash is carried forward unchanged so the *next* run can still
 * short-circuit against it -- a NOT_MODIFIED run that forgot the hash would
 * force a full re-parse the run after.
 */
export function notModifiedPayload(args: {
  scanRunId: string;
  providerKey: string;
  contentHash: string;
  fetchedAt: Date;
  etag?: string | null;
}): RawPayloadRecord {
  return {
    scanRunId: args.scanRunId,
    providerKey: args.providerKey,
    contentHash: args.contentHash,
    body: emptyBody(),
    fetchedAt: args.fetchedAt,
    status: "NOT_MODIFIED",
    etag: args.etag ?? null,
  };
}

/**
 * What a payload stores in place of a part that couldn't be fetched, so that
 * parsing it (now or on a replay) knows the part was lost rather than absent.
 */
export const failedPartSchema = z.strictObject({ error: z.string() });
export type FailedPart = z.infer<typeof failedPartSchema>;

/** Failed parts before the whole source is taken to be down, and waiting out more timeouts is pointless. */
export const MAX_FAILED_PARTS = 2;

/**
 * Fetches a provider's parts one by one, storing a FailedPart for one that
 * fails. Throws instead when more than MAX_FAILED_PARTS do, or all of them.
 */
export async function fetchParts<Part, Value>(
  parts: readonly Part[],
  keyOf: (part: Part) => string,
  fetchOne: (part: Part) => Promise<Value>,
): Promise<Record<string, Value | FailedPart>> {
  const stored: Record<string, Value | FailedPart> = {};
  let failed = 0;
  for (const part of parts) {
    try {
      stored[keyOf(part)] = await fetchOne(part);
    } catch (error) {
      failed += 1;
      if (failed > MAX_FAILED_PARTS || failed === parts.length) throw error;
      stored[keyOf(part)] = { error: error instanceof Error ? error.message : String(error) };
    }
  }
  return stored;
}

/**
 * A payload row for a fetch that failed.
 *
 * Returned rather than thrown so that one provider's outage is recorded as that
 * provider's FAILED ProviderRun and the other six are applied normally --
 * fault isolation is the orchestrator's contract, and a provider that throws
 * gets the same treatment, but returning keeps the error message intact.
 */
export function failedPayload(args: {
  scanRunId: string;
  providerKey: string;
  fetchedAt: Date;
  error: unknown;
}): RawPayloadRecord {
  return {
    scanRunId: args.scanRunId,
    providerKey: args.providerKey,
    contentHash: "",
    body: emptyBody(),
    fetchedAt: args.fetchedAt,
    status: "FAILED",
    etag: null,
    error: args.error instanceof Error ? args.error.message : String(args.error),
  };
}

/** Rejects a payload whose decoded shape is not what the provider contract describes. */
export function parseErrorFor(providerKey: string, path: string, message: string, cause?: unknown): ParseError {
  return new ParseError(providerKey, path, message, cause === undefined ? undefined : { cause });
}
