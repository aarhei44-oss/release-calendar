import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getServerSession } from "next-auth";
import { getDateNotices, getEventDetail, markDateNoticesDisplayed, unfollowEvent } from "@/app/calendar/actions";
import { getFilteredEvents } from "@/data/calendar/calendarRepo";
import { replaceComputedPrerelease } from "@/data/ingest/mergeRepo";
import * as ingestRepo from "@/data/ingest/ingestRepo";
import * as notificationsRepo from "@/data/notifications/notificationsRepo";
import type { FollowedDate } from "@/data/notifications/dateNoticesRepo";
import { decodePayloadBody } from "@/lib/ingest/normalize";
import { packPayloadBody, runIngest } from "@/lib/ingest/orchestrate";
import { PRERELEASE_SCHEDULES } from "@/lib/ingest/prerelease";
import { registerProvider, unregisterProvider } from "@/lib/ingest/providers/registry";
import type { Provider } from "@/lib/ingest/providers/types";
import { replayRun, retryRun } from "@/lib/ingest/replay";
import { toEventDateColumns, type Candidate, type CandidateDate } from "@/lib/ingest/types";
import { findDateMoves } from "@/lib/notifications/dateMoves";
import type { ScanChange } from "@/lib/notifications/types";
import { prisma } from "@/lib/prisma";

vi.mock("next-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next-auth")>()),
  getServerSession: vi.fn(),
}));
const send = vi.hoisted(() => ({
  email: vi.fn().mockResolvedValue(undefined),
  discord: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/notifications/email", () => ({
  sendEmailAlert: send.email,
  sendAdminAlarmEmail: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/notifications/discord", () => ({
  sendDiscordAlert: send.discord,
  sendAdminAlarmDiscord: vi.fn().mockResolvedValue(undefined),
}));

/**
 * Telling followers that a date moved: which moves count, that each is shown
 * once, and that merges, replays, cleanups and repairs behave. Most of it runs
 * whole ingest runs over an official source and a shop.
 */

const DAY = 24 * 60 * 60 * 1000;
const SUFFIX = crypto.randomUUID().slice(0, 8);
const GAME = `notice-test-${SUFFIX}`;
const exact = (day: string): CandidateDate => ({ kind: "EXACT", date: new Date(`${day}T00:00:00.000Z`) });
const quarter: CandidateDate = {
  kind: "WINDOW",
  granularity: "QUARTER",
  start: new Date("2027-01-01T00:00:00.000Z"),
  end: new Date("2027-03-31T00:00:00.000Z"),
};
const TBD: CandidateDate = { kind: "TBD" };

// ---------------------------------------------------------------------------

describe("findDateMoves", () => {
  const follow = (overrides: Partial<FollowedDate> = {}): FollowedDate => ({
    userId: "u",
    eventId: "e",
    date: exact("2027-02-05"),
    status: "CONFIRMED",
    hidden: false,
    ...overrides,
  });
  const find = (before: FollowedDate[], after: FollowedDate[], merged: [string, string][] = []) =>
    findDateMoves(before, after, new Map(merged)).map(({ userId, eventId, from, to }) => [userId, eventId, from, to]);

  it("counts a new date, a first date, a narrowed window and a lost date, but not the same days written differently", () => {
    const to = (from: CandidateDate, date: CandidateDate) => find([follow({ date: from })], [follow({ date })]).length;
    expect(to(exact("2027-02-05"), exact("2027-02-06"))).toBe(1);
    expect(to(TBD, exact("2027-02-05"))).toBe(1);
    expect(to(quarter, exact("2027-02-05"))).toBe(1);
    expect(to(exact("2027-02-05"), TBD)).toBe(1);
    expect(to(exact("2027-02-05"), exact("2027-02-05"))).toBe(0);
    expect(to(TBD, TBD)).toBe(0);
    expect(to(quarter, { kind: "RANGE", start: quarter.start, end: quarter.end })).toBe(0);
  });

  it("ignores hidden events, repaired cancellations, and follows that began or ended during the run", () => {
    const moved = follow({ date: exact("2027-03-05") });
    expect(find([follow()], [{ ...moved, hidden: true }])).toEqual([]);
    expect(find([follow({ status: "CANCELLED" })], [moved])).toEqual([]);
    expect(find([], [moved])).toEqual([]);
    expect(find([follow()], [])).toEqual([]);
    // One that was hidden and is back on another date did move.
    expect(find([follow({ hidden: true })], [moved])).toHaveLength(1);
  });

  it("ignores an event whose wrong cancellation was repaired, even for whoever followed the one it replaced", () => {
    const after = follow({ eventId: "stated", date: exact("2027-02-06") });
    const moves = (repaired: string[]) => findDateMoves([follow()], [after], new Map([["e", "stated"]]), new Set(repaired));
    expect(moves([])).toHaveLength(1);
    expect(moves(["stated"])).toEqual([]);
  });

  it("follows a merge, comparing the surviving event with itself for whoever followed both", () => {
    const old = follow({ eventId: "gone", date: exact("2027-02-12") });
    const kept = follow({ eventId: "kept", date: exact("2027-01-01") });
    const after = follow({ eventId: "kept", date: exact("2027-02-12") });
    expect(find([old], [after], [["gone", "kept"]])).toEqual([]);
    for (const before of [[old, kept], [kept, old]]) {
      expect(find(before, [after], [["gone", "kept"]])).toEqual([["u", "kept", exact("2027-01-01"), exact("2027-02-12")]]);
    }
  });
});

// ---------------------------------------------------------------------------

type Row = { id: string; date: string | null; name?: string; code?: string; type?: Candidate["type"] };
type Origin = "bandai-official" | "tcgplayer";
/** What each source serves tonight. One not named has an unchanged page; "DOWN" can't be reached. */
let pages: Partial<Record<Origin, Row[] | "DOWN">> = {};
let clock: number;
let installId: string;
let known: { cleanups: string[] };
const users: Record<"ann" | "bob" | "free" | "sub", string> = { ann: "", bob: "", free: "", sub: "" };
const emailOf = (user: keyof typeof users) => `${user}-${SUFFIX}@example.com`;

function makeProvider(origin: Origin, tier: Provider["tier"]): Provider {
  return {
    key: `${origin}-${SUFFIX}`,
    origin,
    tier,
    games: [GAME],
    async fetch(ctx) {
      const page = pages[origin];
      if (page === "DOWN") throw new Error("unreachable");
      const packed = page ? packPayloadBody(page) : { body: new Uint8Array(), contentHash: "same" };
      return { scanRunId: ctx.scanRunId, providerKey: `${origin}-${SUFFIX}`, fetchedAt: ctx.now, status: page ? "OK" : "NOT_MODIFIED", ...packed };
    },
    parse: (payload) =>
      (decodePayloadBody(payload) as Row[]).map((row) => ({
        origin,
        game: GAME,
        externalIds: { [origin]: row.id },
        name: row.name ?? row.id,
        code: row.code ?? null,
        date: row.date ? exact(row.date) : TBD,
        region: "GLOBAL",
        type: row.type ?? "SHELF",
        url: "https://notice.example/",
      })),
  };
}
const providers = [makeProvider("bandai-official", "OFFICIAL"), makeProvider("tcgplayer", "RETAILER")];

/** A whole live run, one day after the last. */
async function runNight(tonight: typeof pages = {}): Promise<string> {
  pages = tonight;
  clock += DAY;
  const result = await runIngest({ scope: { scopeType: "INSTALL", scopeId: installId }, trigger: "SCHEDULED", now: new Date(clock) });
  if (result.skipped) throw new Error("skipped");
  return result.scanRunId;
}

const official = (date: string | null, extra: Partial<Row> = {}) => ({ "bandai-official": [{ id: "Azure", date, ...extra }] });

async function theEvent(where: Record<string, unknown> = { type: "SHELF" }) {
  return prisma.releaseEvent.findFirstOrThrow({ where: { productSet: { tcgProfileInstallId: installId }, ...where } });
}

const follow = (userId: string, releaseEventId: string) => prisma.eventFollow.create({ data: { userId, releaseEventId } });

/** Stored notices as [old, new, seen]. */
async function stored(userId = users.ann) {
  const rows = await prisma.dateNotice.findMany({ where: { userId }, orderBy: { createdAt: "asc" } });
  const day = (value: unknown) => {
    const date = value as { kind: string; date?: string; start?: string };
    return (date.date ?? date.start)?.slice(0, 10) ?? date.kind;
  };
  return rows.map((row) => [day(row.oldDate), day(row.newDate), row.displayedAt !== null]);
}

function signIn(user: keyof typeof users | null) {
  vi.mocked(getServerSession).mockResolvedValue(
    user && { user: { id: users[user], role: "USER", active: true, isPremium: true }, expires: "2099-01-01" },
  );
}

/** A visit on which the banner gets on screen. Returns what it said. */
async function visit(user: keyof typeof users = "ann") {
  signIn(user);
  const notices = await getDateNotices();
  await markDateNoticesDisplayed(notices.map(({ id, updatedAt }) => ({ id, updatedAt })));
  return notices.map(({ title, oldDate, newDate }) => `${title}: ${oldDate} > ${newDate}`);
}

const mailsTo = (user: keyof typeof users): ScanChange[][] =>
  send.email.mock.calls.filter(([to]) => to === emailOf(user)).map(([, changes]) => changes);

beforeAll(async () => {
  Object.assign(PRERELEASE_SCHEDULES, { [GAME]: PRERELEASE_SCHEDULES["one-piece-tcg"] });
  known = { cleanups: (await prisma.cleanupRun.findMany()).map((row) => row.id) };
  const pkg = await prisma.tcgProfilePackage.create({
    data: { slug: GAME, name: "Notice Test", version: "1.0.0", discoveryConfig: {}, sourceConfigs: {} },
  });
  installId = (await prisma.tcgProfileInstall.create({ data: { packageId: pkg.id, installedVersion: "1.0.0", enabled: true } })).id;
  const add = async (user: keyof typeof users, data: { isPremium: boolean; emailAlertsEnabled: boolean }) => {
    users[user] = (await prisma.user.create({ data: { email: emailOf(user), ...data } })).id;
  };
  await add("ann", { isPremium: true, emailAlertsEnabled: true });
  await add("bob", { isPremium: true, emailAlertsEnabled: false });
  await add("free", { isPremium: false, emailAlertsEnabled: true });
  await add("sub", { isPremium: true, emailAlertsEnabled: true });
  await prisma.subscription.create({ data: { userId: users.sub, tcgProfileInstallId: installId } });
  for (const provider of providers) registerProvider(provider);
});

async function clearRuns() {
  const keys = { providerKey: { in: providers.map((provider) => provider.key) } };
  await prisma.productSet.deleteMany({ where: { tcgProfileInstallId: installId } });
  await prisma.providerRead.deleteMany({ where: keys });
  await prisma.rawPayload.deleteMany({ where: keys });
  await prisma.providerRun.deleteMany({ where: keys });
  await prisma.providerEtag.deleteMany({ where: keys });
  await prisma.providerAlarm.deleteMany({ where: keys });
  await prisma.coverageGap.deleteMany({ where: { tcgProfileInstallId: installId } });
  const runs = (await prisma.scanRun.findMany({ where: { scopeId: installId }, select: { id: true } })).map((run) => run.id);
  await prisma.runDiff.deleteMany({ where: { scanRunId: { in: runs } } });
  await prisma.scanRun.deleteMany({ where: { id: { in: runs } } });
  await prisma.deletedRelease.deleteMany({ where: { externalId: { in: ["Azure", "Old", "Fading"] } } });
}

beforeEach(async () => {
  await clearRuns();
  clock = Date.parse("2026-12-01T20:30:00.000Z");
  send.email.mockClear();
  send.discord.mockClear();
});

afterAll(async () => {
  for (const provider of providers) unregisterProvider(provider.key);
  await clearRuns();
  await prisma.cleanupRun.deleteMany({ where: { id: { notIn: known.cleanups } } });
  await prisma.user.deleteMany({ where: { id: { in: Object.values(users) } } });
  await prisma.tcgProfilePackage.deleteMany({ where: { slug: GAME } });
  await prisma.$disconnect();
});

describe("a followed date moves", () => {
  it("is stored with both dates; moving again before it is seen keeps the first; moving back removes it", async () => {
    await runNight(official("2027-02-05"));
    await follow(users.ann, (await theEvent()).id);
    await runNight();
    expect(await stored()).toEqual([]);

    await runNight(official("2027-02-12"));
    expect(await stored()).toEqual([["2027-02-05", "2027-02-12", false]]);
    await runNight(official("2027-02-16"));
    expect(await stored()).toEqual([["2027-02-05", "2027-02-16", false]]);
    await runNight(official("2027-02-05"));
    expect(await stored()).toEqual([]);
  });

  it("is shown once, and a move after that is a new notice from the date last shown", async () => {
    await runNight(official("2027-02-05"));
    await follow(users.ann, (await theEvent()).id);
    await runNight(official("2027-02-12"));
    expect(await visit()).toEqual(["Azure: Feb 5, 2027 > Feb 12, 2027"]);
    expect(await visit()).toEqual([]);
    await runNight(); // nothing new
    expect(await visit()).toEqual([]);
    await runNight(official("2027-02-05"));
    expect(await visit()).toEqual(["Azure: Feb 12, 2027 > Feb 5, 2027"]);
  });

  it("by more than 14 days counts when it is applied, not while it waits", async () => {
    await runNight(official("2027-02-05"));
    await follow(users.ann, (await theEvent()).id);
    await runNight(official("2027-04-02"));
    await runNight();
    await runNight();
    expect(await stored()).toEqual([]);
    expect(mailsTo("ann")).toEqual([]);
    await runNight();
    expect(await stored()).toEqual([["2027-02-05", "2027-04-02", false]]);
    expect(mailsTo("ann")).toHaveLength(1);
  });

  it("counts a first date, and a window narrowing to a day inside it", async () => {
    await runNight(official(null));
    const { id } = await theEvent();
    await follow(users.ann, id);
    await runNight(official("2027-02-05"));
    expect(await visit()).toEqual(["Azure: Date unconfirmed > Feb 5, 2027"]);
    expect(mailsTo("ann")[0].map((change) => [change.kind, change.previousDate, change.date])).toContainEqual([
      "date_changed",
      undefined,
      "Feb 5, 2027",
    ]);

    await prisma.releaseEvent.update({ where: { id }, data: toEventDateColumns(quarter) });
    await runNight(official("2027-02-05"));
    expect(await visit()).toEqual(["Azure: Q1 2027 > Feb 5, 2027"]);
  });

  it("counts for a computed prerelease that moves with its release", async () => {
    await runNight(official("2027-02-05", { code: "OP-77" }));
    const prerelease = await theEvent({ type: "PRERELEASE" });
    expect(prerelease.derivedFromEventId).not.toBeNull();
    await follow(users.ann, prerelease.id);
    await runNight(official("2027-02-12", { code: "OP-77" }));
    expect(await visit()).toEqual(["Azure (Prerelease): Jan 29, 2027 > Feb 5, 2027"]);
  });

  it("is still told when the run fails after moving it", async () => {
    await runNight(official("2027-02-05"));
    await follow(users.ann, (await theEvent()).id);
    const broken = vi.spyOn(ingestRepo, "recordProviderRead").mockRejectedValue(new Error("disk full"));
    await expect(runNight(official("2027-02-12"))).rejects.toThrow("disk full");
    broken.mockRestore();
    expect(await stored()).toEqual([["2027-02-05", "2027-02-12", false]]);
    expect(mailsTo("ann")).toHaveLength(1);
  });
});

describe("who is told, and how", () => {
  it("followers by the channels they switched on, in one message; the banner needs neither; subscribers hear nothing of it", async () => {
    await runNight({ "bandai-official": [{ id: "Azure", date: "2027-02-05" }, { id: "Birch", date: null }] });
    const azure = await theEvent({ dateType: "EXACT" });
    const birch = await theEvent({ dateType: "TBD" });
    for (const user of [users.ann, users.bob, users.free]) for (const event of [azure, birch]) await follow(user, event.id);
    send.email.mockClear();

    // Azure moves and Birch gets its first date, which also changes its status.
    await runNight({ "bandai-official": [{ id: "Azure", date: "2027-02-12" }, { id: "Birch", date: "2027-03-05" }] });

    const [mail, ...more] = mailsTo("ann");
    expect(more).toEqual([]);
    expect(mail.map((change) => `${change.productSetName} ${change.kind}`).sort()).toEqual([
      "Azure date_changed",
      "Birch date_changed",
      "Birch status_changed",
    ]);
    expect(mailsTo("bob")).toEqual([]);
    expect(await stored(users.bob)).toHaveLength(2);
    // Being told about one event is what Premium follows are for.
    expect(mailsTo("free")).toEqual([]);
    expect(await stored(users.free)).toEqual([]);
    expect(mailsTo("sub").flat().map((change) => change.kind)).toEqual(["status_changed"]);
    expect(send.discord).not.toHaveBeenCalled();
  });

  it("Discord follows the same setting", async () => {
    const webhook = "https://discord.com/api/webhooks/1/notice";
    await prisma.user.update({ where: { id: users.bob }, data: { discordAlertsEnabled: true, discordWebhookUrl: webhook } });
    await runNight(official("2027-02-05"));
    await follow(users.bob, (await theEvent()).id);
    await runNight(official("2027-02-12"));
    await prisma.user.update({ where: { id: users.bob }, data: { discordAlertsEnabled: false, discordWebhookUrl: null } });
    expect(send.discord).toHaveBeenCalledTimes(1);
    expect(send.discord).toHaveBeenCalledWith(webhook, [expect.objectContaining({ kind: "date_changed", date: "Feb 12, 2027" })]);
  });

  it("a failing message costs neither the notice nor the run", async () => {
    await runNight(official("2027-02-05"));
    await follow(users.ann, (await theEvent()).id);
    const broken = vi.spyOn(notificationsRepo, "getFollowersForEvents").mockRejectedValue(new Error("down"));
    const runId = await runNight(official("2027-02-12"));
    broken.mockRestore();
    expect((await prisma.scanRun.findUniqueOrThrow({ where: { id: runId } })).status).toBe("SUCCEEDED");
    expect(await stored()).toHaveLength(1);
  });
});

describe("what never creates a notice", () => {
  it("a replay or a retry, though both correct one that is still waiting", async () => {
    await runNight(official("2027-02-05"));
    await follow(users.bob, (await theEvent()).id);
    const runId = await runNight(official("2027-02-12"));
    await follow(users.ann, (await theEvent()).id);
    send.email.mockClear();

    const replayWith = async (date: string) => {
      await prisma.rawPayload.updateMany({
        where: { scanRunId: runId, providerKey: providers[0].key },
        data: packPayloadBody(official(date)["bandai-official"]),
      });
      await replayRun(runId, { now: new Date(clock) });
    };
    await replayWith("2027-02-16");
    expect(await stored(users.ann)).toEqual([]);
    expect(await stored(users.bob)).toEqual([["2027-02-05", "2027-02-16", false]]);
    await replayWith("2027-02-05");
    expect(await stored(users.bob)).toEqual([]);

    const failed = await runNight({ "bandai-official": "DOWN" });
    pages = official("2027-02-09");
    await retryRun(failed, { now: new Date(clock) });
    expect((await theEvent()).dateExact).toEqual(new Date("2027-02-09"));
    expect(await stored(users.ann)).toEqual([]);
    expect(send.email).not.toHaveBeenCalled();

    // Nor does the next live run mistake it for its own.
    await runNight();
    expect(await stored(users.ann)).toEqual([]);
  });

  it("the repair of a wrong cancellation, even with another date", async () => {
    await runNight(official("2027-02-05"));
    const { id } = await theEvent();
    await follow(users.ann, id);
    await prisma.releaseEvent.update({ where: { id }, data: { status: "CANCELLED" } });
    send.email.mockClear();
    await runNight(official("2027-02-12"));
    expect(await theEvent()).toMatchObject({ status: "CONFIRMED", dateExact: new Date("2027-02-12") });
    expect(await stored()).toEqual([]);
    expect(mailsTo("ann")).toEqual([]);
  });

  it("the monthly cleanup, which deletes notices with their event", async () => {
    const ids: string[] = [];
    for (const [name, day] of [["Old", "2026-12-10"], ["Kept", "2027-02-10"]]) {
      const set = await prisma.productSet.create({ data: { tcgProfileInstallId: installId, code: name, name } });
      const event = await prisma.releaseEvent.create({
        data: { productSetId: set.id, type: "SHELF", status: "CONFIRMED", ...toEventDateColumns(exact(day)) },
      });
      ids.push(event.id);
      await follow(users.ann, event.id);
      const dates = { oldDate: { kind: "TBD" }, newDate: { kind: "EXACT", date: `${day}T00:00:00.000Z` } };
      await prisma.dateNotice.create({ data: { userId: users.ann, releaseEventId: event.id, createdAt: new Date(clock), ...dates } });
    }
    clock = Date.parse("2027-02-01T20:30:00.000Z");
    await runNight({ tcgplayer: [{ id: "Other", date: null }] });
    expect(await prisma.releaseEvent.findUnique({ where: { id: ids[0] } })).toBeNull();
    expect(await stored()).toEqual([["TBD", "2027-02-10", false]]);
  });
});

describe("a merge", () => {
  /** Two rows for one product. The older survives and takes the other's better-founded date. */
  async function addTwins() {
    const add = async (code: string, codeIsSynthetic: boolean, date: CandidateDate, status: "RUMORED" | "ANNOUNCED", createdAt: string) => {
      const set = await prisma.productSet.create({
        data: { tcgProfileInstallId: installId, code, codeIsSynthetic, name: "Twin", createdAt: new Date(createdAt) },
      });
      return prisma.releaseEvent.create({ data: { productSetId: set.id, type: "SHELF", status, ...toEventDateColumns(date) } });
    };
    return {
      kept: await add("SYN-T", true, quarter, "RUMORED", "2026-09-01"),
      gone: await add("TWN", false, exact("2027-02-12"), "ANNOUNCED", "2026-10-01"),
    };
  }
  const listed = { tcgplayer: [{ id: "77", name: "Twin", code: "TWN", date: "2027-02-12" }] };

  it("tells whoever saw another date, and nobody who already saw this one", async () => {
    const { kept, gone } = await addTwins();
    await follow(users.ann, kept.id);
    await follow(users.bob, gone.id);
    await runNight(listed);
    expect(await prisma.releaseEvent.findUnique({ where: { id: gone.id } })).toBeNull();
    expect(await visit("ann")).toEqual(["Twin: Q1 2027 > Feb 12, 2027"]);
    expect(await stored(users.bob)).toEqual([]);
    expect(mailsTo("ann")).toHaveLength(1);
    expect(mailsTo("bob")).toEqual([]);
  });

  it("carries unseen notices to the surviving event, one per person", async () => {
    const { kept, gone } = await addTwins();
    const notice = (userId: string, releaseEventId: string, oldDay: string, displayedAt: Date | null = null) =>
      prisma.dateNotice.create({
        data: {
          userId,
          releaseEventId,
          oldDate: { kind: "EXACT", date: `${oldDay}T00:00:00.000Z` },
          newDate: { kind: "EXACT", date: "2027-02-12T00:00:00.000Z" },
          createdAt: new Date(clock),
          displayedAt,
        },
      });
    // Ann follows both, and has seen the surviving event's notice but not the other's.
    for (const event of [kept, gone]) await follow(users.ann, event.id);
    await prisma.releaseEvent.update({ where: { id: kept.id }, data: toEventDateColumns(exact("2027-02-12")) });
    await notice(users.ann, kept.id, "2027-01-08", new Date(clock));
    await notice(users.ann, gone.id, "2027-01-15");
    await follow(users.bob, gone.id);
    await notice(users.bob, gone.id, "2027-01-22");

    await runNight(listed);
    expect(await stored(users.ann)).toEqual([["2027-01-15", "2027-02-12", false]]);
    expect(await stored(users.bob)).toEqual([["2027-01-22", "2027-02-12", false]]);
    signIn("bob");
    expect((await getDateNotices()).map((row) => row.eventId)).toEqual([kept.id]);
  });

  it("leaves links to the event that went working, through a second merge as well", async () => {
    const { kept, gone } = await addTwins();
    await runNight(listed);
    signIn(null);
    expect((await getEventDetail(gone.id))?.id).toBe(kept.id);

    const older = await prisma.productSet.create({
      data: { tcgProfileInstallId: installId, code: "T-WN", name: "Twin One", createdAt: new Date("2026-08-01") },
    });
    const first = await prisma.releaseEvent.create({
      data: { productSetId: older.id, type: "SHELF", status: "RUMORED", ...toEventDateColumns(TBD) },
    });
    await runNight();
    for (const id of [gone.id, kept.id, first.id]) expect((await getEventDetail(id))?.id).toBe(first.id);
    expect(await getEventDetail("never-was")).toBeNull();
  });
});

describe("a source starts stating a prerelease that was computed", () => {
  /** One night of the shelf date, plus the prerelease date if the source gives one. */
  const night = (prerelease?: string) => ({
    "bandai-official": [
      { id: "Azure", code: "OP-77", date: "2027-02-05" },
      ...(prerelease ? [{ id: "Azure", code: "OP-77", date: prerelease, type: "PRERELEASE" as const }] : []),
    ],
  });
  const statedEvent = () => theEvent({ type: "PRERELEASE", derivedFromEventId: null });
  const computedRows = () =>
    prisma.releaseEvent.count({ where: { productSet: { tcgProfileInstallId: installId }, derivedFromEventId: { not: null } } });
  const isFollowing = async (userId: string, releaseEventId: string) =>
    (await prisma.eventFollow.count({ where: { userId, releaseEventId } })) === 1;

  /** The computed prerelease, on Jan 29, followed by Ann. */
  async function followComputed() {
    await runNight(night());
    const computed = await theEvent({ type: "PRERELEASE" });
    await follow(users.ann, computed.id);
    send.email.mockClear();
    return computed;
  }

  it("on another date: followers move to the stated event and are told once", async () => {
    const computed = await followComputed();
    await runNight(night("2027-01-30"));

    const stated = await statedEvent();
    expect(await computedRows()).toBe(0);
    expect(await isFollowing(users.ann, stated.id)).toBe(true);
    expect(mailsTo("ann").map((mail) => mail.map((change) => change.kind))).toEqual([["date_changed"]]);
    // To a subscriber the stated event is simply new.
    expect(mailsTo("sub").flat().map((change) => change.kind)).toEqual(["created"]);
    expect(await visit()).toEqual(["Azure (Prerelease): Jan 29, 2027 > Jan 30, 2027"]);
    signIn(null);
    expect((await getEventDetail(computed.id))?.id).toBe(stated.id);

    await runNight(night("2027-01-30"));
    expect(await visit()).toEqual([]);
    expect(mailsTo("ann")).toHaveLength(1);
  });

  it("on the same date: followers move and are not told", async () => {
    await followComputed();
    await runNight(night("2027-01-29"));
    expect(await isFollowing(users.ann, (await statedEvent()).id)).toBe(true);
    expect(await stored()).toEqual([]);
    expect(mailsTo("ann")).toEqual([]);
  });

  it("carries an unseen notice along, and drops it if the stated date is the one first shown", async () => {
    const computed = await followComputed();
    const notice = (oldDay: string) => ({
      oldDate: { kind: "EXACT", date: `${oldDay}T00:00:00.000Z` },
      newDate: { kind: "EXACT", date: "2027-01-29T00:00:00.000Z" },
      createdAt: new Date(clock),
    });
    await follow(users.bob, computed.id);
    await prisma.dateNotice.create({ data: { userId: users.ann, releaseEventId: computed.id, ...notice("2027-01-22") } });
    await prisma.dateNotice.create({ data: { userId: users.bob, releaseEventId: computed.id, ...notice("2027-01-30") } });
    await runNight(night("2027-01-30"));
    expect(await stored(users.ann)).toEqual([["2027-01-22", "2027-01-30", false]]);
    expect(await stored(users.bob)).toEqual([]);
  });

  it("carries comments, notes, reactions and dismissals, losing none where both events have one", async () => {
    const computed = await followComputed();
    // The stated event is already known, but has no date yet.
    const stated = await prisma.releaseEvent.create({ data: { productSetId: computed.productSetId, type: "PRERELEASE", dateType: "TBD" } });
    const on = (event: { id: string }, user: keyof typeof users) => ({ userId: users[user], releaseEventId: event.id });
    await prisma.userNote.create({ data: { releaseEventId: computed.id, userId: users.ann, content: "See you there" } });
    await prisma.eventPersonalNote.create({ data: { ...on(computed, "ann"), content: "Seat booked" } });
    await prisma.eventPersonalNote.create({ data: { ...on(stated, "ann"), content: "Bring sleeves" } });
    await prisma.eventReaction.create({ data: { ...on(computed, "bob"), emoji: "🔥" } });
    await follow(users.ann, stated.id);
    await prisma.eventDismissal.create({ data: on(computed, "sub") });

    await runNight(night("2027-01-29"));
    const where = { releaseEventId: stated.id };
    expect((await prisma.userNote.findMany({ where })).map((note) => note.content)).toEqual(["See you there"]);
    expect((await prisma.eventPersonalNote.findMany({ where })).map((note) => note.content)).toEqual(["Seat booked\n\nBring sleeves"]);
    expect((await prisma.eventReaction.findMany({ where })).map((reaction) => reaction.userId)).toEqual([users.bob]);
    expect((await prisma.eventDismissal.findMany({ where })).map((row) => row.userId)).toEqual([users.sub]);
    expect(await prisma.eventFollow.count({ where })).toBe(1);
    expect(await computedRows()).toBe(0);
  });

  it("does not hide the stated event from someone who hid the computed one but follows the stated one", async () => {
    const computed = await followComputed();
    const stated = await prisma.releaseEvent.create({
      data: { productSetId: computed.productSetId, type: "PRERELEASE", ...toEventDateColumns(exact("2027-01-29")) },
    });
    for (const userId of [users.sub, users.free]) await prisma.eventDismissal.create({ data: { userId, releaseEventId: computed.id } });
    await follow(users.free, stated.id);
    await replaceComputedPrerelease(computed.id, stated.id, new Date(clock));
    const hidden = await prisma.eventDismissal.findMany({ where: { releaseEventId: stated.id } });
    expect(hidden.map((row) => row.userId)).toEqual([users.sub]);
  });

  it("moves everything or nothing: after a failure the follow is still there, and the next run finishes", async () => {
    const computed = await followComputed();
    const create = `CREATE TRIGGER "notice_test_block" BEFORE INSERT ON "MergedEvent" BEGIN SELECT RAISE(ABORT, 'blocked'); END`;
    await prisma.$executeRawUnsafe(create);
    try {
      await runNight(night("2027-01-30"));
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER "notice_test_block"`);
    }
    expect(await isFollowing(users.ann, computed.id)).toBe(true);
    expect(await stored()).toEqual([]);

    await runNight();
    expect(await isFollowing(users.ann, (await statedEvent()).id)).toBe(true);
    expect(await stored()).toEqual([["2027-01-29", "2027-01-30", false]]);
  });

  it("frees followers left on a hidden one by an earlier version, without telling them of old changes", async () => {
    const computed = await followComputed();
    await prisma.releaseEvent.update({ where: { id: computed.id }, data: { archivedAt: new Date(clock) } });
    await prisma.releaseEvent.create({
      data: { productSetId: computed.productSetId, type: "PRERELEASE", status: "ANNOUNCED", ...toEventDateColumns(exact("2027-01-30")) },
    });
    await runNight();
    expect(await isFollowing(users.ann, (await statedEvent()).id)).toBe(true);
    expect(await computedRows()).toBe(0);
    expect(await stored()).toEqual([]);
    expect(mailsTo("ann")).toEqual([]);

    // A change from then on is news again.
    await runNight(night("2027-01-28"));
    expect(await stored()).toEqual([["2027-01-30", "2027-01-28", false]]);
  });

  it("but tells whoever follows one that was hidden for another reason, if it is replaced tonight", async () => {
    const computed = await followComputed();
    // Its release lost its date, so the prerelease was taken off.
    await prisma.releaseEvent.updateMany({ where: { id: computed.derivedFromEventId! }, data: { ...toEventDateColumns(TBD), status: "RUMORED" } });
    await prisma.releaseEvent.update({ where: { id: computed.id }, data: { archivedAt: new Date(clock) } });
    await runNight(night("2027-01-30"));
    expect(await visit()).toEqual(["Azure (Prerelease): Jan 29, 2027 > Jan 30, 2027"]);
  });

  it("in a replay or a retry: followers move without being told, then or by the next run", async () => {
    await followComputed();
    const runId = await runNight(night());
    await prisma.rawPayload.updateMany({
      where: { scanRunId: runId, providerKey: providers[0].key },
      data: packPayloadBody(night("2027-01-30")["bandai-official"]),
    });
    await replayRun(runId, { now: new Date(clock) });
    expect(await isFollowing(users.ann, (await statedEvent()).id)).toBe(true);
    await runNight();
    expect(await stored()).toEqual([]);

    await clearRuns();
    await followComputed();
    const failed = await runNight({ "bandai-official": "DOWN" });
    pages = night("2027-01-30");
    await retryRun(failed, { now: new Date(clock) });
    expect(await isFollowing(users.ann, (await statedEvent()).id)).toBe(true);
    await runNight();
    expect(await stored()).toEqual([]);
    expect(mailsTo("ann")).toEqual([]);
  });

  it("while repairing the stated event's wrong cancellation: followers move without being told", async () => {
    const computed = await followComputed();
    await prisma.releaseEvent.create({
      data: { productSetId: computed.productSetId, type: "PRERELEASE", status: "CANCELLED", ...toEventDateColumns(exact("2027-01-20")) },
    });
    await runNight(night("2027-01-30"));
    const stated = await statedEvent();
    expect(stated.status).not.toBe("CANCELLED");
    expect(await isFollowing(users.ann, stated.id)).toBe(true);
    expect(await stored()).toEqual([]);
    expect(mailsTo("ann")).toEqual([]);
  });
});

describe("a computed prerelease takes the place of a stated one without a date", () => {
  /** The release, dated or not, and its prerelease as the source lists it. */
  const night = (shelf: string | null, prerelease: string | null = null) => ({
    "bandai-official": [
      { id: "Azure", code: "OP-77", date: shelf },
      { id: "Azure", code: "OP-77", date: prerelease, type: "PRERELEASE" as const },
    ],
  });
  const undatedEvent = () => theEvent({ type: "PRERELEASE", derivedFromEventId: null });
  const computedEvent = () => theEvent({ type: "PRERELEASE", derivedFromEventId: { not: null }, archivedAt: null });
  const shownPrereleases = async () =>
    (await getFilteredEvents({ installIds: [installId], types: ["PRERELEASE"] })).map(
      (event) => event.dateExact?.toISOString().slice(0, 10) ?? "undated",
    );
  const followed = async (userId = users.ann) =>
    (await prisma.eventFollow.findMany({ where: { userId } })).map((row) => row.releaseEventId);

  /** The undated stated prerelease, followed by Ann, while the release has no date either. */
  async function followUndated() {
    await runNight(night(null));
    const undated = await undatedEvent();
    expect(undated.dateType).toBe("TBD");
    await follow(users.ann, undated.id);
    send.email.mockClear();
    return undated;
  }

  it("is told once, as a first date, and stays quiet while the source still lists it undated", async () => {
    const undated = await followUndated();
    await runNight(night("2027-02-05"));
    const computed = await computedEvent();
    expect(await shownPrereleases()).toEqual(["2027-01-29"]);
    expect(await followed()).toEqual([computed.id]);
    expect(await stored()).toEqual([["TBD", "2027-01-29", false]]);
    expect(mailsTo("ann").map((mail) => mail.map((change) => change.kind))).toEqual([["date_changed"]]);
    expect(await visit()).toEqual(["Azure (Prerelease): Date unconfirmed > Jan 29, 2027"]);
    signIn(null);
    expect((await getEventDetail(undated.id))?.id).toBe(computed.id);

    send.email.mockClear();
    for (const tonight of [night("2027-02-05"), {}, night("2027-02-05"), { "bandai-official": "DOWN" as const }]) await runNight(tonight);
    expect(await shownPrereleases()).toEqual(["2027-01-29"]);
    expect((await undatedEvent()).id).toBe(undated.id);
    expect((await computedEvent()).id).toBe(computed.id);
    expect(await followed()).toEqual([computed.id]);
    expect(await visit()).toEqual([]);
    expect(send.email).not.toHaveBeenCalled();
  });

  it.each([
    ["the same date", "2027-01-29", []],
    ["a date near it", "2027-01-30", ["Azure (Prerelease): Jan 29, 2027 > Jan 30, 2027"]],
    ["a date far from it", "2027-01-13", ["Azure (Prerelease): Jan 29, 2027 > Jan 13, 2027"]],
  ])("when the source later states %s, followers go back to it", async (_, day, said) => {
    const undated = await followUndated();
    await runNight(night("2027-02-05"));
    await visit();
    for (let i = 0; i < 2; i++) await runNight(night("2027-02-05", day));
    expect(await shownPrereleases()).toEqual([day]);
    expect(await followed()).toEqual([undated.id]);
    expect(await visit()).toEqual(said);
    await runNight();
    expect(await visit()).toEqual([]);
  });

  it("carries everything across, joining what someone has on both, and nothing twice", async () => {
    const undated = await followUndated();
    const on = (user: keyof typeof users) => ({ userId: users[user], releaseEventId: undated.id });
    await prisma.userNote.create({ data: { ...on("ann"), content: "See you there" } });
    await prisma.eventPersonalNote.create({ data: { ...on("ann"), content: "Seat booked" } });
    await prisma.eventReaction.create({ data: { ...on("bob"), emoji: "🔥" } });
    await prisma.eventDismissal.create({ data: on("sub") });
    await runNight(night("2027-02-05"));

    const computed = await computedEvent();
    const attached = async (releaseEventId: string) => {
      const where = { releaseEventId };
      return {
        comments: (await prisma.userNote.findMany({ where })).map((row) => row.content),
        notes: (await prisma.eventPersonalNote.findMany({ where })).map((row) => row.content),
        reactions: (await prisma.eventReaction.findMany({ where })).map((row) => row.emoji),
        hiddenBy: (await prisma.eventDismissal.findMany({ where })).map((row) => row.userId),
        follows: await prisma.eventFollow.count({ where }),
      };
    };
    const all = { comments: ["See you there"], notes: ["Seat booked"], reactions: ["🔥"], hiddenBy: [users.sub], follows: 1 };
    expect(await attached(computed.id)).toEqual(all);
    expect(await attached(undated.id)).toEqual({ comments: [], notes: [], reactions: [], hiddenBy: [], follows: 0 });

    // Added to the hidden one through an old page: joined once, not every night.
    await follow(users.ann, undated.id);
    await prisma.eventPersonalNote.create({ data: { ...on("ann"), content: "Bring sleeves" } });
    for (let i = 0; i < 3; i++) await runNight(night("2027-02-05"));
    expect(await attached(computed.id)).toEqual({ ...all, notes: ["Seat booked\n\nBring sleeves"] });

    // And back again when the source states its date.
    await runNight(night("2027-02-05", "2027-01-29"));
    expect(await attached(undated.id)).toEqual({ ...all, notes: ["Seat booked\n\nBring sleeves"] });
  });

  it("goes back to undated, and says so, if the computed date is retracted", async () => {
    const undated = await followUndated();
    await runNight(night("2027-02-05"));
    await visit();
    const { derivedFromEventId } = await computedEvent();
    await prisma.releaseEvent.update({ where: { id: derivedFromEventId! }, data: { status: "RUMORED", ...toEventDateColumns(TBD) } });
    await runNight(night(null));
    expect(await shownPrereleases()).toEqual(["undated"]);
    expect(await followed()).toEqual([undated.id]);
    expect(await visit()).toEqual(["Azure (Prerelease): Jan 29, 2027 > Date unconfirmed"]);
  });

  it("moves followers an earlier version left behind without telling them", async () => {
    const undated = await followUndated();
    await runNight(night("2027-02-05"));
    await prisma.eventFollow.updateMany({ where: { userId: users.ann }, data: { releaseEventId: undated.id } });
    await prisma.dateNotice.deleteMany({ where: { userId: users.ann } });
    send.email.mockClear();
    await runNight(night("2027-02-05"));
    expect(await followed()).toEqual([(await computedEvent()).id]);
    expect(await stored()).toEqual([]);
    expect(mailsTo("ann")).toEqual([]);
  });

  it("does both or neither: after a failure the undated one is still shown and followed, and the next run tells", async () => {
    const undated = await followUndated();
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER "notice_test_block" BEFORE UPDATE ON "EventFollow" BEGIN SELECT RAISE(ABORT, 'blocked'); END`,
    );
    try {
      await runNight(night("2027-02-05"));
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER "notice_test_block"`);
    }
    expect(await shownPrereleases()).toEqual(["undated"]);
    expect(await followed()).toEqual([undated.id]);
    await runNight();
    expect(await stored()).toEqual([["TBD", "2027-01-29", false]]);
  });

  it("in a replay or a retry: followers move without being told, then or by the next run", async () => {
    await followUndated();
    const runId = await runNight(night(null));
    await prisma.rawPayload.updateMany({
      where: { scanRunId: runId, providerKey: providers[0].key },
      data: packPayloadBody(night("2027-02-05")["bandai-official"]),
    });
    await replayRun(runId, { now: new Date(clock) });
    expect(await followed()).toEqual([(await computedEvent()).id]);
    await runNight();
    expect(await stored()).toEqual([]);

    await clearRuns();
    await followUndated();
    const failed = await runNight({ "bandai-official": "DOWN" });
    pages = night("2027-02-05");
    await retryRun(failed, { now: new Date(clock) });
    expect(await followed()).toEqual([(await computedEvent()).id]);
    await runNight();
    expect(await stored()).toEqual([]);
    expect(mailsTo("ann")).toEqual([]);
  });

  it("while repairing a wrong cancellation of the undated one: followers move without being told", async () => {
    const undated = await followUndated();
    await prisma.releaseEvent.update({ where: { id: undated.id }, data: { status: "CANCELLED" } });
    await runNight(night("2027-02-05"));
    expect(await followed()).toEqual([(await computedEvent()).id]);
    expect(await stored()).toEqual([]);
    expect(mailsTo("ann")).toEqual([]);
  });
});

describe("the banner's data", () => {
  async function addNotice(user: keyof typeof users = "ann") {
    await runNight(official("2027-02-05"));
    const event = await theEvent();
    await follow(users[user], event.id);
    await runNight(official("2027-02-12"));
    return event;
  }

  it("is private to the signed-in follower, and reading it does not use it up", async () => {
    const event = await addNotice();
    signIn(null);
    await expect(getDateNotices()).rejects.toThrow();
    await expect(markDateNoticesDisplayed([])).rejects.toThrow();
    signIn("bob");
    expect(await getDateNotices()).toEqual([]);

    signIn("ann");
    const [notice] = await getDateNotices();
    expect(notice).toMatchObject({ eventId: event.id, title: "Azure", oldDate: "Feb 5, 2027", newDate: "Feb 12, 2027" });
    expect(await getDateNotices()).toHaveLength(1);

    // Someone else can't mark it as shown.
    signIn("bob");
    await markDateNoticesDisplayed([{ id: notice.id, updatedAt: notice.updatedAt }]);
    expect(await stored()).toEqual([["2027-02-05", "2027-02-12", false]]);
  });

  it("still shows a move that arrived while an earlier one was on screen", async () => {
    await addNotice();
    signIn("ann");
    const [seen] = await getDateNotices();
    await runNight(official("2027-02-16"));
    await markDateNoticesDisplayed([{ id: seen.id, updatedAt: seen.updatedAt }]);
    expect(await visit()).toEqual(["Azure: Feb 5, 2027 > Feb 16, 2027"]);
  });

  it("leaves out hidden events, and drops the notice when the event is unfollowed or the account erased", async () => {
    const { id } = await addNotice();
    signIn("ann");
    await prisma.releaseEvent.update({ where: { id }, data: { archivedAt: new Date() } });
    expect(await getDateNotices()).toEqual([]);
    await prisma.releaseEvent.update({ where: { id }, data: { archivedAt: null } });
    expect(await getDateNotices()).toHaveLength(1);
    await unfollowEvent(id);
    expect(await stored()).toEqual([]);

    const leaver = await prisma.user.create({ data: { email: `leaver-${SUFFIX}@example.com` } });
    const dates = { oldDate: { kind: "TBD" }, newDate: { kind: "TBD" } };
    await prisma.dateNotice.create({ data: { userId: leaver.id, releaseEventId: id, createdAt: new Date(), ...dates } });
    await prisma.user.delete({ where: { id: leaver.id } });
    expect(await prisma.dateNotice.count({ where: { userId: leaver.id } })).toBe(0);
  });
});
