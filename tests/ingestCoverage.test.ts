import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { countProducts, isSuddenDrop, totalSince, usualCount } from "@/lib/ingest/coverage";
import { decodePayloadBody } from "@/lib/ingest/normalize";
import { packPayloadBody, runStagesFromPayloads } from "@/lib/ingest/orchestrate";
import { registerProvider, unregisterProvider } from "@/lib/ingest/providers/registry";
import type { Provider } from "@/lib/ingest/providers/types";
import type { Candidate, PartProblem } from "@/lib/ingest/types";
import { prisma } from "@/lib/prisma";

vi.mock("@/lib/notifications/dispatch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/notifications/dispatch")>()),
  dispatchAdminAlarm: vi.fn().mockResolvedValue(undefined),
}));

/**
 * The checks for what the calendar may be missing, over whole nightly runs
 * against a real database: when each gap opens, what leaves it alone, and when
 * it closes. That admins hear of each once is tested in ingestAlerts.test.ts.
 */

const SUFFIX = crypto.randomUUID().slice(0, 8);
const GAME = `coverage-test-${SUFFIX}`;
const OTHER_GAME = `coverage-test-other-${SUFFIX}`;
const START = Date.parse("2026-06-01T00:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const DATE = "2026-11-06";

type Row = { id: string; date: string; game: string };
/** What a provider's page looks like on one night. `lost` is what its parser reports it couldn't read. */
type Page = { rows: Row[]; lost?: PartProblem[] } | "UNCHANGED" | "BROKEN";

function makeProvider(name: string, origin: string, tier: Provider["tier"], listsFullRange: boolean): Provider {
  return {
    key: `coverage-${name}-${SUFFIX}`,
    origin,
    tier,
    games: [GAME, OTHER_GAME],
    parserVersion: 1,
    listsFullRange,
    async fetch(): Promise<never> {
      throw new Error("not used");
    },
    parse(payload, report) {
      const page = decodePayloadBody(payload) as Exclude<Page, "UNCHANGED">;
      if (page === "BROKEN") throw new Error("page changed shape");
      page.lost?.forEach((problem) => report?.(problem));
      return page.rows.map(
        (row): Candidate => ({
          origin,
          game: row.game,
          externalIds: { [origin]: row.id },
          name: row.id,
          code: null,
          date: { kind: "EXACT", date: new Date(row.date) },
          region: "GLOBAL",
          type: "SHELF",
          url: `https://${name}.example/${row.id}`,
        }),
      );
    },
  };
}

const official = makeProvider("official", "bandai-official", "OFFICIAL", true);
const retailer = makeProvider("retailer", "tcgplayer", "RETAILER", false);
const providers = { official, retailer };

let installs: { id: string; package: { slug: string } }[];
let night = 0;

async function runNight(pages: Partial<Record<keyof typeof providers, Page>> = {}, days = 1) {
  night += days;
  const now = new Date(START + night * DAY);
  const run = await prisma.scanRun.create({ data: { scopeType: "ALL", trigger: "SCHEDULED", status: "SUCCEEDED", startedAt: now } });
  for (const [name, provider] of Object.entries(providers)) {
    const page = pages[name as keyof typeof providers] ?? "UNCHANGED";
    const unchanged = page === "UNCHANGED";
    const packed = unchanged ? { body: new Uint8Array(), contentHash: "same" } : packPayloadBody(page);
    await prisma.providerRun.create({
      data: { scanRunId: run.id, providerKey: provider.key, status: unchanged ? "NOT_MODIFIED" : "OK", startedAt: now },
    });
    await prisma.rawPayload.create({ data: { scanRunId: run.id, providerKey: provider.key, fetchedAt: now, ...packed } });
  }
  return runStagesFromPayloads({ scanRunId: run.id, now, installs });
}

/** "open" or its closing note, for every gap of a check, by the order they opened. */
async function gapsOf(check: "SUDDEN_DROP" | "MISSING_FROM_OFFICIAL" | "EMPTY_GAME" | "PARTIAL_FAILURE") {
  const gaps = await prisma.coverageGap.findMany({ where: { check }, orderBy: { openedAt: "asc" } });
  return gaps.map((gap) => ({ summary: gap.summary, state: gap.closedAt ? gap.closedNote : "open" }));
}

const product = (label: string) => `${label} ${crypto.randomUUID().slice(0, 8)}`;
const row = (id: string, date = DATE, game = GAME): Row => ({ id, date, game });
const listOf = (count: number): Row[] => Array.from({ length: count }, (_, index) => row(`Listed ${index} ${SUFFIX}`));

beforeAll(async () => {
  installs = [];
  for (const [slug, name] of [
    [GAME, "First Game"],
    [OTHER_GAME, "Second Game"],
  ]) {
    const pkg = await prisma.tcgProfilePackage.create({ data: { slug, name, version: "1.0.0", discoveryConfig: {}, sourceConfigs: {} } });
    const { id } = await prisma.tcgProfileInstall.create({ data: { packageId: pkg.id, installedVersion: "1.0.0", enabled: true } });
    installs.push({ id, package: { slug } });
  }
  registerProvider(official);
  registerProvider(retailer);
});

beforeEach(async () => {
  const keys = [official.key, retailer.key];
  await prisma.productSet.deleteMany({ where: { tcgProfileInstallId: { in: installs.map(({ id }) => id) } } });
  await prisma.providerRead.deleteMany({ where: { providerKey: { in: keys } } });
  await prisma.rawPayload.deleteMany({ where: { providerKey: { in: keys } } });
  await prisma.providerRun.deleteMany({ where: { providerKey: { in: keys } } });
  await prisma.coverageGap.deleteMany();
});

afterAll(async () => {
  for (const provider of [official, retailer]) unregisterProvider(provider.key);
  await prisma.tcgProfileInstall.updateMany({ where: { id: { in: installs.map(({ id }) => id) } }, data: { enabled: false } });
  await prisma.$disconnect();
});

describe("what a drop is measured against", () => {
  it("is the median of the earlier readings, so one odd night doesn't move it", () => {
    expect(usualCount([20, 21, 2, 20])).toBe(20);
    expect(usualCount([30, 10, 20])).toBe(20);
    // The lower of the middle two, so "usually" is a number it really had.
    expect(usualCount([0, 0, 1, 1])).toBe(0);
  });

  it("is unknown with fewer than three readings, and then nothing counts as a drop", () => {
    expect(usualCount([20, 20])).toBeNull();
    expect(isSuddenDrop(0, null)).toBe(false);
  });

  it("is a drop under half, not at half", () => {
    expect(isSuddenDrop(10, 20)).toBe(false);
    expect(isSuddenDrop(9, 20)).toBe(true);
  });

  it("compares only the months still read today, so the cutoff moving on the 1st is no drop", () => {
    const byMonth = { "2026-09": 8, "2026-10": 2, "2027-01": 1, undated: 1 };
    expect(totalSince(byMonth, new Date("2026-10-31T20:30:00Z"))).toBe(12);
    expect(totalSince(byMonth, new Date("2026-11-01T20:30:00Z"))).toBe(4);
  });

  it("counts products once each, and leaves out a game that part of the provider was lost for", () => {
    const candidate = (id: string, date: Candidate["date"]) =>
      ({ origin: "tcgplayer", game: GAME, externalIds: { tcgplayer: id }, date }) as unknown as Candidate;
    const on = (day: string): Candidate["date"] => ({ kind: "EXACT", date: new Date(day) });
    const candidates = [candidate("1", on("2026-11-06")), candidate("1", on("2026-10-30")), candidate("2", { kind: "TBD" })];
    const counts = (problems: PartProblem[]) =>
      countProducts({
        providerKeys: [retailer.key],
        candidates,
        problems: problems.map((problem) => ({ ...problem, providerKey: retailer.key })),
      }).get(retailer.key);
    expect(counts([])).toEqual({ [GAME]: { "2026-11": 1, undated: 1 }, [OTHER_GAME]: {} });
    expect(counts([{ part: "category 2", message: "HTTP 500" }])).toEqual({ [GAME]: { "2026-11": 1, undated: 1 } });
  });
});

describe("a sudden drop", () => {
  it("opens under half the usual number, is left alone by nights that read nothing, and closes when it recovers", async () => {
    for (let i = 0; i < 3; i++) await runNight({ official: { rows: listOf(5) } });
    expect(await gapsOf("SUDDEN_DROP")).toEqual([]);

    const summary = `${official.key}, First Game: 1 product, usually 5`;
    await runNight({ official: { rows: listOf(1) } });
    expect(await gapsOf("SUDDEN_DROP")).toEqual([{ summary, state: "open" }]);

    await runNight();
    await runNight({ official: "BROKEN" });
    expect(await gapsOf("SUDDEN_DROP")).toEqual([{ summary, state: "open" }]);

    await runNight({ official: { rows: listOf(3) } });
    expect(await gapsOf("SUDDEN_DROP")).toEqual([
      { summary, state: `${official.key}, First Game: 3 products, and its usual number is 5` },
    ]);
  });
});

describe("on TCGplayer but not on the official page", () => {
  it("opens after a week, only for the product the official page lacks, and closes when it appears there", async () => {
    const [both, extra] = [product("Both"), product("Extra")];
    await runNight({ official: { rows: [row(both)] }, retailer: { rows: [row(both), row(extra)] } });
    for (let i = 0; i < 6; i++) await runNight();
    expect(await gapsOf("MISSING_FROM_OFFICIAL")).toEqual([]);

    await runNight();
    const [gap, ...others] = await gapsOf("MISSING_FROM_OFFICIAL");
    expect(others).toEqual([]);
    expect(gap.summary).toContain(`${extra} (First Game): on TCGplayer since`);
    expect(gap.state).toBe("open");

    await runNight({ official: { rows: [row(both), row(extra)] } });
    expect(await gapsOf("MISSING_FROM_OFFICIAL")).toMatchObject([{ state: `${extra} (First Game): the official page lists it now` }]);
  });

  it("closes when TCGplayer drops the product, and never opens for one already out", async () => {
    const [extra, stays, past] = [product("Extra"), product("Stays"), product("Past")];
    const yesterday = new Date(START + night * DAY).toISOString().slice(0, 10);
    await runNight({ official: { rows: [row(stays)] }, retailer: { rows: [row(stays), row(extra), row(past, yesterday)] } });
    for (let i = 0; i < 7; i++) await runNight();
    expect(await gapsOf("MISSING_FROM_OFFICIAL")).toMatchObject([{ summary: expect.stringContaining(extra), state: "open" }]);

    await runNight({ retailer: { rows: [row(stays)] } });
    expect(await gapsOf("MISSING_FROM_OFFICIAL")).toMatchObject([{ state: `${extra} (First Game): TCGplayer no longer lists it as upcoming` }]);
  });

  it("leaves a product the official page listed and dropped to the possible-cancellation alert", async () => {
    const [dropped, stays] = [product("Dropped"), product("Stays")];
    const rows = [row(dropped), row(stays)];
    await runNight({ official: { rows }, retailer: { rows } });
    await runNight({ official: { rows: [row(stays)] } });
    for (let i = 0; i < 8; i++) await runNight();
    expect(await gapsOf("MISSING_FROM_OFFICIAL")).toEqual([]);
  });

  it("isn't judged against an official source that doesn't claim to list everything", async () => {
    official.listsFullRange = false;
    try {
      const [both, extra] = [product("Both"), product("Extra")];
      await runNight({ official: { rows: [row(both)] }, retailer: { rows: [row(both), row(extra)] } });
      for (let i = 0; i < 8; i++) await runNight();
      expect(await gapsOf("MISSING_FROM_OFFICIAL")).toEqual([]);
    } finally {
      official.listsFullRange = true;
    }
  });
});

describe("a game with nothing upcoming", () => {
  it("opens for that game alone, past releases don't count, and it closes when something is ahead", async () => {
    const past = new Date(START + night * DAY).toISOString().slice(0, 10);
    const rows = [row(product("Ahead")), row(product("Past"), past, OTHER_GAME)];
    await runNight({ official: { rows } });
    const summary = "Second Game has nothing upcoming";
    expect(await gapsOf("EMPTY_GAME")).toEqual([{ summary, state: "open" }]);
    await runNight();
    expect(await gapsOf("EMPTY_GAME")).toHaveLength(1);

    await runNight({ official: { rows: [...rows, row(product("New"), DATE, OTHER_GAME)] } });
    expect(await gapsOf("EMPTY_GAME")).toEqual([{ summary, state: "Second Game has upcoming releases again" }]);
  });
});

describe("a provider that can only partly be read", () => {
  it("opens for the lost part, stays open while the page is unchanged, and closes when it is read whole", async () => {
    const [kept, elsewhere] = [product("Kept"), product("Elsewhere")];
    const whole = { rows: [row(kept), row(elsewhere, DATE, OTHER_GAME)] };
    await runNight({ official: whole });

    // The other game's part fails: its product stands, and nothing looks withdrawn.
    const lost = [{ part: "category 2", message: "HTTP 500" }];
    const { diffChanges } = await runNight({ official: { rows: [row(kept)], lost } });
    const summary = `${official.key}, category 2: HTTP 500`;
    expect(await gapsOf("PARTIAL_FAILURE")).toEqual([{ summary, state: "open" }]);
    expect(await gapsOf("SUDDEN_DROP")).toEqual([]);
    expect(diffChanges.filter((change) => change.action === "STALE")).toEqual([]);
    expect(await prisma.releaseEvent.findFirst({ where: { type: "SHELF", productSet: { name: elsewhere } } })).toMatchObject({
      dateExact: new Date(DATE),
      status: "CONFIRMED",
    });

    await runNight();
    expect(await gapsOf("PARTIAL_FAILURE")).toEqual([{ summary, state: "open" }]);

    await runNight({ official: whole });
    expect(await gapsOf("PARTIAL_FAILURE")).toEqual([{ summary, state: `${official.key}, category 2: no longer a problem` }]);
  });

  it("keeps what an official source said about a product whose own row can't be read", async () => {
    const [bad, fine] = [product("Bad Row"), product("Fine")];
    await runNight({ official: { rows: [row(bad), row(fine)] } });
    await runNight({
      official: { rows: [row(fine)], lost: [{ part: "rows of the list", message: "1 of 2 rows can't be read", externalIds: [bad] }] },
      retailer: { rows: [row(bad, "2026-11-20"), row(fine)] },
    });
    const event = () => prisma.releaseEvent.findFirstOrThrow({ where: { type: "SHELF", productSet: { name: bad } }, include: { reviewItems: true } });
    expect(await event()).toMatchObject({ dateExact: new Date(DATE), status: "CONFIRMED" });
    expect((await event()).reviewItems.map((item) => item.reason)).not.toContain("REMOVED_FROM_OFFICIAL");

    // It goes on standing over the unchanged nights that follow.
    await runNight();
    await runNight();
    expect(await event()).toMatchObject({ dateExact: new Date(DATE), status: "CONFIRMED" });
    expect((await event()).reviewItems.map((item) => item.reason)).not.toContain("REMOVED_FROM_OFFICIAL");
  });
});
