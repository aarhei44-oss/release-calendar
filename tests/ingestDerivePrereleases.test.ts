import { describe, expect, it } from "vitest";
import { derivePrereleaseEvents, replaceHiddenPrereleases, type DerivePrereleaseDeps } from "@/lib/ingest/derivePrereleases";
import type { CandidateDate } from "@/lib/ingest/types";

/**
 * The derivation pass reconciles derived prerelease rows against the shelf
 * dates that imply them, so what matters is not any single write but the
 * *convergence*: for a given set of anchors the pass must always leave the same
 * rows in place, whatever it did last run.
 *
 * Tested against a hand-written fake of the seven repo functions it uses (the
 * same seam apply.ts uses), so every case here is a pure statement about the
 * reconciliation rather than about Prisma.
 */

const NOW = new Date("2026-06-01T00:00:00.000Z");
const INSTALLS = ["install-1"];

// 2026-07-24 is a Friday.
const SHELF_FRIDAY = new Date("2026-07-24T00:00:00.000Z");

function exact(date: Date | string): CandidateDate {
  return { kind: "EXACT", date: typeof date === "string" ? new Date(date) : date };
}

type Anchor = Awaited<ReturnType<DerivePrereleaseDeps["getShelfAnchors"]>>[number];
type Sourced = Awaited<ReturnType<DerivePrereleaseDeps["getSourcedPrereleaseDates"]>>[number];
type Derived = Awaited<ReturnType<DerivePrereleaseDeps["getDerivedPrereleaseEvents"]>>[number];
type Upsert = Parameters<DerivePrereleaseDeps["upsertDerivedPrereleaseEvent"]>[0];

// A main, prerelease-bearing product per scheduled game, so a test that changes
// `game` still gets an anchor its schedule applies to. Eligibility itself is
// covered in ingestPrerelease.test.ts and by the "does not apply" cases below.
const MAIN_PRODUCTS: Record<string, Anchor["product"]> = {
  "magic-the-gathering": { code: "FRA", name: "Reality Fracture", kind: "expansion" },
  "pokemon-tcg": { code: "DLR", name: "Mega Evolution—Delta Reign", kind: null },
  "yugioh-tcg": { code: "BETB", name: "Beyond the Brave", kind: null },
  "one-piece-tcg": { code: "OP-17", name: "BOOSTER PACK", kind: null },
  "disney-lorcana": { code: "14", name: "Hyperia City", kind: null },
};

function anchor(overrides: Partial<Anchor> = {}): Anchor {
  const game = overrides.game ?? "magic-the-gathering";
  return {
    id: "shelf-1",
    productSetId: "set-1",
    region: "GLOBAL",
    status: "CONFIRMED",
    confidence: 0.82,
    game,
    product: MAIN_PRODUCTS[game] ?? { code: null, name: null, kind: null },
    date: exact(SHELF_FRIDAY),
    ...overrides,
  };
}

function derivedRow(overrides: Partial<Derived> = {}): Derived {
  return {
    id: "derived-1",
    productSetId: "set-1",
    game: "magic-the-gathering",
    region: "GLOBAL",
    status: "CONFIRMED",
    archivedAt: null,
    derivedFromEventId: "shelf-1",
    derivedSlot: "friday-1",
    date: exact("2026-07-17T00:00:00.000Z"),
    ...overrides,
  };
}

type Recorded = { upserts: Upsert[]; archived: Array<{ id: string; now: Date }>; replaced: [computed: string, stated: string][]; moved: [undated: string, computed: string][] };

function fakeDeps(state: { anchors?: Anchor[]; sourced?: Sourced[]; derived?: Derived[]; failUpsert?: boolean }): {
  deps: DerivePrereleaseDeps;
  recorded: Recorded;
} {
  const recorded: Recorded = { upserts: [], archived: [], replaced: [], moved: [] };
  const deps = {
    getShelfAnchors: async () => state.anchors ?? [],
    getSourcedPrereleaseDates: async () => state.sourced ?? [],
    getDerivedPrereleaseEvents: async () => state.derived ?? [],
    upsertDerivedPrereleaseEvent: async (params: Upsert) => {
      if (state.failUpsert) throw new Error("write failed");
      recorded.upserts.push(params);
      return {} as never;
    },
    archiveDerivedPrereleaseEvent: async (id: string, now: Date) => {
      recorded.archived.push({ id, now });
      return {} as never;
    },
    replaceComputedPrerelease: async (computedId: string, statedId: string) => {
      recorded.replaced.push([computedId, statedId]);
    },
    moveUndatedPrerelease: async (undatedId: string, computedId: string) => {
      recorded.moved.push([undatedId, computedId]);
    },
  } as unknown as DerivePrereleaseDeps;
  return { deps, recorded };
}

function isoOf(date: CandidateDate): string {
  if (date.kind !== "EXACT") throw new Error(`expected EXACT, got ${date.kind}`);
  return date.date.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------

describe("deriving from a confirmed shelf date", () => {
  it("writes one row per schedule slot", () => {
    return (async () => {
      const { deps, recorded } = fakeDeps({ anchors: [anchor({ game: "pokemon-tcg" })] });
      const result = await derivePrereleaseEvents({ installIds: INSTALLS, now: NOW }, deps);

      expect(result.written).toBe(2);
      expect(recorded.upserts.map((u) => [u.derivedSlot, isoOf(u.date)])).toEqual([
        ["saturday-2", "2026-07-11"],
        ["saturday-1", "2026-07-18"],
      ]);
    })();
  });

  it("keys each row on its anchor event and slot, which is what stops slot two overwriting slot one", async () => {
    const { deps, recorded } = fakeDeps({ anchors: [anchor({ game: "pokemon-tcg" })] });
    await derivePrereleaseEvents({ installIds: INSTALLS, now: NOW }, deps);

    const keys = recorded.upserts.map((u) => `${u.derivedFromEventId}/${u.derivedSlot}`);
    expect(keys).toEqual(["shelf-1/saturday-2", "shelf-1/saturday-1"]);
    expect(new Set(keys).size).toBe(2);
  });

  it("inherits the anchor's region and confidence rather than inventing its own", async () => {
    const { deps, recorded } = fakeDeps({ anchors: [anchor({ region: "JP", confidence: 0.41 })] });
    await derivePrereleaseEvents({ installIds: INSTALLS, now: NOW }, deps);

    expect(recorded.upserts[0].region).toBe("JP");
    expect(recorded.upserts[0].confidence).toBe(0.41);
    expect(recorded.upserts[0].status).toBe("CONFIRMED");
  });

  it("records why the date exists, so a derived row is never mistaken for a sourced one", async () => {
    const { deps, recorded } = fakeDeps({ anchors: [anchor()] });
    await derivePrereleaseEvents({ installIds: INSTALLS, now: NOW }, deps);

    expect(recorded.upserts[0].sourceSummary).toContain("derived from the confirmed release date");
    expect(recorded.upserts[0].sourceSummary).toContain("Prerelease weekend");
  });
});

describe("the cutoff", () => {
  // Shipped on 3 July, so its Friday before is 26 June. In August the cutoff is 1 July.
  const shipped = anchor({ status: "RELEASED", date: exact("2026-07-03T00:00:00.000Z") });
  const now = new Date("2026-08-01T00:00:00.000Z");

  it("does not recreate a prerelease the monthly cleanup deleted while its release is kept", async () => {
    const { deps, recorded } = fakeDeps({ anchors: [shipped] });
    await derivePrereleaseEvents({ installIds: INSTALLS, now }, deps);
    expect(recorded.upserts).toEqual([]);

    // The night before, when the cutoff was still 1 June, it was wanted.
    await derivePrereleaseEvents({ installIds: INSTALLS, now: new Date("2026-07-31T00:00:00.000Z") }, deps);
    expect(recorded.upserts.map((row) => isoOf(row.date))).toEqual(["2026-06-26"]);
  });

  it("does not hide one that the cleanup hasn't deleted yet", async () => {
    const { deps, recorded } = fakeDeps({
      anchors: [shipped],
      derived: [derivedRow({ status: "RELEASED", date: exact("2026-06-26T00:00:00.000Z") })],
    });
    await derivePrereleaseEvents({ installIds: INSTALLS, now }, deps);
    expect(recorded.archived).toEqual([]);
  });
});

describe("what does not anchor a prerelease", () => {
  it("declines a shelf date that is not CONFIRMED", async () => {
    for (const status of ["RUMORED", "ANNOUNCED", "CANCELLED"] as const) {
      const { deps, recorded } = fakeDeps({ anchors: [anchor({ status })] });
      await derivePrereleaseEvents({ installIds: INSTALLS, now: NOW }, deps);
      expect(recorded.upserts, `status ${status}`).toEqual([]);
    }
  });

  it("declines a shelf date that is only a month window", async () => {
    const { deps, recorded } = fakeDeps({
      anchors: [
        anchor({
          date: {
            kind: "WINDOW",
            granularity: "MONTH",
            start: new Date("2026-07-01T00:00:00.000Z"),
            end: new Date("2026-07-31T00:00:00.000Z"),
          },
        }),
      ],
    });
    await derivePrereleaseEvents({ installIds: INSTALLS, now: NOW }, deps);
    expect(recorded.upserts).toEqual([]);
  });

  it("declines a game with no schedule, even with a perfectly confirmed date", async () => {
    const { deps, recorded } = fakeDeps({ anchors: [anchor({ game: "riftbound" })] });
    await derivePrereleaseEvents({ installIds: INSTALLS, now: NOW }, deps);
    expect(recorded.upserts).toEqual([]);
  });

  it("does nothing at all when no installs are in scope", async () => {
    const { deps, recorded } = fakeDeps({ anchors: [anchor()] });
    const result = await derivePrereleaseEvents({ installIds: [], now: NOW }, deps);
    expect(result).toEqual({ written: 0, retracted: 0, errors: 0 });
    expect(recorded.upserts).toEqual([]);
  });
});

describe("standing aside for a real source", () => {
  it("skips a slot a sourced prerelease already covers", async () => {
    const { deps, recorded } = fakeDeps({
      anchors: [anchor()],
      sourced: [{ id: "sourced-1", productSetId: "set-1", region: "GLOBAL", date: exact("2026-07-17T00:00:00.000Z") }],
    });
    await derivePrereleaseEvents({ installIds: INSTALLS, now: NOW }, deps);
    expect(recorded.upserts).toEqual([]);
  });

  it("uses the gate's agreement window to decide 'already covered'", async () => {
    // Two days out: same event, stated slightly differently. Stand aside.
    const near = fakeDeps({
      anchors: [anchor()],
      sourced: [{ id: "s", productSetId: "set-1", region: "GLOBAL", date: exact("2026-07-19T00:00:00.000Z") }],
    });
    await derivePrereleaseEvents({ installIds: INSTALLS, now: NOW }, near.deps);
    expect(near.recorded.upserts).toEqual([]);

    // Ten days out, in a game with two weekends: a different occasion, so both slots are still ours.
    const sourced: Sourced[] = [{ id: "s", productSetId: "set-1", region: "GLOBAL", date: exact("2026-07-01T00:00:00.000Z") }];
    const far = fakeDeps({ anchors: [anchor({ game: "pokemon-tcg" })], sourced });
    await derivePrereleaseEvents({ installIds: INSTALLS, now: NOW }, far.deps);
    expect(far.recorded.upserts).toHaveLength(2);

    // In a game with one prerelease per release there is no other occasion it could be.
    const single = fakeDeps({ anchors: [anchor()], sourced });
    await derivePrereleaseEvents({ installIds: INSTALLS, now: NOW }, single.deps);
    expect(single.recorded.upserts).toEqual([]);
  });

  it("does not let one region's sourced date suppress another region's slot", async () => {
    const { deps, recorded } = fakeDeps({
      anchors: [anchor({ region: "JP" })],
      sourced: [{ id: "s", productSetId: "set-1", region: "GLOBAL", date: exact("2026-07-17T00:00:00.000Z") }],
    });
    await derivePrereleaseEvents({ installIds: INSTALLS, now: NOW }, deps);
    expect(recorded.upserts).toHaveLength(1);
    expect(recorded.upserts[0].region).toBe("JP");
  });

  it("merges a derived row into the stated event once a source starts publishing that date", async () => {
    const { deps, recorded } = fakeDeps({
      anchors: [anchor()],
      sourced: [{ id: "s", productSetId: "set-1", region: "GLOBAL", date: exact("2026-07-17T00:00:00.000Z") }],
      derived: [derivedRow()],
    });
    const result = await derivePrereleaseEvents({ installIds: INSTALLS, now: NOW }, deps);
    expect(result.retracted).toBe(1);
    expect(recorded.replaced).toEqual([["derived-1", "s"]]);
    expect(recorded.archived).toEqual([]);
  });

  describe("which stated event takes an unwanted row's place", () => {
    const stated = (day: string, id = "s"): Sourced => ({ id, productSetId: "set-1", region: "GLOBAL", date: exact(`${day}T00:00:00.000Z`) });
    const replacedIn = async (state: Parameters<typeof fakeDeps>[0]) => {
      const { deps, recorded } = fakeDeps(state);
      await derivePrereleaseEvents({ installIds: INSTALLS, now: NOW }, deps);
      return recorded.replaced;
    };

    it("one near the row's own date, or any at all in a game with one prerelease per release", async () => {
      // The shelf date is gone, so no slot is there to compare with.
      expect(await replacedIn({ sourced: [stated("2026-07-19")], derived: [derivedRow()] })).toEqual([["derived-1", "s"]]);
      expect(await replacedIn({ sourced: [stated("2026-06-26")], derived: [derivedRow()] })).toEqual([["derived-1", "s"]]);
    });

    it("never the other weekend's in a game with two", async () => {
      const second = { game: "pokemon-tcg", derivedSlot: "saturday-2", date: exact("2026-07-11T00:00:00.000Z") };
      expect(await replacedIn({ sourced: [stated("2026-07-18")], derived: [derivedRow(second)] })).toEqual([]);
      expect(await replacedIn({ sourced: [stated("2026-07-11")], derived: [derivedRow(second)] })).toEqual([["derived-1", "s"]]);
    });

    it("never one of another region, nor an undated one while the schedule still wants a row", async () => {
      expect(await replacedIn({ sourced: [{ ...stated("2026-07-17"), region: "JP" }], derived: [derivedRow()] })).toEqual([]);
      const undated: Sourced = { ...stated("2026-07-17"), date: { kind: "TBD" } };
      const old = derivedRow({ id: "old", derivedSlot: "old" });
      expect(await replacedIn({ anchors: [anchor()], sourced: [undated], derived: [derivedRow(), old] })).toEqual([]);
      // Once it doesn't, the undated one is all the calendar has left.
      expect(await replacedIn({ sourced: [undated], derived: [derivedRow()] })).toEqual([["derived-1", "s"]]);
    });

    it("also for rows hidden long ago, which are the only ones replaceHiddenPrereleases touches", async () => {
      const hidden = derivedRow({ id: "hidden", archivedAt: new Date("2026-05-01T00:00:00.000Z") });
      const state = { anchors: [anchor()], sourced: [stated("2026-07-17")] };
      expect(await replacedIn({ ...state, derived: [hidden] })).toEqual([["hidden", "s"]]);

      const { deps, recorded } = fakeDeps({ ...state, derived: [derivedRow({ derivedSlot: "old" }), hidden] });
      expect(await replaceHiddenPrereleases({ installIds: INSTALLS, now: NOW }, deps)).toBe(0);
      expect(recorded).toEqual({ upserts: [], archived: [], replaced: [["hidden", "s"]], moved: [] });
    });

    it("for an undated one, the first weekend's of those already shown", async () => {
      const weekend = (id: string, day: string) => derivedRow({ id, game: "pokemon-tcg", derivedSlot: id, date: exact(`${day}T00:00:00.000Z`) });
      const { deps, recorded } = fakeDeps({
        sourced: [{ ...stated("2026-07-17"), date: { kind: "TBD" } }],
        derived: [weekend("second", "2026-07-18"), weekend("first", "2026-07-11")],
      });
      expect(await replaceHiddenPrereleases({ installIds: INSTALLS, now: NOW }, deps)).toBe(0);
      expect(recorded).toEqual({ upserts: [], archived: [], replaced: [], moved: [["s", "first"]] });
    });
  });
});

describe("retraction", () => {
  it("archives a derived row whose anchor stopped being confirmed", async () => {
    const { deps, recorded } = fakeDeps({
      anchors: [anchor({ status: "ANNOUNCED" })],
      derived: [derivedRow()],
    });
    const result = await derivePrereleaseEvents({ installIds: INSTALLS, now: NOW }, deps);
    expect(result).toMatchObject({ written: 0, retracted: 1 });
    expect(recorded.archived).toEqual([{ id: "derived-1", now: NOW }]);
  });

  it("archives a derived row whose anchor has gone entirely", async () => {
    const { deps, recorded } = fakeDeps({ anchors: [], derived: [derivedRow()] });
    await derivePrereleaseEvents({ installIds: INSTALLS, now: NOW }, deps);
    expect(recorded.archived.map((a) => a.id)).toEqual(["derived-1"]);
  });

  it("archives a slot the game's schedule no longer has", async () => {
    // Magic has one slot; a row from a two-slot era is no longer wanted.
    const { deps, recorded } = fakeDeps({
      anchors: [anchor()],
      derived: [derivedRow(), derivedRow({ id: "derived-2", derivedSlot: "friday-2" })],
    });
    await derivePrereleaseEvents({ installIds: INSTALLS, now: NOW }, deps);
    expect(recorded.upserts.map((u) => u.derivedSlot)).toEqual(["friday-1"]);
    expect(recorded.archived.map((a) => a.id)).toEqual(["derived-2"]);
  });

  it("leaves an already-archived row alone instead of re-archiving it every run", async () => {
    const { deps, recorded } = fakeDeps({
      anchors: [],
      derived: [derivedRow({ archivedAt: new Date("2026-05-01T00:00:00.000Z") })],
    });
    const result = await derivePrereleaseEvents({ installIds: INSTALLS, now: NOW }, deps);
    expect(result.retracted).toBe(0);
    expect(recorded.archived).toEqual([]);
  });

  it("brings an archived row back through the upsert when its anchor re-confirms", async () => {
    const { deps, recorded } = fakeDeps({
      anchors: [anchor()],
      derived: [derivedRow({ archivedAt: new Date("2026-05-01T00:00:00.000Z") })],
    });
    await derivePrereleaseEvents({ installIds: INSTALLS, now: NOW }, deps);
    // The same (anchor, slot) key, so the repo's upsert lands on the existing
    // row and clears its archivedAt -- follows and notes stay attached.
    expect(recorded.upserts).toHaveLength(1);
    expect(recorded.upserts[0].derivedFromEventId).toBe("shelf-1");
    expect(recorded.upserts[0].derivedSlot).toBe("friday-1");
    expect(recorded.archived).toEqual([]);
  });
});

describe("convergence and isolation", () => {
  it("moves an existing row with its anchor rather than adding a second one", async () => {
    const { deps, recorded } = fakeDeps({
      anchors: [anchor({ date: exact("2026-07-31T00:00:00.000Z") })],
      derived: [derivedRow()],
    });
    const result = await derivePrereleaseEvents({ installIds: INSTALLS, now: NOW }, deps);

    expect(result).toMatchObject({ written: 1, retracted: 0 });
    expect(isoOf(recorded.upserts[0].date)).toBe("2026-07-24");
    expect(recorded.archived).toEqual([]);
  });

  it("is idempotent: the same anchors produce the same rows however often it runs", async () => {
    const state = { anchors: [anchor({ game: "pokemon-tcg" })], derived: [] as Derived[] };
    const first = fakeDeps(state);
    await derivePrereleaseEvents({ installIds: INSTALLS, now: NOW }, first.deps);

    // Feed the first run's writes back in as existing rows and run again.
    const second = fakeDeps({
      anchors: state.anchors,
      derived: first.recorded.upserts.map((u, index) =>
        derivedRow({
          id: `derived-${index}`,
          derivedFromEventId: u.derivedFromEventId,
          derivedSlot: u.derivedSlot,
          date: u.date,
        }),
      ),
    });
    await derivePrereleaseEvents({ installIds: INSTALLS, now: NOW }, second.deps);

    expect(second.recorded.upserts.map((u) => [u.derivedSlot, isoOf(u.date)])).toEqual(
      first.recorded.upserts.map((u) => [u.derivedSlot, isoOf(u.date)]),
    );
    expect(second.recorded.archived).toEqual([]);
  });

  it("counts a failed write as an error and keeps going rather than aborting the run", async () => {
    const { deps } = fakeDeps({ anchors: [anchor({ game: "pokemon-tcg" })], failUpsert: true });
    const result = await derivePrereleaseEvents({ installIds: INSTALLS, now: NOW }, deps);
    expect(result).toMatchObject({ written: 0, errors: 2 });
  });
});

describe("which shelf events get a derived prerelease at all", () => {
  it("writes nothing for a Commander deck, and retracts the row an earlier version wrote for it", async () => {
    // Production carried derived rows for Marvel/Hobbit/Reality Fracture/Star Trek
    // Commander decks until 2026-09-20; Wizards runs one prerelease per set.
    const commander = anchor({
      id: "shelf-commander",
      product: { code: "TRC", name: "Star Trek Commander", kind: "commander" },
    });
    const { deps, recorded } = fakeDeps({
      anchors: [commander],
      derived: [derivedRow({ id: "derived-old", derivedFromEventId: "shelf-commander" })],
    });
    const result = await derivePrereleaseEvents({ installIds: INSTALLS, now: NOW }, deps);

    expect(recorded.upserts).toEqual([]);
    expect(recorded.archived.map((entry) => entry.id)).toEqual(["derived-old"]);
    expect(result.retracted).toBe(1);
  });

  it("writes nothing for a One Piece starter deck", async () => {
    const { deps, recorded } = fakeDeps({
      anchors: [anchor({ game: "one-piece-tcg", product: { code: "ST-31", name: "STARTER DECK -RED Monkey.D.Luffy-", kind: null } })],
    });
    await derivePrereleaseEvents({ installIds: INSTALLS, now: NOW }, deps);
    expect(recorded.upserts).toEqual([]);
  });

  it("writes nothing for the Pokemon 30th Celebration, and moves an old Friday row to Saturday by retracting it", async () => {
    const { deps, recorded } = fakeDeps({
      anchors: [
        anchor({ id: "shelf-30c", game: "pokemon-tcg", product: { code: "30C", name: "30th Celebration", kind: null } }),
        anchor({ id: "shelf-dlr", game: "pokemon-tcg" }),
      ],
      derived: [
        derivedRow({ id: "old-30c", derivedFromEventId: "shelf-30c", derivedSlot: "friday-1" }),
        derivedRow({ id: "old-dlr-1", derivedFromEventId: "shelf-dlr", derivedSlot: "friday-1" }),
        derivedRow({ id: "old-dlr-2", derivedFromEventId: "shelf-dlr", derivedSlot: "friday-2" }),
      ],
    });
    await derivePrereleaseEvents({ installIds: INSTALLS, now: NOW }, deps);

    expect(recorded.upserts.map((u) => `${u.derivedFromEventId}/${u.derivedSlot}`)).toEqual([
      "shelf-dlr/saturday-2",
      "shelf-dlr/saturday-1",
    ]);
    expect(recorded.archived.map((entry) => entry.id).sort()).toEqual(["old-30c", "old-dlr-1", "old-dlr-2"]);
  });

  it("drops the unconfirmed Yu-Gi-Oh! Saturday slot", async () => {
    const { deps, recorded } = fakeDeps({
      anchors: [anchor({ game: "yugioh-tcg" })],
      derived: [derivedRow({ id: "old-sat", derivedSlot: "saturday-1", date: exact("2026-07-18T00:00:00.000Z") })],
    });
    await derivePrereleaseEvents({ installIds: INSTALLS, now: NOW }, deps);

    expect(recorded.upserts.map((u) => [u.derivedSlot, isoOf(u.date)])).toEqual([["sunday-1", "2026-07-19"]]);
    expect(recorded.archived.map((entry) => entry.id)).toEqual(["old-sat"]);
  });
});

describe("a shelf event that has already been released", () => {
  it("still anchors its prerelease, so the lifecycle pass does not erase past prereleases", async () => {
    const { deps, recorded } = fakeDeps({ anchors: [anchor({ status: "RELEASED" })] });
    const result = await derivePrereleaseEvents({ installIds: INSTALLS, now: new Date("2026-08-01T00:00:00.000Z") }, deps);

    expect(result.written).toBe(1);
    expect(result.retracted).toBe(0);
    expect(recorded.upserts).toHaveLength(1);
  });

  it("writes a derived row whose own date is over as RELEASED, and an upcoming one as CONFIRMED", async () => {
    // Prerelease 2026-07-17. Before it: confirmed; the day after: released.
    const before = fakeDeps({ anchors: [anchor()] });
    await derivePrereleaseEvents({ installIds: INSTALLS, now: new Date("2026-07-10T00:00:00.000Z") }, before.deps);
    expect(before.recorded.upserts[0].status).toBe("CONFIRMED");

    const after = fakeDeps({ anchors: [anchor({ status: "RELEASED" })] });
    await derivePrereleaseEvents({ installIds: INSTALLS, now: new Date("2026-07-18T00:00:00.000Z") }, after.deps);
    expect(after.recorded.upserts[0].status).toBe("RELEASED");
  });
});
