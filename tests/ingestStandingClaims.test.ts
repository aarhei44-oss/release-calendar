import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { LOCK_SCOPE_KEY, JOB_NAME, LOCK_TTL_MS, packPayloadBody, runIngest, runStagesFromPayloads } from "@/lib/ingest/orchestrate";
import { decodePayloadBody } from "@/lib/ingest/normalize";
import { registerProvider, unregisterProvider } from "@/lib/ingest/providers/registry";
import type { Provider } from "@/lib/ingest/providers/types";
import type { Candidate, RunDiffChange } from "@/lib/ingest/types";
import * as ingestRepo from "@/data/ingest/ingestRepo";
import { prisma } from "@/lib/prisma";

vi.mock("@/lib/notifications/dispatch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/notifications/dispatch")>()),
  dispatchAdminAlarm: vi.fn().mockResolvedValue(undefined),
}));

/**
 * The evidence rules over whole nightly runs, against a real database: what
 * happens to the calendar when pages are unchanged, blocked, unparseable, or
 * read again after a parser fix.
 */

const SUFFIX = crypto.randomUUID().slice(0, 8);
const GAME = `standing-test-${SUFFIX}`;
const OTHER_GAME = `standing-test-other-${SUFFIX}`;
const START = Date.parse("2026-06-01T00:00:00.000Z");
const DATE = "2026-11-06";

type Row = { id: string; name: string; date: string | null; game?: string };
/** What a provider's page looks like on one night. */
type Page = Row[] | "UNCHANGED" | "BLOCKED" | "BROKEN";

let install: { id: string; package: { slug: string } };
let otherInstall: { id: string; package: { slug: string } };
let night = 0;

function makeProvider(name: string, origin: string, tier: Provider["tier"]): Provider {
  const provider = {
    key: `standing-${name}-${SUFFIX}`,
    origin,
    tier,
    games: [GAME, OTHER_GAME],
    parserVersion: 1,
    async fetch(): Promise<never> {
      throw new Error("blocked");
    },
    parse(payload: Parameters<Provider["parse"]>[0]): Candidate[] {
      const page = decodePayloadBody(payload) as Row[] | "BROKEN";
      if (page === "BROKEN") throw new Error("page changed shape");
      return page.map((row) => ({
        origin,
        game: row.game ?? GAME,
        externalIds: { [origin]: row.id },
        name: row.name,
        code: null,
        date: row.date ? { kind: "EXACT", date: new Date(row.date) } : { kind: "TBD" },
        region: "GLOBAL",
        type: "SHELF",
        url: `https://${name}.example/${row.id}`,
      }));
    },
  };
  return provider;
}

const official = makeProvider("official", "bandai-official", "OFFICIAL");
const retailer = makeProvider("retailer", "tcgplayer", "RETAILER");
const community = makeProvider("community", "wikipedia", "COMMUNITY");

/** Runs the pipeline over one night's pages. `days` is how long after the previous night. */
async function runNight(
  pages: Partial<Record<"official" | "retailer" | "community", Page>>,
  { days = 1, installs = [install, otherInstall] } = {},
) {
  night += days;
  const now = new Date(START + night * 24 * 60 * 60 * 1000);
  const run = await prisma.scanRun.create({
    data: { scopeType: "ALL", trigger: "SCHEDULED", status: "SUCCEEDED", startedAt: now },
  });
  for (const [name, provider] of Object.entries({ official, retailer, community })) {
    const page = pages[name as keyof typeof pages] ?? "UNCHANGED";
    const status = page === "UNCHANGED" ? "NOT_MODIFIED" : page === "BLOCKED" ? "FAILED" : "OK";
    await prisma.providerRun.create({ data: { scanRunId: run.id, providerKey: provider.key, status, startedAt: now } });
    if (page === "BLOCKED") continue;
    // A 304 still stores a row, with an empty body.
    const packed = page === "UNCHANGED" ? { body: new Uint8Array(), contentHash: "same" } : packPayloadBody(page);
    await prisma.rawPayload.create({ data: { scanRunId: run.id, providerKey: provider.key, fetchedAt: now, ...packed } });
  }
  const result = await runStagesFromPayloads({ scanRunId: run.id, now, installs });
  return { ...result, runId: run.id, now };
}

const eventOf = (name: string) =>
  prisma.releaseEvent.findFirstOrThrow({ where: { type: "SHELF", productSet: { name } }, include: { reviewItems: true } });

async function shown(name: string) {
  const event = await eventOf(name);
  return `${event.dateExact?.toISOString().slice(0, 10) ?? "TBD"} ${event.status}`;
}

const product = (label: string) => `${label} ${crypto.randomUUID().slice(0, 8)}`;
const row = (name: string, date: string | null = DATE, game?: string): Row => ({ id: name, name, date, game });
const changeFor = (changes: RunDiffChange[], eventId: string) => changes.find((change) => change.releaseEventId === eventId);

beforeAll(async () => {
  const create = async (slug: string) => {
    const pkg = await prisma.tcgProfilePackage.create({
      data: { slug, name: slug, version: "1.0.0", discoveryConfig: {}, sourceConfigs: {} },
    });
    const { id } = await prisma.tcgProfileInstall.create({ data: { packageId: pkg.id, installedVersion: "1.0.0", enabled: true } });
    return { id, package: { slug } };
  };
  install = await create(GAME);
  otherInstall = await create(OTHER_GAME);
  for (const provider of [official, retailer, community]) registerProvider(provider);
});

beforeEach(async () => {
  // Each test starts from pages never read and an empty catalogue.
  const keys = [official.key, retailer.key, community.key];
  await prisma.productSet.deleteMany({ where: { tcgProfileInstallId: { in: [install.id, otherInstall.id] } } });
  await prisma.providerRead.deleteMany({ where: { providerKey: { in: keys } } });
  await prisma.rawPayload.deleteMany({ where: { providerKey: { in: keys } } });
  for (const provider of [official, retailer, community]) {
    provider.parserVersion = 1;
  }
});

afterAll(async () => {
  for (const provider of [official, retailer, community]) unregisterProvider(provider.key);
  await prisma.tcgProfileInstall.updateMany({ where: { id: { in: [install.id, otherInstall.id] } }, data: { enabled: false } });
  await prisma.$disconnect();
});

describe("standing claims across runs", () => {
  it("an official date survives lower-ranked disagreement on nights its page doesn't change", async () => {
    const name = product("Standing");
    await runNight({ official: [row(name)] });
    expect(await shown(name)).toBe(`${DATE} CONFIRMED`);

    const others = [row(name, "2026-11-20")];
    for (let i = 0; i < 10; i++) await runNight({ retailer: others, community: others });
    expect(await shown(name)).toBe(`${DATE} CONFIRMED`);
  }, 20_000); // Eleven full runs: too slow for the default limit on a busy machine.

  it("an unchanged page is not processed again: its claims are neither re-read nor rewritten", async () => {
    const name = product("Once");
    await runNight({ official: [row(name)] });
    for (let i = 0; i < 2; i++) expect(await runNight({})).toMatchObject({ candidates: 0, claimsWritten: 0 });
    expect(await prisma.sourceClaim.count({ where: { releaseEventId: (await eventOf(name)).id } })).toBe(1);
  });

  it("a claim stands while its page is blocked or can't be parsed", async () => {
    const name = product("Unreadable");
    await runNight({ official: [row(name)] });
    await runNight({ official: "BLOCKED", community: [row(name, "2026-11-20")] });
    expect(await shown(name)).toBe(`${DATE} CONFIRMED`);

    const { runId, parseErrors } = await runNight({ official: "BROKEN" });
    expect(parseErrors).toBe(1);
    expect(await shown(name)).toBe(`${DATE} CONFIRMED`);
    const run = await prisma.providerRun.findFirstOrThrow({ where: { scanRunId: runId, providerKey: official.key } });
    expect(run.status).toBe("DEGRADED");

    // Still broken the next night: reported again, not forgotten as "unchanged".
    expect((await runNight({})).parseErrors).toBe(1);
  });

  it("a page that yields nothing at all is treated as not read, not as every product withdrawn", async () => {
    const name = product("Empty Page");
    await runNight({ official: [row(name)] });
    const { diffChanges } = await runNight({ official: [] });
    const event = await eventOf(name);
    expect(changeFor(diffChanges, event.id)?.action).toBe("PUBLISH");
    expect(event.reviewItems).toEqual([]);
  });

  it("a product gone from a changed page keeps its date and is logged as a possible cancellation", async () => {
    const [name, other] = [product("Withdrawn"), product("Still Listed")];
    await runNight({ official: [row(name), row(other)] });
    const { diffChanges } = await runNight({ official: [row(other)] });

    const event = await eventOf(name);
    expect(await shown(name)).toBe(`${DATE} CONFIRMED`);
    expect(changeFor(diffChanges, event.id)).toMatchObject({ action: "STALE", rule: "G7" });
    expect(event.reviewItems).toMatchObject([{ reason: "REMOVED_FROM_OFFICIAL", resolvedAt: null }]);

    // Quiet nights neither repeat it nor end it; being listed again does.
    await runNight({});
    expect((await eventOf(name)).reviewItems).toHaveLength(1);
    await runNight({ official: [row(name), row(other)] });
    expect((await eventOf(name)).reviewItems).toMatchObject([{ resolvedNote: expect.stringMatching(/^Ended/) }]);
  });

  it("a one-game run leaves the page unread for the other games", async () => {
    const [name, elsewhere] = [product("This Game"), product("Other Game")];
    await runNight({ official: [row(name), row(elsewhere, DATE, OTHER_GAME)] }, { installs: [install] });
    expect(await prisma.productSet.count({ where: { name: elsewhere } })).toBe(0);
    await runNight({});
    expect(await shown(elsewhere)).toBe(`${DATE} CONFIRMED`);
  });

  it("re-reads a stored page once when its parser version changes", async () => {
    const name = product("Reparsed");
    await runNight({ official: [row(name)] });
    official.parserVersion = 2;
    expect((await runNight({})).candidates).toBe(1);
    expect((await runNight({})).candidates).toBe(0);
  });

  it("falls back to the last readable page when the newest was broken before reads were recorded", async () => {
    const name = product("Broken At Release");
    await runNight({ official: [row(name)] });
    await runNight({ official: "BROKEN" });
    // As the first run after this feature ships finds it.
    await prisma.providerRead.deleteMany({ where: { providerKey: official.key } });

    const { diffChanges, parseErrors } = await runNight({ community: [row(name, "2026-11-20")] });
    expect(changeFor(diffChanges, (await eventOf(name)).id)).toMatchObject({ action: "PUBLISH", rule: "G1" });
    expect(await shown(name)).toBe(`${DATE} CONFIRMED`);
    expect(parseErrors).toBe(1);
    // The broken page still counts as unreadable on later nights.
    expect((await runNight({})).parseErrors).toBe(1);
  });
});

describe("big moves across runs", () => {
  const NEW_DATE = "2026-12-04";

  it("wait three days, on unchanged pages too, then apply and are logged as applied", async () => {
    const name = product("Delayed");
    await runNight({ official: [row(name)] });
    await runNight({ official: [row(name, NEW_DATE)] });
    await runNight({});
    await runNight({});
    expect(await shown(name)).toBe(`${DATE} CONFIRMED`);
    expect((await eventOf(name)).reviewItems).toMatchObject([{ reason: "LARGE_SHIFT", resolvedAt: null }]);

    await runNight({});
    expect(await shown(name)).toBe(`${NEW_DATE} CONFIRMED`);
    expect((await eventOf(name)).reviewItems).toMatchObject([{ resolvedNote: expect.stringMatching(/^Applied/) }]);
  });

  it("are dropped, and logged as dropped, when the evidence goes back", async () => {
    const name = product("Glitch");
    await runNight({ official: [row(name)] });
    await runNight({ official: [row(name, NEW_DATE)] });
    await runNight({ official: [row(name)] });
    await runNight({}, { days: 5 });
    expect(await shown(name)).toBe(`${DATE} CONFIRMED`);
    expect((await eventOf(name)).reviewItems).toMatchObject([{ resolvedNote: expect.stringMatching(/^Dropped/) }]);
  });
});

describe("what existing data is corrected to", () => {
  it("undoes a wrong cancellation from a standing claim, or down to RUMORED, telling nobody it shipped", async () => {
    const [supported, unsupported, past] = [product("Supported"), product("Unsupported"), product("Shipped")];
    const lastWeek = new Date(START + (night - 6) * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    await runNight({ official: [row(supported), row(unsupported), row(past, lastWeek)] });
    for (const name of [supported, unsupported, past]) {
      await prisma.releaseEvent.update({ where: { id: (await eventOf(name)).id }, data: { status: "CANCELLED" } });
    }
    const { releasedEvents } = await runNight({ official: [row(supported), row(past, lastWeek)] });
    expect(await shown(supported)).toBe(`${DATE} CONFIRMED`);
    expect(await shown(unsupported)).toBe(`${DATE} RUMORED`);
    expect((await eventOf(past)).status).toBe("RELEASED");
    expect(releasedEvents.map((event) => event.id)).not.toContain((await eventOf(past)).id);
  });

  it("releases a pin once the rules reach the same date, and not before", async () => {
    const name = product("Pinned");
    await runNight({ official: [row(name, "2026-12-04")] });
    const { id } = await eventOf(name);
    await prisma.releaseEvent.update({ where: { id }, data: { isManualOverride: true, dateExact: new Date(DATE) } });

    await runNight({}, { days: 10 });
    expect(await eventOf(name)).toMatchObject({ isManualOverride: true, dateExact: new Date(DATE) });

    await runNight({ official: [row(name)] });
    expect((await eventOf(name)).isManualOverride).toBe(false);
    // From here it follows the evidence like any other date.
    await runNight({ official: [row(name, "2026-11-10")] });
    expect(await shown(name)).toBe("2026-11-10 CONFIRMED");
  });
});

describe("whole runs", () => {
  const scope = () => ({ scopeType: "INSTALL" as const, scopeId: install.id });
  const working = async (ctx: Parameters<Provider["fetch"]>[0], provider: Provider) => ({
    scanRunId: ctx.scanRunId,
    providerKey: provider.key,
    fetchedAt: ctx.now,
    status: "OK" as const,
    ...packPayloadBody([row(product("Live"))]),
  });

  it("a run in which every provider fails is FAILED; one that partly works is not", async () => {
    const failed = await runIngest({ scope: scope(), trigger: "MANUAL" });
    if (failed.skipped) throw new Error("skipped");
    expect((await prisma.scanRun.findUniqueOrThrow({ where: { id: failed.scanRunId } })).status).toBe("FAILED");

    const recovered = { ...official, fetch: (ctx: Parameters<Provider["fetch"]>[0]) => working(ctx, official) };
    registerProvider(recovered);
    try {
      const partial = await runIngest({ scope: scope(), trigger: "MANUAL" });
      if (partial.skipped) throw new Error("skipped");
      expect((await prisma.scanRun.findUniqueOrThrow({ where: { id: partial.scanRunId } })).status).toBe("SUCCEEDED");
    } finally {
      registerProvider(official);
    }
  });

  it("one lock covers every scope, so a one-game run can't overlap a full one", async () => {
    const lock = await ingestRepo.acquireJobLock(JOB_NAME, LOCK_SCOPE_KEY, LOCK_TTL_MS);
    if (!lock) throw new Error("lock not free");
    expect(await runIngest({ scope: scope(), trigger: "MANUAL" })).toMatchObject({ skipped: true });

    // Somebody else's id must not release it.
    await ingestRepo.releaseJobLock(JOB_NAME, LOCK_SCOPE_KEY, "not-the-owner");
    expect(await ingestRepo.acquireJobLock(JOB_NAME, LOCK_SCOPE_KEY, LOCK_TTL_MS)).toBeNull();

    await ingestRepo.releaseJobLock(JOB_NAME, LOCK_SCOPE_KEY, lock.ownerId);
    expect(await runIngest({ scope: scope(), trigger: "MANUAL" })).toMatchObject({ skipped: false });
  });
});
