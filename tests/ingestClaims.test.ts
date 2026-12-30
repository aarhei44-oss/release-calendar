import { describe, expect, it } from "vitest";
import {
  buildStandingClaims,
  claimDateFromStored,
  type ObservedClaim,
  type OriginReads,
  type StoredClaim,
} from "@/lib/ingest/claims";
import type { CandidateDate } from "@/lib/ingest/types";

/**
 * What each source currently says, worked out from stored claims plus tonight's
 * reads. Pure, so every rule is pinned here without a database; the same rules
 * across whole runs are in ingestStandingClaims.test.ts.
 */

const NOW = new Date("2026-06-10T00:00:00.000Z");
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const exact = (iso: string): CandidateDate => ({ kind: "EXACT", date: day(iso) });

function stored(overrides: Partial<StoredClaim> & Pick<StoredClaim, "scanRunId">): StoredClaim {
  return {
    origin: "official",
    tier: "OFFICIAL",
    confidenceWeight: 0.8,
    url: "https://official.example/x",
    dateExact: day("2026-11-06"),
    dateStart: null,
    dateEnd: null,
    heldSince: day("2026-06-01"),
    lastVerifiedAt: day("2026-06-01"),
    createdAt: day("2026-06-01"),
    ...overrides,
  };
}

function observed(overrides: Partial<ObservedClaim> = {}): ObservedClaim {
  return { origin: "official", tier: "OFFICIAL", date: exact("2026-11-06"), url: "https://official.example/x", ...overrides };
}

/** The page was read this run; `previous` is the run it was last read in. */
const readNow = (...previous: string[]): OriginReads => ({ readNow: true, standingRunIds: [], previousRunIds: previous });
/** The page was not read this run; the claims of `runs` stand. */
const notRead = (...runs: string[]): OriginReads => ({ readNow: false, standingRunIds: runs, previousRunIds: runs });

function build(params: {
  history?: StoredClaim[];
  observed?: ObservedClaim[];
  reads?: Record<string, OriginReads>;
  showing?: CandidateDate;
}) {
  return buildStandingClaims({
    history: params.history ?? [],
    observed: params.observed ?? [],
    reads: new Map(Object.entries(params.reads ?? {})),
    showing: params.showing,
    now: NOW,
  });
}

describe("a source's last word stands until its page is read again", () => {
  it("replaces the claim when the page now says something else", () => {
    const { claims, removedFrom } = build({
      history: [stored({ scanRunId: "r1" })],
      observed: [observed({ date: exact("2026-12-04") })],
      reads: { official: readNow("r1") },
    });
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({ date: exact("2026-12-04"), heldSince: NOW, seenInCurrentRun: true });
    expect(removedFrom).toEqual([]);
  });

  it("withdraws the claim when the page was read and no longer lists the product", () => {
    const { claims, removedFrom } = build({ history: [stored({ scanRunId: "r1" })], reads: { official: readNow("r1") } });
    expect(claims).toEqual([]);
    expect(removedFrom).toEqual(["official"]);
  });

  it("keeps the claim when the page was not read, however long ago it was", () => {
    const { claims } = build({ history: [stored({ scanRunId: "r1" })], reads: { official: notRead("r1") } });
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({
      date: exact("2026-11-06"),
      heldSince: day("2026-06-01"),
      seenInCurrentRun: false,
      lastSeenAt: day("2026-06-01"),
    });
  });

  it("does not revive a claim from before the last read", () => {
    // Listed in r1, gone in r2, page unchanged since.
    const { claims, removedFrom } = build({ history: [stored({ scanRunId: "r1" })], reads: { official: notRead("r2") } });
    expect(claims).toEqual([]);
    expect(removedFrom).toEqual(["official"]);
  });

  it("reports a removal only from official sources, and not while another official claim stands", () => {
    const retailer = stored({ scanRunId: "r1", origin: "retailer", tier: "RETAILER" });
    expect(build({ history: [retailer], reads: { retailer: readNow("r1") } }).removedFrom).toEqual([]);

    const second = observed({ origin: "official2" });
    const { removedFrom } = build({
      history: [stored({ scanRunId: "r1" })],
      observed: [second],
      reads: { official: readNow("r1"), official2: readNow() },
    });
    expect(removedFrom).toEqual([]);
  });

  it("neither keeps nor withdraws a claim whose source was never read", () => {
    expect(build({ history: [stored({ scanRunId: "r1" })] })).toEqual({ claims: [], observed: [], removedFrom: [] });
  });
});

describe("how long a date has held", () => {
  it("starts now on first sight and carries over while the date is unchanged", () => {
    expect(build({ observed: [observed()], reads: { official: readNow() } }).claims[0].heldSince).toEqual(NOW);
    const { claims } = build({
      history: [stored({ scanRunId: "r1" })],
      observed: [observed()],
      reads: { official: readNow("r1") },
    });
    expect(claims[0].heldSince).toEqual(day("2026-06-01"));
  });

  it("restarts on a one-day drift, and after the source had dropped the product", () => {
    const history = [stored({ scanRunId: "r1" })];
    const drift = build({ history, observed: [observed({ date: exact("2026-11-07") })], reads: { official: readNow("r1") } });
    expect(drift.claims[0].heldSince).toEqual(NOW);
    // Last read in r2, where it was absent.
    const back = build({ history, observed: [observed()], reads: { official: readNow("r2") } });
    expect(back.claims[0].heldSince).toEqual(NOW);
  });

  it("is worked out from history for claims stored before it was recorded", () => {
    const old = (run: string, on: string, dateExact: string) =>
      stored({ scanRunId: run, heldSince: null, lastVerifiedAt: day(on), createdAt: day(on), dateExact: day(dateExact) });
    const { claims } = build({
      history: [old("r1", "2026-05-01", "2026-10-01"), old("r2", "2026-05-20", "2026-11-06"), old("r3", "2026-06-05", "2026-11-06")],
      reads: { official: notRead("r3") },
    });
    expect(claims[0].heldSince).toEqual(day("2026-05-20"));
  });
});

describe("one source listing the same event twice", () => {
  it("stores both dates, numbered the same way whatever the page order", () => {
    const twice = [observed(), observed({ date: exact("2026-12-04") }), observed()];
    for (const order of [twice, [...twice].reverse()]) {
      const result = build({ observed: order, reads: { official: readNow() } });
      expect(result.observed.map((claim) => [claim.entry, claim.date])).toEqual([
        [0, exact("2026-11-06")],
        [1, exact("2026-12-04")],
      ]);
      expect(result.claims).toHaveLength(1);
    }
  });

  it("weighs the date another independent source supports, over the one showing", () => {
    const { claims } = build({
      observed: [
        observed(),
        observed({ date: exact("2026-12-04") }),
        observed({ origin: "tcgplayer", tier: "RETAILER", date: exact("2026-12-05") }),
      ],
      reads: { official: readNow(), tcgplayer: readNow() },
      showing: exact("2026-11-06"),
    });
    expect(claims.find((claim) => claim.origin === "official")?.date).toEqual(exact("2026-12-04"));
  });

  it("weighs the date showing when no other source settles it, and keeps both held dates and both standing", () => {
    const history = [
      stored({ scanRunId: "r1", heldSince: day("2026-05-01") }),
      stored({ scanRunId: "r1", heldSince: day("2026-05-20"), dateExact: day("2026-12-04") }),
    ];
    const reread = build({
      history,
      observed: [observed(), observed({ date: exact("2026-12-04") })],
      reads: { official: readNow("r1") },
      showing: exact("2026-12-04"),
    });
    expect(reread.claims).toMatchObject([{ date: exact("2026-12-04"), heldSince: day("2026-05-20") }]);
    expect(reread.observed.map((claim) => claim.heldSince)).toEqual([day("2026-05-01"), day("2026-05-20")]);

    const unread = build({ history, reads: { official: notRead("r1") }, showing: exact("2026-12-04") });
    expect(unread.claims).toMatchObject([{ date: exact("2026-12-04"), seenInCurrentRun: false }]);
    expect(unread.observed).toEqual([]);
  });

  it("is weighed as one claim: what it said last time, whatever the page order", () => {
    const history = [stored({ scanRunId: "r1" })];
    const twice = [observed(), observed({ date: exact("2026-12-04") })];
    for (const order of [twice, [...twice].reverse()]) {
      const { claims } = build({ history, observed: order, reads: { official: readNow("r1") } });
      expect(claims.map((claim) => claim.date)).toEqual([exact("2026-11-06")]);
    }
  });

  it("prefers a dated listing over an undated one", () => {
    const twice = [observed(), observed({ date: { kind: "TBD" } })];
    for (const order of [twice, [...twice].reverse()]) {
      const { claims } = build({ observed: order, reads: { official: readNow() } });
      expect(claims.map((claim) => claim.date)).toEqual([exact("2026-11-06")]);
    }
  });
});

describe("claimDateFromStored", () => {
  it("restores every kind of date", () => {
    const span = { dateExact: null, dateStart: day("2026-10-01"), dateEnd: day("2026-12-31") };
    expect(claimDateFromStored(stored({ scanRunId: "r" }))).toEqual(exact("2026-11-06"));
    expect(claimDateFromStored(stored({ scanRunId: "r", ...span }))).toMatchObject({ kind: "RANGE" });
    expect(claimDateFromStored(stored({ scanRunId: "r", ...span, windowGranularity: "QUARTER" }))).toMatchObject({
      kind: "WINDOW",
      granularity: "QUARTER",
    });
    expect(claimDateFromStored(stored({ scanRunId: "r", dateExact: null }))).toEqual({ kind: "TBD" });
  });
});
