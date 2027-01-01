import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as cleanupRepo from "@/data/ingest/cleanupRepo";
import { findReturning, runMonthlyCleanup } from "@/lib/ingest/cleanup";
import { cleanupCutoff, isRecentEnough } from "@/lib/ingest/cutoff";
import { decodePayloadBody } from "@/lib/ingest/normalize";
import { packPayloadBody, runIngest } from "@/lib/ingest/orchestrate";
import { PRODUCTION_PROVIDERS, registerProvider, unregisterProvider } from "@/lib/ingest/providers/registry";
import type { Provider } from "@/lib/ingest/providers/types";
import { lastDayOf, toEventDateColumns, type Candidate, type CandidateDate } from "@/lib/ingest/types";
import { prisma } from "@/lib/prisma";
import { loadFixture, parseFixture } from "./fixtures/ingest/helpers";

const dispatchAdminAlarm = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@/lib/notifications/dispatch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/notifications/dispatch")>()),
  dispatchAdminAlarm,
}));

/**
 * The monthly cleanup, on made-up data with comments and follows attached, and
 * through whole ingest runs. It covers the entire database, so every test here
 * starts from an empty catalogue.
 */

const DAY = 24 * 60 * 60 * 1000;
const SUFFIX = crypto.randomUUID().slice(0, 8);
const GAME = `cleanup-test-${SUFFIX}`;
/** Cutoff: 1 January 2027. */
const NOW = new Date("2027-02-01T20:30:00.000Z");

const exact = (day: string): CandidateDate => ({ kind: "EXACT", date: new Date(`${day}T00:00:00.000Z`) });
const range = (start: string, end: string): CandidateDate => ({ kind: "RANGE", start: new Date(start), end: new Date(end) });
const quarter = (start: string, end: string): CandidateDate => ({
  kind: "WINDOW",
  granularity: "QUARTER",
  start: new Date(start),
  end: new Date(end),
});
const TBD: CandidateDate = { kind: "TBD" };
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY);

let installId: string;
let userId: string;

type Page = { id: string; name: string; day: string | null }[] | "BROKEN";
/** What the fake source serves; null means its page hasn't changed. */
let page: Page | null = null;

const provider: Provider = {
  key: `cleanup-${SUFFIX}`,
  origin: "bandai-official",
  tier: "OFFICIAL",
  games: [GAME],
  async fetch(ctx) {
    const packed = page ? packPayloadBody(page) : { body: new Uint8Array(), contentHash: "same" };
    return {
      scanRunId: ctx.scanRunId,
      providerKey: provider.key,
      fetchedAt: ctx.now,
      status: page ? "OK" : "NOT_MODIFIED",
      ...packed,
    };
  },
  parse(payload) {
    const rows = decodePayloadBody(payload) as Page;
    if (rows === "BROKEN") throw new Error("page changed shape");
    return rows
      .map((row) => candidate(row.id, row.day ? exact(row.day) : TBD, row.name))
      .filter((row) => isRecentEnough(row.date, payload.fetchedAt));
  },
};

function candidate(id: string, date: CandidateDate, name = id, extra: Partial<Candidate> = {}): Candidate {
  return {
    origin: "bandai-official",
    game: GAME,
    externalIds: { "bandai-official": id },
    name,
    code: null,
    date,
    region: "GLOBAL",
    type: "SHELF",
    url: "https://cleanup.example/",
    ...extra,
  };
}

async function addEvent(name: string, date: CandidateDate, data: Record<string, unknown> = {}) {
  const set = await prisma.productSet.create({
    data: { tcgProfileInstallId: installId, code: crypto.randomUUID(), name, identities: { create: { origin: "bandai-official", externalId: name } } },
  });
  return prisma.releaseEvent.create({
    data: { productSetId: set.id, type: "SHELF", status: "RELEASED", ...toEventDateColumns(date), ...data },
  });
}

async function addClaim(releaseEventId: string, origin: string | null, runId: string | null, at: Date) {
  await prisma.sourceClaim.create({
    data: {
      releaseEventId,
      origin,
      scanRunId: runId,
      tier: "COMMUNITY",
      disposition: "SUPPORTS",
      confidenceWeight: 0.8,
      url: "https://cleanup.example/",
      lastVerifiedAt: at,
    },
  });
}

async function namesLeft(): Promise<string[]> {
  const events = await prisma.releaseEvent.findMany({ select: { productSet: { select: { name: true } } } });
  return events.map((event) => event.productSet.name ?? "").sort();
}

const ingest = (now: Date, trigger: "SCHEDULED" | "MANUAL" = "SCHEDULED") =>
  runIngest({ scope: { scopeType: "INSTALL", scopeId: installId }, trigger, now });

beforeAll(async () => {
  const pkg = await prisma.tcgProfilePackage.create({
    data: { slug: GAME, name: "Cleanup Test", version: "1.0.0", discoveryConfig: {}, sourceConfigs: {} },
  });
  const install = await prisma.tcgProfileInstall.create({ data: { packageId: pkg.id, installedVersion: "1.0.0", enabled: true } });
  installId = install.id;
  userId = (await prisma.user.create({ data: { email: `cleanup-${SUFFIX}@example.com` } })).id;
  registerProvider(provider);
});

beforeEach(async () => {
  page = null;
  dispatchAdminAlarm.mockClear();
  await prisma.productSet.deleteMany();
  await prisma.rawPayload.deleteMany();
  await prisma.providerRead.deleteMany();
  await prisma.providerRun.deleteMany();
  await prisma.runDiff.deleteMany();
  await prisma.scanRun.deleteMany();
  await prisma.cleanupRun.deleteMany();
  await prisma.deletedRelease.deleteMany();
});

afterAll(async () => {
  unregisterProvider(provider.key);
  await prisma.tcgProfileInstall.update({ where: { id: installId }, data: { enabled: false } });
  await prisma.$disconnect();
});

describe("the cutoff", () => {
  it("is the first day of the previous month, UTC, all month long and across a year end", () => {
    const cutoffOn = (iso: string) => cleanupCutoff(new Date(iso)).toISOString().slice(0, 10);
    expect(cutoffOn("2026-12-31T23:59:59Z")).toBe("2026-11-01");
    expect(cutoffOn("2027-01-01T00:00:00Z")).toBe("2026-12-01");
    expect(cutoffOn("2027-01-31T12:00:00Z")).toBe("2026-12-01");
    expect(cutoffOn("2027-03-31T12:00:00Z")).toBe("2027-02-01");
  });

  it("counts a range or window by its last day, and never calls an undated release old", () => {
    expect(isRecentEnough(exact("2026-12-31"), NOW)).toBe(false);
    expect(isRecentEnough(exact("2027-01-01"), NOW)).toBe(true);
    expect(isRecentEnough(range("2026-12-26", "2026-12-31"), NOW)).toBe(false);
    expect(isRecentEnough(range("2026-12-26", "2027-01-01"), NOW)).toBe(true);
    expect(isRecentEnough(quarter("2026-10-01", "2026-12-31"), NOW)).toBe(false);
    expect(isRecentEnough(quarter("2027-01-01", "2027-03-31"), NOW)).toBe(true);
    expect(isRecentEnough(TBD, NOW)).toBe(true);
  });

  it("is applied by every production provider, measured against their recorded payloads", () => {
    // A provider that forgot it would ingest a decade of history every night,
    // which cleanup would delete and the next run create again.
    const fetchedAt = new Date("2026-09-04T20:00:00.000Z");
    const files: Record<string, string> = {
      "bandai-digimon": "bandaiDigimon.pages.json",
      "bandai-gundam": "bandaiGundam.pages.json",
      "bandai-onepiece": "bandaiOnePiece.pages.json",
      "bandai-unionarena": "bandaiUnionArena.pages.json",
      bulbapedia: "bulbapedia.pages.json",
      konami: "konami.pages.json",
      "phd-games": "phdGames.pages.json",
      playriftbound: "playriftbound.pages.json",
      scryfall: "scryfall.sets.json",
      tcgcsv: "tcgcsv.groups.json",
      wikipedia: "wikipedia.pages.json",
      "wizards-wpn": "wizardsWpn.pages.json",
      ygoprodeck: "ygoprodeck.cardsets.json",
    };
    // A provider added later has to be listed here.
    expect(PRODUCTION_PROVIDERS.map((registered) => registered.key).sort()).toEqual(Object.keys(files).sort());
    for (const registered of PRODUCTION_PROVIDERS) {
      const candidates = parseFixture(registered, loadFixture(files[registered.key]), fetchedAt);
      expect(candidates.length, `${registered.key} parsed nothing`).toBeGreaterThan(0);
      for (const { date, name } of candidates) {
        const lastDay = lastDayOf(date);
        if (lastDay) expect(lastDay.getTime(), `${registered.key}: ${name}`).toBeGreaterThanOrEqual(Date.UTC(2026, 7, 1));
      }
    }
  });
});

describe("what is deleted", () => {
  it("every dated event that ended before the cutoff, whatever its status, hidden ones included", async () => {
    await addEvent("old", exact("2026-12-31"));
    await addEvent("old rumour", exact("2026-12-01"), { status: "RUMORED" });
    await addEvent("old cancelled", exact("2026-12-01"), { status: "CANCELLED" });
    await addEvent("old pinned", exact("2026-12-01"), { isManualOverride: true });
    await addEvent("old hidden", exact("2026-06-01"), { archivedAt: daysAgo(100) });
    await addEvent("old quarter", quarter("2026-10-01", "2026-12-31"));
    await addEvent("on the cutoff", exact("2027-01-01"));
    await addEvent("range over the cutoff", range("2026-12-28", "2027-01-03"));
    await addEvent("this quarter", quarter("2027-01-01", "2027-03-31"));
    await addEvent("upcoming", exact("2027-06-01"), { status: "CONFIRMED" });

    expect(await runMonthlyCleanup({ now: NOW })).toMatchObject({ status: "SUCCEEDED", counts: { datedEvents: 6, undatedEvents: 0 } });
    expect(await namesLeft()).toEqual(["on the cutoff", "range over the cutoff", "this quarter", "upcoming"]);
  });

  it("comments, notes, follows, reactions, dismissals and claims with their event, and nobody else's", async () => {
    const [old, kept] = [await addEvent("old", exact("2026-12-01")), await addEvent("kept", exact("2027-01-20"))];
    for (const { id: releaseEventId } of [old, kept]) {
      await prisma.userNote.create({ data: { userId, releaseEventId, content: "a comment" } });
      await prisma.eventPersonalNote.create({ data: { userId, releaseEventId, content: "a note" } });
      await prisma.eventFollow.create({ data: { userId, releaseEventId } });
      await prisma.eventReaction.create({ data: { userId, releaseEventId, emoji: "🔥" } });
      await prisma.eventDismissal.create({ data: { userId, releaseEventId } });
      await prisma.reviewItem.create({ data: { releaseEventId, reason: "CONFLICT", detail: {} } });
      await addClaim(releaseEventId, "wikipedia", "run", daysAgo(1));
    }

    expect(await runMonthlyCleanup({ now: NOW })).toMatchObject({ counts: { userRows: 5, claims: 1 } });
    for (const rows of [
      await prisma.userNote.findMany(),
      await prisma.eventPersonalNote.findMany(),
      await prisma.eventFollow.findMany(),
      await prisma.eventReaction.findMany(),
      await prisma.eventDismissal.findMany(),
      await prisma.reviewItem.findMany(),
      await prisma.sourceClaim.findMany(),
    ]) {
      expect(rows.map((row) => row.releaseEventId)).toEqual([kept.id]);
    }
  });

  it("products left with no events, with their id pins, but not one that still has an event", async () => {
    await addEvent("gone", exact("2026-12-01"));
    const { productSetId } = await addEvent("still here", exact("2026-12-01"));
    await prisma.releaseEvent.create({
      data: { productSetId, type: "SHELF", region: "JP", ...toEventDateColumns(exact("2027-03-01")) },
    });
    await prisma.productSet.create({ data: { tcgProfileInstallId: installId, code: "EMPTY", name: "never had one" } });

    expect(await runMonthlyCleanup({ now: NOW })).toMatchObject({ counts: { datedEvents: 2, productSets: 2, idPins: 1 } });
    expect((await prisma.productSet.findMany()).map((set) => set.name)).toEqual(["still here"]);
    expect((await prisma.setIdentity.findMany()).map((pin) => pin.externalId)).toEqual(["still here"]);
  });

  it("undated events once no source has listed them for 30 days", async () => {
    // Source "wikipedia" was read 60, 31 and 5 days ago; "scryfall" once, 90
    // days ago, and its page hasn't changed since.
    const events = {
      listedInLastRead: await addEvent("listed in the last read", TBD),
      droppedLongAgo: await addEvent("dropped 31 days ago", TBD, { status: "CANCELLED" }),
      droppedRecently: await addEvent("dropped 5 days ago", TBD),
      unchangedPage: await addEvent("on an unchanged page", TBD),
      neverClaimed: await addEvent("no claims, old", TBD, { createdAt: daysAgo(40) }),
      justCreated: await addEvent("no claims, new", TBD, { createdAt: daysAgo(3) }),
      beforeTracking: await addEvent("claim from before sources were tracked", TBD),
    };
    await addClaim(events.listedInLastRead.id, "wikipedia", "r60", daysAgo(60));
    await addClaim(events.listedInLastRead.id, "wikipedia", "r31", daysAgo(31));
    await addClaim(events.listedInLastRead.id, "wikipedia", "r5", daysAgo(5));
    await addClaim(events.droppedLongAgo.id, "wikipedia", "r60", daysAgo(60));
    await addClaim(events.droppedRecently.id, "wikipedia", "r31", daysAgo(31));
    await addClaim(events.unchangedPage.id, "scryfall", "r90", daysAgo(90));
    await addClaim(events.beforeTracking.id, null, null, daysAgo(90));

    expect(await runMonthlyCleanup({ now: NOW })).toMatchObject({ counts: { datedEvents: 0, undatedEvents: 3 } });
    expect(await namesLeft()).toEqual(["dropped 5 days ago", "listed in the last read", "no claims, new", "on an unchanged page"]);
  });

  it("stored pages over 30 days old, except what a source's last word may have to be read from", async () => {
    const save = async (label: string, days: number, content: Page | "", key = provider.key) => {
      const packed = content === "" ? { body: new Uint8Array(), contentHash: "" } : packPayloadBody(content);
      await prisma.rawPayload.create({ data: { scanRunId: label, providerKey: key, fetchedAt: daysAgo(days), ...packed } });
    };
    // Dated from when each page was stored, so it still parses to something.
    const readable: Page = [{ id: "x", name: "X", day: "2027-06-01" }];
    await save("oldest", 80, readable);
    await save("last read from", 70, readable);
    await save("older readable", 60, readable);
    await save("newest readable", 50, readable);
    await save("unreadable", 45, "BROKEN");
    await save("newest", 40, "BROKEN");
    await save("unchanged, old", 35, "");
    await save("unchanged, recent", 5, "");
    await save("retired source, old", 90, readable, "retired-source");
    await save("retired source, newest", 80, readable, "retired-source");
    await prisma.providerRead.create({
      data: { providerKey: provider.key, tcgProfileInstallId: installId, scanRunId: "r", payloadRunId: "last read from", parserVersion: 1, readAt: daysAgo(1) },
    });

    expect(await runMonthlyCleanup({ now: NOW })).toMatchObject({ counts: { payloads: 5 } });
    expect((await prisma.rawPayload.findMany({ orderBy: { fetchedAt: "asc" } })).map((row) => row.scanRunId)).toEqual([
      "retired source, newest",
      "last read from",
      "newest readable",
      "newest",
      "unchanged, recent",
    ]);
  });

  it("run history and diffs over 90 days old, except the runs behind a source's last read", async () => {
    const addRun = async (id: string, days: number) => {
      const at = daysAgo(days);
      await prisma.scanRun.create({ data: { id, scopeType: "ALL", trigger: "SCHEDULED", status: "SUCCEEDED", createdAt: at } });
      await prisma.providerRun.create({ data: { scanRunId: id, providerKey: provider.key, status: "OK", startedAt: at } });
      await prisma.runDiff.create({ data: { scanRunId: id, changes: [], createdAt: at } });
    };
    await addRun("old", 91);
    await addRun("claims stand", 95);
    await addRun("page stored", 96);
    await addRun("recent", 89);
    await prisma.providerRead.create({
      data: { providerKey: provider.key, tcgProfileInstallId: installId, scanRunId: "claims stand", payloadRunId: "page stored", parserVersion: 1, readAt: daysAgo(95) },
    });

    expect(await runMonthlyCleanup({ now: NOW })).toMatchObject({ counts: { runs: 1 } });
    const kept = ["claims stand", "page stored", "recent"];
    expect((await prisma.scanRun.findMany()).map((run) => run.id).sort()).toEqual(kept);
    expect((await prisma.providerRun.findMany()).map((run) => run.scanRunId).sort()).toEqual(kept);
    expect((await prisma.runDiff.findMany()).map((run) => run.scanRunId).sort()).toEqual(kept);
  });
});

describe("suspected gaps", () => {
  it("are deleted 90 days after they closed, and kept while open", async () => {
    await prisma.coverageGap.deleteMany();
    for (const [subject, days] of [["old", 91], ["recent", 89], ["open", null]] as const) {
      const closedAt = days === null ? null : daysAgo(days);
      await prisma.coverageGap.create({ data: { check: "SUDDEN_DROP", subject, summary: subject, openedAt: daysAgo(200), closedAt } });
    }
    await runMonthlyCleanup({ now: NOW });
    expect((await prisma.coverageGap.findMany()).map((gap) => gap.subject).sort()).toEqual(["open", "recent"]);
  });
});

describe("safety", () => {
  const moveTo = (day: string) => ({
    reason: "LARGE_SHIFT" as const,
    detail: { proposedDate: { kind: "EXACT", date: `${day}T00:00:00.000Z` } },
  });

  it("deletes nothing if an event it would take is about to move to an upcoming date, and says so once", async () => {
    const moving = await addEvent("moving", exact("2026-12-20"));
    await addEvent("old", exact("2026-12-01"));
    const { id } = await prisma.reviewItem.create({ data: { releaseEventId: moving.id, ...moveTo("2027-05-01") } });

    expect(await runMonthlyCleanup({ now: NOW })).toEqual({ status: "REFUSED", note: "it would have deleted 1 upcoming: moving" });
    expect(await namesLeft()).toEqual(["moving", "old"]);
    expect(await prisma.cleanupRun.findMany()).toMatchObject([{ status: "REFUSED", counts: { datedEvents: 2 }, notifiedAt: null }]);

    // Refused again the next night: the same row, and admins aren't told twice.
    await cleanupRepo.markCleanupsAnnounced([(await prisma.cleanupRun.findFirstOrThrow()).id], NOW);
    expect(await runMonthlyCleanup({ now: NOW })).toMatchObject({ status: "REFUSED" });
    expect(await cleanupRepo.getUnannouncedCleanups()).toEqual([]);

    // The move is dropped, so the next run finishes the job and that is news.
    await prisma.reviewItem.update({ where: { id }, data: { resolvedAt: NOW } });
    expect(await runMonthlyCleanup({ now: NOW })).toMatchObject({ status: "SUCCEEDED", counts: { datedEvents: 2 } });
    expect(await cleanupRepo.getUnannouncedCleanups()).toMatchObject([{ status: "SUCCEEDED", note: null }]);
  });

  it("isn't stopped by a waiting move to another past date", async () => {
    const event = await addEvent("moving in the past", exact("2026-12-01"));
    await prisma.reviewItem.create({ data: { releaseEventId: event.id, ...moveTo("2026-12-28") } });
    expect(await runMonthlyCleanup({ now: NOW })).toMatchObject({ status: "SUCCEEDED" });
  });

  it("has its counts on record before deleting, and deletes nothing if it fails halfway", async () => {
    const event = await addEvent("old", exact("2026-12-01"));
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER fail_cleanup BEFORE DELETE ON "ProductSet" BEGIN SELECT RAISE(ABORT, 'disk trouble'); END`,
    );
    try {
      expect(await runMonthlyCleanup({ now: NOW })).toMatchObject({ status: "FAILED" });
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER fail_cleanup`);
    }
    expect(await prisma.releaseEvent.count({ where: { id: event.id } })).toBe(1);
    expect(await prisma.deletedRelease.count()).toBe(0);
    expect(await prisma.cleanupRun.findMany()).toMatchObject([{ status: "FAILED", counts: { datedEvents: 1, productSets: 1 } }]);
  });
});

describe("in an ingest run", () => {
  it("the first run of a month does it, whatever that run's scope or day, and later ones don't", async () => {
    await addEvent("december", exact("2026-12-20"));
    await ingest(new Date("2027-01-30T20:30:00Z"));
    expect(await namesLeft()).toEqual(["december"]);

    // No run on the 1st or 2nd: the one on the 3rd does it.
    await ingest(new Date("2027-02-03T20:30:00Z"), "MANUAL");
    expect(await namesLeft()).toEqual([]);

    await addEvent("added later", exact("2026-12-20"));
    await ingest(new Date("2027-02-04T20:30:00Z"));
    expect(await namesLeft()).toEqual(["added later"]);
    await ingest(new Date("2027-03-01T20:30:00Z"));
    expect(await namesLeft()).toEqual([]);
    expect((await prisma.cleanupRun.findMany({ orderBy: { cutoff: "asc" } })).map((row) => row.cutoff.toISOString().slice(0, 10))).toEqual([
      "2026-12-01",
      "2027-01-01",
      "2027-02-01",
    ]);
  });

  it("tells admins the counts, once", async () => {
    await addEvent("old", exact("2026-12-01"));
    await ingest(NOW);
    expect(dispatchAdminAlarm).toHaveBeenCalledTimes(1);
    expect(dispatchAdminAlarm.mock.calls[0][0].body).toContain(
      "Monthly cleanup (1):\n- Permanently deleted 1 releases from before 2027-01-01 and 0 undated ones no source lists",
    );
    await ingest(new Date(NOW.getTime() + DAY));
    expect(dispatchAdminAlarm).toHaveBeenCalledTimes(1);
  });

  it("a failing cleanup doesn't stop the run", async () => {
    const list = vi.spyOn(cleanupRepo, "listEventsForCleanup").mockRejectedValueOnce(new Error("no such table"));
    page = [{ id: "new", name: "Fresh Release", day: "2027-04-01" }];
    const result = await ingest(NOW);
    list.mockRestore();
    expect(result).toMatchObject({ skipped: false, totals: { errors: 0 } });
    expect(await namesLeft()).toEqual(["Fresh Release"]);
    expect(await prisma.cleanupRun.findMany()).toMatchObject([{ status: "FAILED", note: "no such table" }]);
  });
});

describe("a deleted release does not come back", () => {
  it("from a page that still lists it, on a changed, an unchanged or a re-read page", async () => {
    page = [
      { id: "dec", name: "December Set", day: "2026-12-11" },
      { id: "jan", name: "January Set", day: "2027-01-15" },
    ];
    await ingest(new Date("2027-01-20T20:30:00Z"));
    expect(await namesLeft()).toEqual(["December Set", "January Set"]);

    page = null;
    await ingest(NOW);
    expect(await namesLeft()).toEqual(["January Set"]);

    // Stored in January, when December was recent, and read again in February.
    provider.parserVersion = 2;
    await ingest(new Date(NOW.getTime() + DAY));
    provider.parserVersion = undefined;
    expect(await namesLeft()).toEqual(["January Set"]);

    page = [
      { id: "dec", name: "December Set", day: "2026-12-11" },
      { id: "jan", name: "January Set", day: "2027-01-15" },
      { id: "new", name: "April Set", day: "2027-04-02" },
    ];
    await ingest(new Date(NOW.getTime() + 2 * DAY));
    expect(await namesLeft()).toEqual(["April Set", "January Set"]);
  });

  it("from a source that lists it without a date", async () => {
    page = [{ id: "dec", name: "December Set", day: "2026-12-11" }];
    await ingest(new Date("2027-01-20T20:30:00Z"));
    page = [{ id: "dec", name: "December Set", day: null }, { id: "other", name: "Undated Set", day: null }];
    await ingest(NOW);
    expect(await namesLeft()).toEqual(["Undated Set"]);
  });

  it("unless its source gives a date that is still ahead", () => {
    const deleted = [{ origin: "bandai-official", externalId: "dec", type: "SHELF" as const, region: "GLOBAL" as const }];
    const returning = [candidate("dec", TBD), candidate("dec", exact("2027-01-02")), candidate("dec", exact("2027-01-31"))];
    const allowed = [
      candidate("dec", exact("2027-02-01")),
      candidate("dec", TBD, "dec", { region: "JP" }),
      candidate("dec", TBD, "dec", { type: "PRERELEASE" }),
      candidate("another", TBD),
    ];
    expect([...findReturning([...returning, ...allowed], deleted, NOW)]).toEqual(returning);
  });

  it("remembers visible releases deleted for their age, not hidden or never-dated ones", async () => {
    await addEvent("old", exact("2026-12-01"));
    await addEvent("old hidden", exact("2026-12-01"), { archivedAt: daysAgo(60) });
    await addEvent("undated", TBD, { createdAt: daysAgo(60) });
    await runMonthlyCleanup({ now: NOW });
    expect(await prisma.deletedRelease.findMany()).toMatchObject([{ externalId: "old", type: "SHELF", region: "GLOBAL" }]);
  });
});
