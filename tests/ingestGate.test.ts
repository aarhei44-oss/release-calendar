import { describe, expect, it } from "vitest";
import { GATE_THRESHOLDS, evaluateGate, type GateInput } from "@/lib/ingest/gate";
import {
  originLineage,
  originsAreIndependent,
  type CandidateDate,
  type ClaimRecord,
  type OriginRegistry,
  type PendingMove,
  type PublishedState,
  type Verdict,
} from "@/lib/ingest/types";

/**
 * The gate decides what the calendar shows, so this file is deliberately the
 * most exhaustive one in the repo. Every rule G1-G8 is covered on its own, at
 * its exact threshold boundary, and in combination with the rules it can
 * collide with.
 *
 * Everything here is a plain unit test over a pure function -- no database, no
 * clock, no network. `now` is injected, which is the only reason the absence
 * and streak boundaries can be asserted exactly rather than approximately.
 */

// A hand-built registry rather than the production ORIGINS, so the lineage
// relationships under test are visible right here and cannot drift when a real
// provider is added in a later phase.
const REGISTRY: OriginRegistry = {
  official: { key: "official", tier: "OFFICIAL", derivesFrom: null },
  official2: { key: "official2", tier: "OFFICIAL", derivesFrom: null },
  retailerA: { key: "retailerA", tier: "RETAILER", derivesFrom: null },
  retailerB: { key: "retailerB", tier: "RETAILER", derivesFrom: null },
  communityA: { key: "communityA", tier: "COMMUNITY", derivesFrom: null },
  communityB: { key: "communityB", tier: "COMMUNITY", derivesFrom: null },

  // A community mirror of the official feed, and a mirror of that mirror --
  // the transitive-lineage case G2 must not mistake for corroboration.
  mirror: { key: "mirror", tier: "COMMUNITY", derivesFrom: "official" },
  deepMirror: { key: "deepMirror", tier: "COMMUNITY", derivesFrom: "mirror" },
  // A second mirror of the same official feed: no direct ancestry between it
  // and `mirror`, but a shared root, so still not independent.
  sibling: { key: "sibling", tier: "COMMUNITY", derivesFrom: "official" },

  // A non-official lineage chain, so transitive dependence can be tested
  // without rule G1 short-circuiting the case.
  hub: { key: "hub", tier: "COMMUNITY", derivesFrom: null },
  hubMirror: { key: "hubMirror", tier: "COMMUNITY", derivesFrom: "hub" },
  hubDeep: { key: "hubDeep", tier: "COMMUNITY", derivesFrom: "hubMirror" },

  rumor: { key: "rumor", tier: "SPECULATIVE", derivesFrom: null },
  rumor2: { key: "rumor2", tier: "SPECULATIVE", derivesFrom: null },
};

const NOW = new Date("2026-06-01T00:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;

function exact(iso: string): CandidateDate {
  return { kind: "EXACT", date: new Date(iso) };
}

function daysBefore(days: number): Date {
  return new Date(NOW.getTime() - days * DAY_MS);
}

function claim({
  heldDays = 1,
  ...overrides
}: Partial<ClaimRecord> & Pick<ClaimRecord, "origin"> & { heldDays?: number }): ClaimRecord {
  return {
    tier: REGISTRY[overrides.origin]?.tier ?? "COMMUNITY",
    date: exact("2026-07-01T00:00:00.000Z"),
    heldSince: daysBefore(heldDays),
    seenInCurrentRun: true,
    lastSeenAt: NOW,
    confidenceWeight: 0.8,
    ...overrides,
  };
}

function publishedAt(iso: string, status: PublishedState["status"] = "CONFIRMED"): PublishedState {
  return { date: exact(iso), status };
}

function issue(verdict: Verdict, reason: Verdict["issues"][number]["reason"]) {
  return verdict.issues.find((entry) => entry.reason === reason);
}

function gate(claims: ClaimRecord[], published: PublishedState | null = null, now: Date = NOW) {
  const input: GateInput = { now, claims, published, origins: REGISTRY };
  return evaluateGate(input);
}

/** As `gate`, but hands the gate a schedule to check claims against (rule G8). */
function gateWithSchedule(
  claims: ClaimRecord[],
  expectedDates: CandidateDate[],
  published: PublishedState | null = null,
  now: Date = NOW,
) {
  const input: GateInput = { now, claims, published, origins: REGISTRY, expectedDates };
  return evaluateGate(input);
}

// ---------------------------------------------------------------------------

describe("GATE_THRESHOLDS", () => {
  it("keeps every tunable number in one exported place", () => {
    expect(GATE_THRESHOLDS).toEqual({
      agreementDays: 3,
      retailerHoldDays: 7,
      largeShiftDays: 14,
      largeShiftHoldDays: 3,
    });
  });
});

describe("origin lineage (the basis of G2 independence)", () => {
  it("walks a chain transitively", () => {
    expect(originLineage("hubDeep", REGISTRY)).toEqual(["hubDeep", "hubMirror", "hub"]);
  });

  it("treats an origin as dependent on itself", () => {
    expect(originsAreIndependent("hub", "hub", REGISTRY)).toBe(false);
  });

  it("treats a direct mirror as dependent", () => {
    expect(originsAreIndependent("mirror", "official", REGISTRY)).toBe(false);
  });

  it("treats a transitive mirror as dependent", () => {
    expect(originsAreIndependent("hubDeep", "hub", REGISTRY)).toBe(false);
  });

  it("treats two mirrors of one root as dependent", () => {
    expect(originsAreIndependent("mirror", "sibling", REGISTRY)).toBe(false);
  });

  it("treats unrelated origins as independent", () => {
    expect(originsAreIndependent("retailerA", "communityA", REGISTRY)).toBe(true);
  });

  it("terminates on a cyclic registry instead of hanging", () => {
    const cyclic: OriginRegistry = {
      a: { key: "a", tier: "COMMUNITY", derivesFrom: "b" },
      b: { key: "b", tier: "COMMUNITY", derivesFrom: "a" },
    };
    expect(originLineage("a", cyclic)).toEqual(["a", "b"]);
    expect(originsAreIndependent("a", "b", cyclic)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// G1 -- a single OFFICIAL claim publishes.
// ---------------------------------------------------------------------------

describe("G1: a single OFFICIAL claim publishes", () => {
  it("publishes on one official claim with nothing else on record", () => {
    const verdict = gate([claim({ origin: "official", date: exact("2026-07-01T00:00:00.000Z") })]);
    expect(verdict.action).toBe("PUBLISH");
    expect(verdict.rule).toBe("G1");
    expect(verdict.reason).toBe("OFFICIAL_SINGLE");
    expect(verdict.date).toEqual(exact("2026-07-01T00:00:00.000Z"));
    expect(verdict.status).toBe("CONFIRMED");
    expect(verdict.issues).toEqual([]);
  });

  it("publishes despite a lone uncorroborated community claim disagreeing", () => {
    const verdict = gate([
      claim({ origin: "official", date: exact("2026-07-01T00:00:00.000Z") }),
      claim({ origin: "communityA", date: exact("2026-08-01T00:00:00.000Z") }),
    ]);
    expect(verdict.action).toBe("PUBLISH");
    expect(verdict.rule).toBe("G1");
    expect(verdict.date).toEqual(exact("2026-07-01T00:00:00.000Z"));
  });

  it("does not publish from an official claim that states no date", () => {
    const verdict = gate([claim({ origin: "official", date: { kind: "TBD" } })]);
    expect(verdict.action).toBe("HOLD");
    expect(verdict.reason).toBe("NO_DATED_CLAIMS");
    expect(verdict.date).toBeNull();
  });

  it("publishes a WINDOW date from an official source", () => {
    const window: CandidateDate = {
      kind: "WINDOW",
      granularity: "MONTH",
      start: new Date("2026-07-01T00:00:00.000Z"),
      end: new Date("2026-07-31T00:00:00.000Z"),
    };
    const verdict = gate([claim({ origin: "official", date: window })]);
    expect(verdict.action).toBe("PUBLISH");
    expect(verdict.date).toEqual(window);
  });
});

// ---------------------------------------------------------------------------
// G2 -- two independent origins agreeing.
// ---------------------------------------------------------------------------

describe("G2: two independent origins agreeing within the agreement window", () => {
  it("publishes when two unrelated origins agree", () => {
    const verdict = gate([
      claim({ origin: "retailerA", date: exact("2026-07-01T00:00:00.000Z") }),
      claim({ origin: "communityA", date: exact("2026-07-02T00:00:00.000Z") }),
    ]);
    expect(verdict.action).toBe("PUBLISH");
    expect(verdict.rule).toBe("G2");
    expect(verdict.reason).toBe("INDEPENDENT_AGREEMENT");
  });

  it("publishes the higher-tier claim's date when the two differ slightly", () => {
    const verdict = gate([
      claim({ origin: "communityA", date: exact("2026-07-03T00:00:00.000Z") }),
      claim({ origin: "retailerA", date: exact("2026-07-01T00:00:00.000Z") }),
    ]);
    expect(verdict.action).toBe("PUBLISH");
    expect(verdict.date).toEqual(exact("2026-07-01T00:00:00.000Z"));
    expect(verdict.supportingOrigins.sort()).toEqual(["communityA", "retailerA"]);
  });

  it("publishes at exactly the agreement threshold (3 days)", () => {
    const verdict = gate([
      claim({ origin: "retailerA", date: exact("2026-07-01T00:00:00.000Z") }),
      claim({ origin: "communityA", date: exact("2026-07-04T00:00:00.000Z") }),
    ]);
    expect(verdict.action).toBe("PUBLISH");
    expect(verdict.rule).toBe("G2");
  });

  it("does not publish one day past the agreement threshold", () => {
    const verdict = gate([
      claim({ origin: "retailerA", date: exact("2026-07-01T00:00:00.000Z") }),
      claim({ origin: "communityA", date: exact("2026-07-05T00:00:00.000Z") }),
    ]);
    expect(verdict.action).toBe("HOLD");
    expect(verdict.reason).toBe("CONTRADICTED");
    expect(verdict.date).toBeNull();
  });

  it("does NOT count two origins where one derives from the other", () => {
    const verdict = gate([
      claim({ origin: "hub", date: exact("2026-07-01T00:00:00.000Z") }),
      claim({ origin: "hubMirror", date: exact("2026-07-01T00:00:00.000Z") }),
    ]);
    expect(verdict.action).toBe("HOLD");
    expect(verdict.reason).toBe("AWAITING_CORROBORATION");
    expect(verdict.date).toBeNull();
  });

  it("does NOT count two origins related transitively through a third", () => {
    const verdict = gate([
      claim({ origin: "hub", date: exact("2026-07-01T00:00:00.000Z") }),
      claim({ origin: "hubDeep", date: exact("2026-07-01T00:00:00.000Z") }),
    ]);
    expect(verdict.action).toBe("HOLD");
    expect(verdict.reason).toBe("AWAITING_CORROBORATION");
  });

  it("does NOT count two mirrors of the same upstream root", () => {
    const verdict = gate([
      claim({ origin: "hubMirror", date: exact("2026-07-01T00:00:00.000Z") }),
      claim({ origin: "hubDeep", date: exact("2026-07-01T00:00:00.000Z") }),
    ]);
    expect(verdict.action).toBe("HOLD");
  });

  it("publishes once a genuinely independent third origin joins two dependent ones", () => {
    const verdict = gate([
      claim({ origin: "hub", date: exact("2026-07-01T00:00:00.000Z") }),
      claim({ origin: "hubMirror", date: exact("2026-07-01T00:00:00.000Z") }),
      claim({ origin: "communityA", date: exact("2026-07-01T00:00:00.000Z") }),
    ]);
    expect(verdict.action).toBe("PUBLISH");
    expect(verdict.rule).toBe("G2");
  });

  it("never publishes from a single origin reported twice", () => {
    const verdict = gate([
      claim({ origin: "communityA", date: exact("2026-07-01T00:00:00.000Z") }),
      claim({ origin: "communityA", date: exact("2026-07-01T00:00:00.000Z") }),
    ]);
    expect(verdict.action).toBe("HOLD");
  });
});

// ---------------------------------------------------------------------------
// G3 -- a lone retailer claim, held still for long enough.
// ---------------------------------------------------------------------------

describe("G3: a lone RETAILER date needs to have held for 7 days", () => {
  it("holds at six days", () => {
    const verdict = gate([claim({ origin: "retailerA", heldDays: 6 })]);
    expect(verdict.action).toBe("HOLD");
    expect(verdict.reason).toBe("AWAITING_CORROBORATION");
    expect(verdict.date).toBeNull();
  });

  it("publishes at exactly seven days", () => {
    const verdict = gate([claim({ origin: "retailerA", heldDays: 7 })]);
    expect(verdict.action).toBe("PUBLISH");
    expect(verdict.rule).toBe("G3");
    expect(verdict.reason).toBe("RETAILER_STREAK");
  });

  it("keeps publishing past seven days", () => {
    expect(gate([claim({ origin: "retailerA", heldDays: 20 })]).action).toBe("PUBLISH");
  });

  it("never applies to a COMMUNITY-tier claim, however long its streak", () => {
    const verdict = gate([claim({ origin: "communityA", heldDays: 500 })]);
    expect(verdict.action).toBe("HOLD");
    expect(verdict.reason).toBe("AWAITING_CORROBORATION");
  });

  it("counts calendar days, whatever time of day the runs happen", () => {
    // First read late one evening, judged early on the seventh day after.
    const heldSince = new Date("2026-05-25T23:50:00.000Z");
    expect(gate([claim({ origin: "retailerA", heldSince })], null, new Date("2026-06-01T00:10:00.000Z")).rule).toBe("G3");
    expect(gate([claim({ origin: "retailerA", heldSince })], null, new Date("2026-05-31T23:59:00.000Z")).rule).toBe("NONE");
  });

  it("does not publish while another origin contradicts it and neither has held", () => {
    const verdict = gate([
      claim({ origin: "retailerA", heldDays: 6, date: exact("2026-07-01T00:00:00.000Z") }),
      claim({ origin: "communityA", date: exact("2026-07-20T00:00:00.000Z") }),
    ]);
    expect(verdict.action).toBe("HOLD");
    expect(verdict.reason).toBe("CONTRADICTED");
  });

  it("is not contradicted by a SPECULATIVE claim -- rumour tier cannot veto either", () => {
    const verdict = gate([
      claim({ origin: "retailerA", heldDays: 7, date: exact("2026-07-01T00:00:00.000Z") }),
      claim({ origin: "rumor", date: exact("2026-09-01T00:00:00.000Z") }),
    ]);
    expect(verdict.action).toBe("PUBLISH");
    expect(verdict.rule).toBe("G3");
    expect(verdict.issues).toEqual([]);
  });

  it("is unaffected by a second retailer that agrees -- that is G2's job, and it wins", () => {
    const verdict = gate([
      claim({ origin: "retailerA", heldDays: 1, date: exact("2026-07-01T00:00:00.000Z") }),
      claim({ origin: "retailerB", heldDays: 1, date: exact("2026-07-01T00:00:00.000Z") }),
    ]);
    expect(verdict.action).toBe("PUBLISH");
    expect(verdict.rule).toBe("G2");
  });
});

// ---------------------------------------------------------------------------
// G4 -- speculative never publishes a date.
// ---------------------------------------------------------------------------

describe("G4: SPECULATIVE tier never publishes a date", () => {
  it("holds a dateless RUMORED event when only rumour tier has a date", () => {
    const verdict = gate([claim({ origin: "rumor", date: exact("2026-07-01T00:00:00.000Z") })]);
    expect(verdict.action).toBe("HOLD");
    expect(verdict.rule).toBe("G4");
    expect(verdict.reason).toBe("SPECULATIVE_ONLY");
    expect(verdict.date).toBeNull();
    expect(verdict.status).toBe("RUMORED");
    expect(verdict.supportingOrigins).toEqual(["rumor"]);
  });

  it("does not publish even when two independent rumour origins agree", () => {
    const verdict = gate([
      claim({ origin: "rumor", date: exact("2026-07-01T00:00:00.000Z") }),
      claim({ origin: "rumor2", date: exact("2026-07-01T00:00:00.000Z") }),
    ]);
    expect(verdict.action).toBe("HOLD");
    expect(verdict.rule).toBe("G4");
    expect(verdict.date).toBeNull();
  });

  it("does not publish even on a very long rumour streak", () => {
    const verdict = gate([claim({ origin: "rumor", heldDays: 999 })]);
    expect(verdict.action).toBe("HOLD");
    expect(verdict.rule).toBe("G4");
  });

  it("corroborates an existing dateless RUMORED event without giving it a date", () => {
    const verdict = gate([claim({ origin: "rumor" })], { date: null, status: "RUMORED" });
    expect(verdict.action).toBe("HOLD");
    expect(verdict.rule).toBe("G4");
    expect(verdict.date).toBeNull();
    expect(verdict.status).toBe("RUMORED");
  });

  it("leaves an already-published date untouched", () => {
    const verdict = gate(
      [claim({ origin: "rumor", date: exact("2026-09-01T00:00:00.000Z") })],
      publishedAt("2026-07-01T00:00:00.000Z"),
    );
    expect(verdict.action).toBe("HOLD");
    expect(verdict.date).toEqual(exact("2026-07-01T00:00:00.000Z"));
    expect(verdict.status).toBe("CONFIRMED");
  });

  it("steps aside once a non-speculative claim exists, even an unqualified one", () => {
    const verdict = gate([
      claim({ origin: "rumor", date: exact("2026-07-01T00:00:00.000Z") }),
      claim({ origin: "communityA", date: exact("2026-07-01T00:00:00.000Z") }),
    ]);
    expect(verdict.rule).toBe("NONE");
    expect(verdict.reason).toBe("AWAITING_CORROBORATION");
  });
});

// ---------------------------------------------------------------------------
// Conflicts: official first, then the most independent sources, then what shows.
// ---------------------------------------------------------------------------

describe("conflicts resolve themselves", () => {
  const JULY_1 = exact("2026-07-01T00:00:00.000Z");
  const JULY_10 = exact("2026-07-10T00:00:00.000Z");
  const JULY_20 = exact("2026-07-20T00:00:00.000Z");

  it("the official date wins over any number of others who agree", () => {
    const verdict = gate(
      [
        claim({ origin: "official", date: JULY_1 }),
        claim({ origin: "retailerA", date: JULY_10, heldDays: 90 }),
        claim({ origin: "communityA", date: JULY_10 }),
        claim({ origin: "communityB", date: JULY_10 }),
      ],
      publishedAt("2026-07-10T00:00:00.000Z"),
    );
    expect(verdict).toMatchObject({ action: "PUBLISH", rule: "G1", date: JULY_1, status: "CONFIRMED" });
  });

  it("a standing official date can't be displaced on a night its page didn't change", () => {
    const verdict = gate(
      [
        claim({ origin: "official", date: JULY_1, seenInCurrentRun: false, lastSeenAt: daysBefore(60) }),
        claim({ origin: "retailerA", date: JULY_10, heldDays: 30 }),
      ],
      publishedAt("2026-07-01T00:00:00.000Z"),
    );
    expect(verdict).toMatchObject({ action: "PUBLISH", rule: "G1", date: JULY_1, status: "CONFIRMED" });
  });

  it("without an official date, the date most independent sources give wins", () => {
    const verdict = gate(
      [
        claim({ origin: "retailerA", date: JULY_10, heldDays: 90 }),
        claim({ origin: "communityA", date: JULY_1 }),
        claim({ origin: "communityB", date: JULY_1 }),
      ],
      publishedAt("2026-07-10T00:00:00.000Z"),
    );
    expect(verdict).toMatchObject({ action: "PUBLISH", rule: "G2", date: JULY_1 });
    expect(verdict.supportingOrigins.sort()).toEqual(["communityA", "communityB"]);
  });

  it("counts mirrors of one source once when comparing support", () => {
    // Three origins say July 10, but they are one source; two say July 1.
    const verdict = gate([
      claim({ origin: "hub", date: JULY_10 }),
      claim({ origin: "hubMirror", date: JULY_10 }),
      claim({ origin: "hubDeep", date: JULY_10 }),
      claim({ origin: "communityA", date: JULY_1 }),
      claim({ origin: "retailerA", date: JULY_1 }),
    ]);
    expect(verdict).toMatchObject({ action: "PUBLISH", rule: "G2", date: JULY_1 });
  });

  it("on a tie, keeps the date already showing, however long the retailer's has held", () => {
    const verdict = gate(
      [claim({ origin: "retailerA", date: JULY_10, heldDays: 90 }), claim({ origin: "communityA", date: JULY_1 })],
      publishedAt("2026-07-01T00:00:00.000Z", "ANNOUNCED"),
    );
    expect(verdict).toMatchObject({ action: "HOLD", rule: "G5", reason: "CONFLICT", date: JULY_1, status: "ANNOUNCED" });
  });

  it("a two-against-two tie also keeps what is showing", () => {
    const verdict = gate(
      [
        claim({ origin: "retailerA", date: JULY_10 }),
        claim({ origin: "retailerB", date: JULY_10 }),
        claim({ origin: "communityA", date: JULY_1 }),
        claim({ origin: "communityB", date: JULY_1 }),
      ],
      publishedAt("2026-07-01T00:00:00.000Z"),
    );
    expect(verdict).toMatchObject({ action: "HOLD", rule: "G5", date: JULY_1 });
  });

  it("on a tie with nothing showing, uses the retailer's date once it has held for 7 days", () => {
    const tie = (heldDays: number) =>
      gate([claim({ origin: "retailerA", date: JULY_10, heldDays }), claim({ origin: "communityA", date: JULY_1, heldDays: 90 })]);
    expect(tie(6)).toMatchObject({ action: "HOLD", reason: "CONTRADICTED", date: null });
    expect(tie(7)).toMatchObject({ action: "PUBLISH", rule: "G3", date: JULY_10 });
  });

  it("two official sources that disagree keep what is showing, else the longest-standing", () => {
    const claims = [
      claim({ origin: "official", date: JULY_1, heldDays: 5 }),
      claim({ origin: "official2", date: JULY_20, heldDays: 50 }),
    ];
    expect(gate(claims, publishedAt("2026-07-01T00:00:00.000Z"))).toMatchObject({ action: "HOLD", rule: "G5", date: JULY_1 });
    expect(gate(claims)).toMatchObject({ action: "PUBLISH", rule: "G1", date: JULY_20 });
    // A third source settles it.
    expect(gate([...claims, claim({ origin: "retailerA", date: JULY_1 })])).toMatchObject({ rule: "G1", date: JULY_1 });
  });

  it("a quarter doesn't dispute a day inside it", () => {
    const quarter: CandidateDate = {
      kind: "WINDOW",
      granularity: "QUARTER",
      start: new Date("2026-07-01T00:00:00.000Z"),
      end: new Date("2026-09-30T00:00:00.000Z"),
    };
    const verdict = gate([
      claim({ origin: "retailerA", date: exact("2026-08-14T00:00:00.000Z"), heldDays: 7 }),
      claim({ origin: "communityA", date: quarter }),
    ]);
    expect(verdict).toMatchObject({ action: "PUBLISH", rule: "G3", date: exact("2026-08-14T00:00:00.000Z") });
    expect(verdict.issues).toEqual([]);
  });

  it("does not depend on claim order", () => {
    const claims = [
      claim({ origin: "official", date: JULY_1 }),
      claim({ origin: "official2", date: JULY_20 }),
      claim({ origin: "retailerA", date: JULY_10 }),
    ];
    expect(gate([...claims].reverse()).date).toEqual(gate(claims).date);
  });

  it("treats exactly 3 days apart as agreement and anything more as a conflict", () => {
    const at = (iso: string) =>
      gate([claim({ origin: "official", date: JULY_1 }), claim({ origin: "retailerA", date: exact(iso) })]);
    expect(at("2026-07-04T00:00:00.000Z").issues).toEqual([]);
    expect(issue(at("2026-07-04T12:00:00.000Z"), "CONFLICT")?.detail.gapDays).toBeCloseTo(3.5, 6);
  });
});

describe("the CONFLICT issue", () => {
  it("says what each source said and which date won, and survives JSON storage", () => {
    const verdict = gate(
      [
        claim({ origin: "official", date: exact("2026-07-01T00:00:00.000Z"), url: "https://a.example/x" }),
        claim({ origin: "retailerA", date: exact("2026-07-20T00:00:00.000Z"), heldDays: 12 }),
      ],
      publishedAt("2026-06-20T00:00:00.000Z"),
    );
    const conflict = issue(verdict, "CONFLICT");
    expect(conflict?.summary).toBe(
      "official says 2026-07-01; retailerA says 2026-07-20. Showing 2026-07-01, from official.",
    );
    expect(conflict?.detail.publishedDate).toEqual({ kind: "EXACT", date: "2026-07-01T00:00:00.000Z" });
    expect(conflict?.detail.claims[0]).toMatchObject({ origin: "official", url: "https://a.example/x" });
    expect(conflict?.detail.claims[1]).toMatchObject({ origin: "retailerA", heldDays: 12 });
    expect(JSON.parse(JSON.stringify(conflict))).toEqual(conflict);
  });

  it("is not raised about a release that is already over", () => {
    const verdict = gate(
      [
        claim({ origin: "official", date: exact("2026-05-01T00:00:00.000Z") }),
        claim({ origin: "retailerA", date: exact("2026-05-20T00:00:00.000Z") }),
      ],
      publishedAt("2026-05-01T00:00:00.000Z", "RELEASED"),
    );
    expect(verdict.issues).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// G6 -- big moves have to stand for 3 days.
// ---------------------------------------------------------------------------

describe("G6: a move of more than 14 days applies once it has stood for 3", () => {
  const SHOWING = "2026-07-01T00:00:00.000Z";
  const NEW = "2026-07-20T00:00:00.000Z";
  const move = (iso: string, pendingMove: PendingMove | null, status: PublishedState["status"] = "CONFIRMED") =>
    evaluateGate({
      now: NOW,
      claims: [claim({ origin: "official", date: exact(iso) })],
      published: publishedAt(SHOWING, status),
      origins: REGISTRY,
      pendingMove,
    });

  it("waits on first sight, even when every origin agrees", () => {
    const verdict = gate(
      [
        claim({ origin: "official", date: exact(NEW) }),
        claim({ origin: "retailerA", date: exact(NEW) }),
        claim({ origin: "communityA", date: exact(NEW) }),
      ],
      publishedAt(SHOWING),
    );
    expect(verdict).toMatchObject({ action: "FLAG", rule: "G6", reason: "LARGE_SHIFT", date: exact(SHOWING) });
    expect(issue(verdict, "LARGE_SHIFT")?.detail).toMatchObject({
      proposedDate: { kind: "EXACT", date: NEW },
      gapDays: 19,
      pendingSince: NOW.toISOString(),
    });
  });

  it("still waits after 2 days and applies after 3", () => {
    expect(move(NEW, { date: exact(NEW), since: daysBefore(2) }).action).toBe("FLAG");
    const applied = move(NEW, { date: exact(NEW), since: daysBefore(3) });
    expect(applied).toMatchObject({ action: "PUBLISH", rule: "G1", date: exact(NEW) });
    expect(applied.issues).toEqual([]);
  });

  it("keeps the clock running across a day or two of slop, and keeps the original start", () => {
    const since = daysBefore(2);
    const verdict = move("2026-07-21T00:00:00.000Z", { date: exact(NEW), since });
    expect(issue(verdict, "LARGE_SHIFT")?.detail.pendingSince).toBe(since.toISOString());
    expect(move("2026-07-21T00:00:00.000Z", { date: exact(NEW), since: daysBefore(3) }).action).toBe("PUBLISH");
  });

  it("restarts the clock when the evidence moves to a different date", () => {
    const verdict = move("2026-08-20T00:00:00.000Z", { date: exact(NEW), since: daysBefore(10) });
    expect(verdict.action).toBe("FLAG");
    expect(issue(verdict, "LARGE_SHIFT")?.detail.pendingSince).toBe(NOW.toISOString());
  });

  it("drops the move when the evidence goes back", () => {
    const verdict = move(SHOWING, { date: exact(NEW), since: daysBefore(10) });
    expect(verdict).toMatchObject({ action: "PUBLISH", date: exact(SHOWING) });
    expect(verdict.issues).toEqual([]);
  });

  it("applies a move of exactly 14 days at once, and makes a longer one wait", () => {
    expect(move("2026-07-15T00:00:00.000Z", null)).toMatchObject({ action: "PUBLISH", date: exact("2026-07-15T00:00:00.000Z") });
    expect(move("2026-07-15T12:00:00.000Z", null).action).toBe("FLAG");
  });

  it("covers a move backwards as well as forwards", () => {
    expect(move("2026-06-01T00:00:00.000Z", null).rule).toBe("G6");
  });

  it("is not triggered by one date narrowing the other", () => {
    const october: CandidateDate = {
      kind: "WINDOW",
      granularity: "MONTH",
      start: new Date("2026-10-01T00:00:00.000Z"),
      end: new Date("2026-10-31T00:00:00.000Z"),
    };
    const day = exact("2026-10-30T00:00:00.000Z");
    expect(gate([claim({ origin: "official", date: october })], { date: day, status: "ANNOUNCED" }).date).toEqual(october);
    expect(gate([claim({ origin: "official", date: day })], { date: october, status: "ANNOUNCED" }).date).toEqual(day);
  });

  it("does not apply to a first date, however far out", () => {
    const claims = [claim({ origin: "official", date: exact("2029-01-01T00:00:00.000Z") })];
    expect(gate(claims, null).action).toBe("PUBLISH");
    expect(gate(claims, { date: null, status: "RUMORED" }).action).toBe("PUBLISH");
  });
});

// ---------------------------------------------------------------------------
// G7 -- no source stands behind the event.
// ---------------------------------------------------------------------------

describe("G7: silence never unpublishes or cancels", () => {
  it("keeps the published date and status of an upcoming event", () => {
    expect(gate([], publishedAt("2026-12-01T00:00:00.000Z"))).toMatchObject({
      action: "STALE",
      rule: "G7",
      reason: "ABSENT",
      date: exact("2026-12-01T00:00:00.000Z"),
      status: "CONFIRMED",
    });
  });

  it("keeps a released event released and a dateless rumour a rumour", () => {
    expect(gate([], publishedAt("2026-01-01T00:00:00.000Z", "RELEASED")).status).toBe("RELEASED");
    expect(gate([], { date: null, status: "RUMORED" })).toMatchObject({ status: "RUMORED", date: null });
  });

  it("is not reached while any claim stands, however long ago it was read", () => {
    const verdict = gate(
      [claim({ origin: "official", date: exact("2026-12-01T00:00:00.000Z"), seenInCurrentRun: false, lastSeenAt: daysBefore(365) })],
      publishedAt("2026-12-01T00:00:00.000Z"),
    );
    expect(verdict).toMatchObject({ action: "PUBLISH", rule: "G1", status: "CONFIRMED" });
  });

  it("no combination of evidence ever yields CANCELLED", () => {
    const statuses = ["RUMORED", "ANNOUNCED", "CONFIRMED", "RELEASED", "CANCELLED"] as const;
    const claimSets = [
      [],
      [claim({ origin: "official" })],
      [claim({ origin: "official", date: { kind: "TBD" } })],
      [claim({ origin: "communityA", date: exact("2027-01-01T00:00:00.000Z") })],
    ];
    for (const status of statuses) {
      for (const claims of claimSets) {
        expect(gate(claims, publishedAt("2026-12-01T00:00:00.000Z", status)).status).not.toBe("CANCELLED");
      }
    }
  });
});

describe("an upcoming product removed from its official page", () => {
  const removed = (published: PublishedState) =>
    evaluateGate({ now: NOW, claims: [], published, origins: REGISTRY, removedFrom: ["official"] });

  it("is reported as a possible cancellation without changing the event", () => {
    const verdict = removed(publishedAt("2026-12-01T00:00:00.000Z"));
    expect(verdict).toMatchObject({ status: "CONFIRMED", date: exact("2026-12-01T00:00:00.000Z") });
    expect(issue(verdict, "REMOVED_FROM_OFFICIAL")?.summary).toContain("official no longer lists it");
  });

  it("is normal from release day on, or when it never had a date", () => {
    // Official "upcoming" pages drop a product the day it ships.
    expect(removed(publishedAt(NOW.toISOString())).issues).toEqual([]);
    expect(removed(publishedAt("2026-05-01T00:00:00.000Z", "RELEASED")).issues).toEqual([]);
    expect(removed({ date: null, status: "RUMORED" }).issues).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Undoing cancellations the old rule inferred.
// ---------------------------------------------------------------------------

describe("a wrongly cancelled event", () => {
  const DATE = "2026-12-01T00:00:00.000Z";

  it("recovers fully when an official claim stands", () => {
    const verdict = gate([claim({ origin: "official", date: exact(DATE) })], publishedAt(DATE, "CANCELLED"));
    expect(verdict).toMatchObject({ status: "CONFIRMED", date: exact(DATE) });
  });

  it("recovers on a claim that supports its date but couldn't publish it alone", () => {
    const verdict = gate([claim({ origin: "communityA", date: exact(DATE) })], publishedAt(DATE, "CANCELLED"));
    expect(verdict).toMatchObject({ action: "HOLD", status: "ANNOUNCED", date: exact(DATE) });
  });

  it("returns to RUMORED when nothing supports it, keeping its date", () => {
    expect(gate([], publishedAt(DATE, "CANCELLED"))).toMatchObject({ status: "RUMORED", date: exact(DATE) });
    const elsewhere = [claim({ origin: "communityA", date: exact("2027-03-01T00:00:00.000Z") })];
    expect(gate(elsewhere, publishedAt(DATE, "CANCELLED")).status).toBe("RUMORED");
  });

  it("returns to RUMORED when it never had a date, still listed or not", () => {
    const undated: PublishedState = { date: null, status: "CANCELLED" };
    expect(gate([claim({ origin: "communityA", date: { kind: "TBD" } })], undated).status).toBe("RUMORED");
    expect(gate([], undated).status).toBe("RUMORED");
  });
});

// ---------------------------------------------------------------------------
// Pins left over from when admins could set them.
// ---------------------------------------------------------------------------

describe("a pinned date", () => {
  const pinned: PublishedState = { ...publishedAt("2026-07-01T00:00:00.000Z"), pinned: true };

  it("stays while the rules say something else, and starts no pending move", () => {
    const verdict = gate([claim({ origin: "official", date: exact("2026-08-20T00:00:00.000Z") })], pinned);
    expect(verdict).toMatchObject({ action: "HOLD", reason: "PINNED", date: pinned.date, releasePin: false });
    expect(verdict.issues).toEqual([]);
  });

  it("is released once the rules reach the same date, and not for one merely close", () => {
    expect(gate([claim({ origin: "official", date: exact("2026-07-02T00:00:00.000Z") })], pinned).releasePin).toBe(false);
    const verdict = gate([claim({ origin: "official", date: exact("2026-07-01T00:00:00.000Z") })], pinned);
    expect(verdict).toMatchObject({ action: "PUBLISH", releasePin: true, date: pinned.date });
  });

  it("is not released by evidence that doesn't publish", () => {
    expect(gate([claim({ origin: "communityA", date: exact("2026-07-01T00:00:00.000Z") })], pinned).releasePin).toBe(false);
    expect(gate([], pinned).releasePin).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Rule interactions.
// ---------------------------------------------------------------------------

describe("rule interactions", () => {
  it("a conflict and a big move can hold at once, and both are reported", () => {
    const verdict = gate(
      [
        claim({ origin: "official", date: exact("2026-08-01T00:00:00.000Z") }),
        claim({ origin: "retailerA", date: exact("2026-07-01T00:00:00.000Z") }),
      ],
      publishedAt("2026-07-01T00:00:00.000Z"),
    );
    expect(verdict.rule).toBe("G6");
    expect(verdict.issues.map((entry) => entry.reason).sort()).toEqual(["CONFLICT", "LARGE_SHIFT"]);
  });

  it("G4 wins over G3: a speculative date is still speculative however long it holds", () => {
    expect(gate([claim({ origin: "rumor", heldDays: 50 })]).rule).toBe("G4");
  });

  it("a standing claim counts the same as one read this run", () => {
    const claims = (seenInCurrentRun: boolean) => [
      claim({ origin: "retailerA", heldDays: 7, date: exact("2026-07-01T00:00:00.000Z") }),
      claim({ origin: "communityA", date: exact("2026-07-01T00:00:00.000Z"), seenInCurrentRun, lastSeenAt: daysBefore(20) }),
    ];
    const [read, standing] = [gate(claims(true)), gate(claims(false))];
    expect(standing.rule).toBe("G2");
    expect({ ...standing, issues: [] }).toEqual({ ...read, issues: [] });
  });
});

// ---------------------------------------------------------------------------
// Confidence is computed but does not decide visibility.
// ---------------------------------------------------------------------------

describe("confidence is a display signal, never the visibility decision", () => {
  it("publishes an official claim whose confidence is very low", () => {
    const verdict = gate([claim({ origin: "official", confidenceWeight: 0.05 })]);
    expect(verdict.action).toBe("PUBLISH");
    expect(verdict.confidence).toBeLessThan(0.3);
  });

  it("holds a well-corroborated but non-independent claim set despite high confidence", () => {
    const verdict = gate([
      claim({ origin: "mirror", confidenceWeight: 1, date: exact("2026-07-01T00:00:00.000Z") }),
      claim({ origin: "deepMirror", confidenceWeight: 1, date: exact("2026-07-01T00:00:00.000Z") }),
      claim({ origin: "sibling", confidenceWeight: 1, date: exact("2026-07-01T00:00:00.000Z") }),
    ]);
    expect(verdict.confidence).toBeGreaterThan(0.6);
    expect(verdict.action).toBe("HOLD");
    expect(verdict.date).toBeNull();
  });

  it("still reports a confidence while a big move waits", () => {
    const verdict = gate(
      [
        claim({ origin: "official", date: exact("2026-08-01T00:00:00.000Z") }),
        claim({ origin: "retailerA", date: exact("2026-07-01T00:00:00.000Z") }),
      ],
      publishedAt("2026-07-01T00:00:00.000Z"),
    );
    expect(verdict.action).toBe("FLAG");
    expect(verdict.confidence).toBeGreaterThan(0);
    expect(verdict.confidence).toBeLessThanOrEqual(1);
  });

  it("bounds confidence to [0, 1] with a large agreeing claim set", () => {
    const claims = Array.from({ length: 8 }, (_, i) =>
      claim({ origin: i % 2 === 0 ? "retailerA" : "communityA", confidenceWeight: 1 }),
    );
    const verdict = gate(claims);
    expect(verdict.confidence).toBeGreaterThanOrEqual(0);
    expect(verdict.confidence).toBeLessThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// Determinism -- the property replay depends on.
// ---------------------------------------------------------------------------

describe("determinism", () => {
  it("returns an identical verdict for the same inputs in a different order", () => {
    const claims = [
      claim({ origin: "retailerA", date: exact("2026-07-01T00:00:00.000Z"), heldDays: 3 }),
      claim({ origin: "communityA", date: exact("2026-07-02T00:00:00.000Z"), heldDays: 5 }),
      claim({ origin: "communityB", date: exact("2026-07-01T00:00:00.000Z"), heldDays: 2 }),
    ];
    const a = gate(claims, publishedAt("2026-07-01T00:00:00.000Z"));
    const b = gate([...claims].reverse(), publishedAt("2026-07-01T00:00:00.000Z"));
    expect(b.action).toBe(a.action);
    expect(b.rule).toBe(a.rule);
    expect(b.date).toEqual(a.date);
    expect(b.confidence).toBeCloseTo(a.confidence, 10);
  });

  it("does not read the system clock -- moving `now` alone changes a released event's outcome", () => {
    const live = [claim({ origin: "official", tier: "OFFICIAL", date: exact("2026-12-01T00:00:00.000Z") })];
    const published = publishedAt("2026-12-01T00:00:00.000Z", "RELEASED");
    expect(gate(live, published, new Date("2026-11-01T00:00:00.000Z")).status).toBe("CONFIRMED");
    expect(gate(live, published, new Date("2027-01-01T00:00:00.000Z")).status).toBe("RELEASED");
  });
});

// ---------------------------------------------------------------------------
// G8 -- schedule corroboration.
//
// The rule exists for exactly one shape of problem: a prerelease date that only
// one COMMUNITY source states, which every other rule correctly declines to
// publish and which therefore sat at a null date forever. These tests pin both
// halves of that -- that the schedule lets such a claim through, and that it is
// a real check rather than a rubber stamp.
// ---------------------------------------------------------------------------

describe("G8 -- a lone claim matching the game's own schedule", () => {
  const SHELF_FRIDAY = "2026-07-24T00:00:00.000Z";
  const PRERELEASE_FRIDAY = "2026-07-17T00:00:00.000Z";

  it("publishes a lone community claim that lands on the expected date", () => {
    const verdict = gateWithSchedule([claim({ origin: "communityA", date: exact(PRERELEASE_FRIDAY) })], [
      exact(PRERELEASE_FRIDAY),
    ]);
    expect(verdict.action).toBe("PUBLISH");
    expect(verdict.rule).toBe("G8");
    expect(verdict.reason).toBe("SCHEDULE_CORROBORATED");
    expect(verdict.date).toEqual(exact(PRERELEASE_FRIDAY));
  });

  it("is exactly the case that holds today without a schedule", () => {
    const claims = [claim({ origin: "communityA", date: exact(PRERELEASE_FRIDAY) })];
    const held = gate(claims);
    expect(held.action).toBe("HOLD");
    expect(held.reason).toBe("AWAITING_CORROBORATION");
    expect(held.date).toBeNull();
  });

  it("holds a claim that misses the expected date, so the check is a real one", () => {
    const verdict = gateWithSchedule([claim({ origin: "communityA", date: exact("2026-07-04T00:00:00.000Z") })], [
      exact(PRERELEASE_FRIDAY),
    ]);
    expect(verdict.action).toBe("HOLD");
    expect(verdict.rule).toBe("NONE");
    expect(verdict.date).toBeNull();
  });

  it("uses the same agreement window as every other rule -- 3 days in, 4 days out", () => {
    const inside = gateWithSchedule([claim({ origin: "communityA", date: exact("2026-07-20T00:00:00.000Z") })], [
      exact(PRERELEASE_FRIDAY),
    ]);
    expect(inside.rule).toBe("G8");

    const outside = gateWithSchedule([claim({ origin: "communityA", date: exact("2026-07-21T00:00:00.000Z") })], [
      exact(PRERELEASE_FRIDAY),
    ]);
    expect(outside.action).toBe("HOLD");
  });

  it("matches any slot when a game predicts several (Pokemon's two prerelease Fridays)", () => {
    const firstWeekend = exact("2026-07-10T00:00:00.000Z");
    const secondWeekend = exact(PRERELEASE_FRIDAY);
    const verdict = gateWithSchedule([claim({ origin: "communityA", date: firstWeekend })], [
      secondWeekend,
      firstWeekend,
    ]);
    expect(verdict.rule).toBe("G8");
    expect(verdict.date).toEqual(firstWeekend);
  });

  it("declines a claim another origin contradicts, the same way G3 does", () => {
    const verdict = gateWithSchedule(
      [
        claim({ origin: "communityA", date: exact(PRERELEASE_FRIDAY) }),
        claim({ origin: "retailerA", date: exact("2026-06-20T00:00:00.000Z") }),
      ],
      [exact(PRERELEASE_FRIDAY)],
    );
    expect(verdict.action).toBe("HOLD");
    expect(verdict.reason).toBe("CONTRADICTED");
  });

  it("never overrides G4 -- a speculative claim on the expected date still publishes nothing", () => {
    const verdict = gateWithSchedule([claim({ origin: "rumor", date: exact(PRERELEASE_FRIDAY) })], [
      exact(PRERELEASE_FRIDAY),
    ]);
    expect(verdict.action).toBe("HOLD");
    expect(verdict.rule).toBe("G4");
    expect(verdict.reason).toBe("SPECULATIVE_ONLY");
  });

  it("yields to G1 and G2 when they also fire, so the recorded rule names the stronger evidence", () => {
    const viaOfficial = gateWithSchedule([claim({ origin: "official", date: exact(PRERELEASE_FRIDAY) })], [
      exact(PRERELEASE_FRIDAY),
    ]);
    expect(viaOfficial.rule).toBe("G1");

    const viaAgreement = gateWithSchedule(
      [
        claim({ origin: "communityA", date: exact(PRERELEASE_FRIDAY) }),
        claim({ origin: "communityB", date: exact(PRERELEASE_FRIDAY) }),
      ],
      [exact(PRERELEASE_FRIDAY)],
    );
    expect(viaAgreement.rule).toBe("G2");
  });

  it("still defers to G6 -- a schedule match is not a licence to move a date two weeks", () => {
    const verdict = gateWithSchedule(
      [claim({ origin: "communityA", date: exact(PRERELEASE_FRIDAY) })],
      [exact(PRERELEASE_FRIDAY)],
      publishedAt("2026-06-01T00:00:00.000Z"),
    );
    expect(verdict.action).toBe("FLAG");
    expect(verdict.rule).toBe("G6");
    expect(verdict.date).toEqual(exact("2026-06-01T00:00:00.000Z"));
  });

  it("is inert when no schedule is supplied, which is every non-prerelease event", () => {
    const withEmpty = gateWithSchedule([claim({ origin: "communityA", date: exact(SHELF_FRIDAY) })], []);
    expect(withEmpty.action).toBe("HOLD");
    expect(withEmpty.rule).toBe("NONE");
  });
});

// ---------------------------------------------------------------------------
// RELEASED: the gate must not undo the release lifecycle
// ---------------------------------------------------------------------------

describe("a released event keeps its status while its sources restate the same past date", () => {
  const RELEASE_DAY = "2026-05-15T00:00:00.000Z"; // well before NOW (2026-06-01)

  const twoAgreeing = () => [
    claim({ origin: "official", date: exact(RELEASE_DAY) }),
    claim({ origin: "retailerA", date: exact(RELEASE_DAY) }),
  ];

  it("stays RELEASED when a fresh PUBLISH would otherwise score it CONFIRMED", () => {
    const verdict = gate(twoAgreeing(), publishedAt(RELEASE_DAY, "RELEASED"));
    expect(verdict.action).toBe("PUBLISH");
    expect(verdict.status).toBe("RELEASED");
  });

  it("is a no-op for an event that was not released: the score still decides", () => {
    const verdict = gate(twoAgreeing(), publishedAt(RELEASE_DAY, "CONFIRMED"));
    expect(verdict.action).toBe("PUBLISH");
    expect(verdict.status).toBe("CONFIRMED");
  });

  it("stops being RELEASED when the date moves to the future -- a real slip", () => {
    const justReleased = "2026-05-30T00:00:00.000Z";
    const slipped = "2026-06-10T00:00:00.000Z"; // after NOW, and 11 days on: inside the 14-day shift bound
    const verdict = gate(
      [claim({ origin: "official", date: exact(slipped) }), claim({ origin: "retailerA", date: exact(slipped) })],
      publishedAt(justReleased, "RELEASED"),
    );
    expect(verdict.action).toBe("PUBLISH");
    expect(verdict.status).toBe("CONFIRMED");
  });

  it("does not release an event whose date is today: the day is not over", () => {
    // The gate only *preserves* RELEASED; it never grants it. A published CONFIRMED
    // event dated today therefore stays CONFIRMED however it is restated.
    const today = "2026-06-01T00:00:00.000Z";
    const verdict = gate(
      [claim({ origin: "official", date: exact(today) }), claim({ origin: "retailerA", date: exact(today) })],
      publishedAt(today, "CONFIRMED"),
    );
    expect(verdict.status).toBe("CONFIRMED");
  });

  it("holds RELEASED through an absence, as it holds any status", () => {
    const verdict = gate([], publishedAt(RELEASE_DAY, "RELEASED"));
    expect(verdict.action).toBe("STALE");
    expect(verdict.status).toBe("RELEASED");
  });
});

// ---------------------------------------------------------------------------
// Lorcana: a numbered set's TCGplayer date is the local-store date
// ---------------------------------------------------------------------------

describe("Lorcana's split shelf and local-store dates, as tcgcsv.ts now emits them", () => {
  // Hyperia City: TCGplayer 2026-10-16 (local stores), Ravensburger wide release
  // 2026-10-23, Wikipedia states both. tcgcsv emits the shelf claim at +7 days.
  const WIDE = "2026-10-23T00:00:00.000Z";
  const LOCAL = "2026-10-16T00:00:00.000Z";

  it("publishes the wide date for the shelf event, where the raw TCGplayer date used to be published", () => {
    const verdict = gate([
      claim({ origin: "retailerA", date: exact(WIDE) }), // tcgplayer, +7 days
      claim({ origin: "communityA", date: exact(WIDE) }), // wikipedia shelf column
    ]);
    expect(verdict).toMatchObject({ action: "PUBLISH", rule: "G2" });
    expect(verdict.date).toEqual(exact(WIDE));
  });

  it("publishes the local-store date for the prerelease event under G2", () => {
    const verdict = gate([
      claim({ origin: "retailerA", date: exact(LOCAL) }), // tcgplayer as-is, now a PRERELEASE claim
      claim({ origin: "communityA", date: exact(LOCAL) }), // wikipedia's local-store column
    ]);
    expect(verdict).toMatchObject({ action: "PUBLISH", rule: "G2" });
    expect(verdict.date).toEqual(exact(LOCAL));
  });

  it("corrects an already-published early date by the one-week gap, without tripping the big-move wait", () => {
    // Set 13 was published at the local-store date. The corrected claim is 7 days
    // later, inside GATE_THRESHOLDS.largeShiftDays.
    const verdict = gate(
      [claim({ origin: "retailerA", date: exact(WIDE) }), claim({ origin: "communityA", date: exact(WIDE) })],
      publishedAt(LOCAL, "RUMORED"),
    );
    expect(verdict.action).toBe("PUBLISH");
    expect(verdict.date).toEqual(exact(WIDE));
    expect(GATE_THRESHOLDS.largeShiftDays).toBeGreaterThan(7);
  });

  it("keeps the showing date if TCGplayer ever lists the set at its wide date", () => {
    // +7 days on a date that was already the wide one lands a week after
    // Wikipedia's, so the two disagree and the gate holds -- the safety net the
    // shelf-claim offset relies on.
    const verdict = gate(
      [
        claim({ origin: "retailerA", date: exact("2026-10-30T00:00:00.000Z"), heldDays: 1 }),
        claim({ origin: "communityA", date: exact(WIDE) }),
      ],
      publishedAt(WIDE, "CONFIRMED"),
    );
    expect(verdict.action).not.toBe("PUBLISH");
    expect(verdict.date).toEqual(exact(WIDE));
  });
});

// ---------------------------------------------------------------------------
// G6 does not fire when an exact date narrows a published window
// ---------------------------------------------------------------------------

describe("an exact date inside a published window is a refinement, not a large shift", () => {
  const QUARTER: CandidateDate = {
    kind: "WINDOW",
    granularity: "QUARTER",
    start: new Date("2026-10-01T00:00:00.000Z"),
    end: new Date("2026-12-31T00:00:00.000Z"),
  };
  const twoAgreeing = (iso: string) => [
    claim({ origin: "retailerA", date: exact(iso) }),
    claim({ origin: "communityA", date: exact(iso) }),
  ];

  it("publishes 2026-10-16 over 'Q4 2026' even though it is 15 days from the window's first day", () => {
    // Lorcana's Hyperia City prerelease: held at "Q4" behind a LARGE_SHIFT review
    // item while the real date sat unpublished.
    const verdict = gate(twoAgreeing("2026-10-16T00:00:00.000Z"), { date: QUARTER, status: "RUMORED" });
    expect(verdict.action).toBe("PUBLISH");
    expect(verdict.date).toEqual(exact("2026-10-16T00:00:00.000Z"));
  });

  it("accepts the window's own first and last days", () => {
    for (const iso of ["2026-10-01T00:00:00.000Z", "2026-12-31T00:00:00.000Z"]) {
      expect(gate(twoAgreeing(iso), { date: QUARTER, status: "RUMORED" }).action, iso).toBe("PUBLISH");
    }
  });

  it("holds back a date well outside the window, which is a genuine move", () => {
    const verdict = gate(twoAgreeing("2027-02-05T00:00:00.000Z"), { date: QUARTER, status: "RUMORED" });
    expect(verdict.action).toBe("FLAG");
    expect(verdict.reason).toBe("LARGE_SHIFT");
  });

  it("holds back a date one day past the window's end", () => {
    const verdict = gate(twoAgreeing("2027-01-20T00:00:00.000Z"), { date: QUARTER, status: "RUMORED" });
    expect(verdict.action).toBe("FLAG");
  });

  it("does not extend to a published EXACT date, which has no window to narrow", () => {
    const verdict = gate(twoAgreeing("2026-10-23T00:00:00.000Z"), publishedAt("2026-09-20T00:00:00.000Z"));
    expect(verdict.action).toBe("FLAG");
  });

  it("applies to a published RANGE as well", () => {
    const range: CandidateDate = {
      kind: "RANGE",
      start: new Date("2026-10-01T00:00:00.000Z"),
      end: new Date("2026-11-30T00:00:00.000Z"),
    };
    expect(gate(twoAgreeing("2026-11-25T00:00:00.000Z"), { date: range, status: "ANNOUNCED" }).action).toBe("PUBLISH");
  });
});
