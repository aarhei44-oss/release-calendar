import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getServerSession } from "next-auth";
import { getDateNotices, getEventDetail, markDateNoticesDisplayed, unfollowEvent } from "@/app/calendar/actions";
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
