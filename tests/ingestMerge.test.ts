import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as cleanupRepo from "@/data/ingest/cleanupRepo";
import { getMergedProductSlug, getProductSetByGameAndSlug } from "@/data/calendar/calendarRepo";
import * as ingestRepo from "@/data/ingest/ingestRepo";
import * as mergeRepo from "@/data/ingest/mergeRepo";
import type { MergeEvent } from "@/data/ingest/mergeRepo";
import { runAdminAlertPass } from "@/lib/ingest/alerts";
import { findDistinguishingSource, findMergeMatches, planMerge, type MergeContext } from "@/lib/ingest/merge";
import { decodePayloadBody } from "@/lib/ingest/normalize";
import { packPayloadBody, runStagesFromPayloads } from "@/lib/ingest/orchestrate";
import { registerProvider, unregisterProvider } from "@/lib/ingest/providers/registry";
import type { Provider } from "@/lib/ingest/providers/types";
import { toEventDateColumns, type Candidate, type CandidateDate } from "@/lib/ingest/types";
import { prisma } from "@/lib/prisma";

const dispatchAdminAlarm = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@/lib/notifications/dispatch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/notifications/dispatch")>()),
  dispatchAdminAlarm,
}));

/**
 * Merging duplicate products: what counts as proof, what stops it, and that
 * nothing attached to either product is lost. The last part runs whole nights.
 */

const SUFFIX = crypto.randomUUID().slice(0, 8);
const GAME = `merge-test-${SUFFIX}`;
const NOW = new Date("2026-12-20T20:30:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const exact = (day: string): CandidateDate => ({ kind: "EXACT", date: new Date(`${day}T00:00:00.000Z`) });
const TBD: CandidateDate = { kind: "TBD" };

function candidate(origin: string, id: string, overrides: Partial<Candidate> = {}): Candidate {
  return {
    origin,
    game: GAME,
    externalIds: { [origin]: id },
    name: id,
    code: null,
    date: exact("2027-02-05"),
    region: "GLOBAL",
    type: "SHELF",
    url: "https://merge.example/",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------

describe("what proves two products are one", () => {
  const real = (id: string, name: string, code: string) => ({ id, name, code });
  const invented = (id: string, name: string) => ({ id, name, code: `SYN-${id}`, codeIsSynthetic: true });
  const pin = (origin: string, externalId: string, productSetId: string) => ({ origin, externalId, productSetId });
  const find = (context: Partial<MergeContext>, candidates: Candidate[] = []) =>
    findMergeMatches({ sets: [], identities: [], ...context }, candidates);

  it("identical names when one code is invented; the older product survives", () => {
    const sets = [invented("old", "Nauctis: The Sunken Realm"), real("new", "NAUCTIS – The Sunken Realm", "NAU")];
    expect(find({ sets })).toMatchObject([{ survivorId: "old", duplicateId: "new" }]);
    expect(find({ sets: [...sets].reverse() })).toMatchObject([{ survivorId: "new", duplicateId: "old" }]);
  });

  it("not similar names, nor names that differ in brackets", () => {
    for (const other of ["Nauctis: The Sunken Realm Commander", "Nauctis: The Sunken Realm (Promo)", "Nauctis"]) {
      expect(find({ sets: [invented("a", "Nauctis: The Sunken Realm"), real("b", other, "NAC")] })).toEqual([]);
    }
  });

  it("not identical names when both codes are real, both are invented, or the name is a placeholder", () => {
    expect(find({ sets: [real("a", "ARKNIGHTS", "UE31BT"), real("b", "ARKNIGHTS", "UE31ST")] })).toEqual([]);
    expect(find({ sets: [invented("a", "ARKNIGHTS"), invented("b", "ARKNIGHTS")] })).toEqual([]);
    expect(find({ sets: [invented("a", "Unnamed set"), real("b", "Unnamed set", "UNS")] })).toEqual([]);
    // Which of the two would the invented one be?
    expect(
      find({ sets: [invented("a", "ARKNIGHTS"), real("b", "ARKNIGHTS", "UE31BT"), real("c", "ARKNIGHTS", "UE31ST")] }),
    ).toEqual([]);
  });

  it("the same real code, however it is written", () => {
    expect(find({ sets: [real("a", "Royal Blood", "OP-13"), real("b", "Something Else", "OP13")] })).toHaveLength(1);
  });

  it("not a code one source gives to several products", () => {
    const candidates = [candidate("tcgplayer", "1", { name: "X", code: "PR" }), candidate("tcgplayer", "2", { name: "Y", code: "PR" })];
    expect(find({ sets: [real("a", "X", "PR"), real("b", "Y", "P-R")] }, candidates)).toEqual([]);
  });

  it("the real code of a product stored under an invented one, given by a source that knows it by id", () => {
    const context = {
      sets: [invented("a", "Working Title"), real("b", "Final Title", "FIN")],
      identities: [pin("wikipedia", "row", "a")],
    };
    expect(find(context, [candidate("wikipedia", "row", { code: "FIN" })])).toMatchObject([{ survivorId: "a", duplicateId: "b" }]);
    // Known only by its name, it proves nothing.
    expect(find(context, [candidate("wikipedia", "other", { name: "Working Title", code: "FIN" })])).toEqual([]);
  });

  it("one listing whose ids point to both", () => {
    const context = {
      sets: [real("a", "X", "AAA"), real("b", "Y", "BBB")],
      identities: [pin("scryfall", "s", "a"), pin("tcgplayer", "t", "b")],
    };
    expect(find(context, [candidate("scryfall", "s", { externalIds: { scryfall: "s", tcgplayer: "t" } })])).toHaveLength(1);
    expect(find(context, [candidate("scryfall", "s"), candidate("tcgplayer", "t")])).toEqual([]);
    // An id of a product that isn't live, such as a hidden one, points nowhere.
    expect(
      find({ ...context, sets: context.sets.slice(0, 1) }, [candidate("scryfall", "s", { externalIds: { scryfall: "s", tcgplayer: "t" } })]),
    ).toEqual([]);
  });

  describe("unless a source treats them as two", () => {
    const pair = { survivorId: "a", duplicateId: "b" };
    const sets = [invented("a", "Twin"), real("b", "Twin", "TWN")];

    it("by listing both in tonight's page", () => {
      const context = { sets, identities: [pin("wikipedia", "Twin", "a"), pin("wikipedia", "TWN", "b")] };
      const rows = [candidate("wikipedia", "Twin"), candidate("wikipedia", "TWN")];
      expect(findDistinguishingSource(pair, context, rows)).toBe("wikipedia");
      // A row whose id changed from the name to the code is one listing.
      expect(findDistinguishingSource(pair, context, rows.slice(1))).toBeNull();
      // One product, listed per region.
      expect(findDistinguishingSource(pair, context, [rows[0], { ...rows[1], region: "JP" }])).toBeNull();
    });

    it("by having given them two permanent ids", () => {
      const identities = [pin("tcgplayer", "1", "a"), pin("tcgplayer", "2", "b")];
      expect(findDistinguishingSource(pair, { sets, identities }, [])).toBe("tcgplayer");
      expect(findDistinguishingSource(pair, { sets, identities: identities.slice(0, 1) }, [])).toBeNull();
    });
  });
});

// ---------------------------------------------------------------------------

function event(id: string, overrides: Partial<MergeEvent> & { date?: CandidateDate } = {}): MergeEvent {
  const { date = exact("2027-02-05"), ...rest } = overrides;
  return {
    id,
    type: "SHELF",
    region: "GLOBAL",
    status: "CONFIRMED",
    confidence: 0.5,
    isManualOverride: false,
    archivedAt: null,
    derivedFromEventId: null,
    derivedSlot: null,
    ...toEventDateColumns(date),
    ...rest,
  };
}

describe("planMerge", () => {
  it("pairs events of the same kind and region, and moves the rest", () => {
    const plan = planMerge([event("a")], [event("b"), event("jp", { region: "JP" }), event("hidden", { archivedAt: NOW })]);
    expect(plan).toEqual({
      pairs: [{ keepId: "a", dropId: "b", takeState: false }],
      moves: [{ eventId: "jp" }, { eventId: "hidden" }],
    });
  });

  it("keeps the better-founded date: pinned, then status, then dated, then confidence", () => {
    const takes = (a: Partial<MergeEvent> & { date?: CandidateDate }, b: Partial<MergeEvent> & { date?: CandidateDate }) =>
      planMerge([event("a", a)], [event("b", b)]).pairs[0].takeState;
    expect(takes({ status: "RUMORED" }, { status: "ANNOUNCED" })).toBe(true);
    expect(takes({ status: "RUMORED", isManualOverride: true }, { status: "CONFIRMED" })).toBe(false);
    expect(takes({ date: TBD }, {})).toBe(true);
    expect(takes({}, { confidence: 0.9 })).toBe(true);
    expect(takes({}, {})).toBe(false);
  });

  const computed = (id: string, anchor: string, overrides: Partial<MergeEvent> = {}) =>
    event(id, { type: "PRERELEASE", derivedFromEventId: anchor, derivedSlot: "friday-1", date: exact("2027-01-29"), ...overrides });
  const stated = (id: string) => event(id, { type: "PRERELEASE", date: exact("2027-01-29") });

  it("ties computed prereleases to the shelf event that stays", () => {
    expect(planMerge([event("a")], [event("b"), computed("pre", "b")]).moves).toEqual([{ eventId: "pre", derivedFromEventId: "a" }]);
    expect(planMerge([event("a"), computed("own", "a", { archivedAt: NOW })], [event("b"), computed("pre", "b")]).pairs).toContainEqual({
      keepId: "own",
      dropId: "pre",
      takeState: true,
    });
    // A shelf event that moves keeps its own.
    expect(planMerge([], [event("b"), computed("pre", "b")]).moves).toEqual([
      { eventId: "b" },
      { eventId: "pre", derivedFromEventId: "b" },
    ]);
  });

  it("folds a computed prerelease into the stated one, whichever product has it", () => {
    expect(planMerge([event("a"), stated("s")], [event("b"), computed("pre", "b")]).pairs).toContainEqual({
      keepId: "s",
      dropId: "pre",
      takeState: false,
    });
    const other = planMerge([event("a"), computed("pre", "a")], [event("b"), stated("s")]);
    expect(other.pairs).toContainEqual({ keepId: "s", dropId: "pre", takeState: false });
    expect(other.moves).toEqual([{ eventId: "s" }]);
  });
});

// ---------------------------------------------------------------------------

let installId: string;
let clock = NOW.getTime();
let users: string[];
type Row = Partial<Omit<Candidate, "date">> & { id: string; date: string | null };

function makeProvider(origin: string, tier: Provider["tier"]): Provider {
  return {
    key: `merge-${origin}-${SUFFIX}`,
    origin,
    tier,
    games: [GAME],
    async fetch() {
      throw new Error("no network in this test");
    },
    parse: (payload) =>
      (decodePayloadBody(payload) as Row[]).map(({ id, date, ...row }) =>
        candidate(origin, id, { ...row, date: date ? exact(date) : TBD }),
      ),
  };
}
const providers = {
  wikipedia: makeProvider("wikipedia", "COMMUNITY"),
  tcgplayer: makeProvider("tcgplayer", "RETAILER"),
  scryfall: makeProvider("scryfall", "COMMUNITY"),
};

/** One night: a provider not named here has an unchanged page. */
async function runNight(pages: Partial<Record<keyof typeof providers, Row[]>> = {}) {
  clock += DAY;
  const now = new Date(clock);
  const run = await prisma.scanRun.create({
    data: { scopeType: "INSTALL", scopeId: installId, trigger: "SCHEDULED", status: "SUCCEEDED", startedAt: now, createdAt: now },
  });
  for (const [origin, rows] of Object.entries(pages)) {
    const provider = providers[origin as keyof typeof providers];
    await prisma.rawPayload.create({
      data: { scanRunId: run.id, providerKey: provider.key, fetchedAt: now, ...packPayloadBody(rows) },
    });
    await prisma.providerRun.create({ data: { scanRunId: run.id, providerKey: provider.key, status: "OK", startedAt: now } });
  }
  const result = await runStagesFromPayloads({ scanRunId: run.id, now, installs: [{ id: installId, package: { slug: GAME } }] });
  return { ...result, now, runId: run.id };
}

/** A product as earlier runs left it, before invented codes stopped blocking matches. */
async function addProduct(params: {
  name: string;
  code: string;
  slug: string;
  synthetic?: boolean;
  pins?: [string, string][];
  createdAt: string;
}) {
  return prisma.productSet.create({
    data: {
      tcgProfileInstallId: installId,
      name: params.name,
      code: params.code,
      slug: params.slug,
      codeIsSynthetic: params.synthetic ?? false,
      createdAt: new Date(params.createdAt),
      identities: { create: (params.pins ?? []).map(([origin, externalId]) => ({ origin, externalId })) },
    },
  });
}

async function addEvent(productSetId: string, date: CandidateDate, data: Record<string, unknown> = {}) {
  return prisma.releaseEvent.create({
    data: { productSetId, type: "SHELF", status: "ANNOUNCED", ...toEventDateColumns(date), ...data },
  });
}

async function addClaim(releaseEventId: string, origin: string, scanRunId: string, date = "2027-02-05") {
  return prisma.sourceClaim.create({
    data: {
      releaseEventId,
      origin,
      scanRunId,
      tier: "COMMUNITY",
      disposition: "SUPPORTS",
      confidenceWeight: 0.8,
      url: "https://merge.example/",
      dateExact: new Date(date),
      lastVerifiedAt: new Date("2026-12-01"),
    },
  });
}

/** Two rows for one product, the way production had them: a wiki's with an invented code, then a shop's with the real one. */
async function addTwins(name = "Into the Inkdark") {
  const old = await addProduct({ name, code: "SYN-1", slug: "inkdark", synthetic: true, pins: [["wikipedia", name]], createdAt: "2026-09-05" });
  const dup = await addProduct({ name, code: "15", slug: "inkdark-15", pins: [["tcgplayer", "24890"]], createdAt: "2026-09-23" });
  const oldEvent = await addEvent(old.id, exact("2027-01-01"), { status: "RUMORED" });
  const dupEvent = await addEvent(dup.id, exact("2027-02-12"));
  return { old, dup, oldEvent, dupEvent };
}

beforeAll(async () => {
  const pkg = await prisma.tcgProfilePackage.create({
    data: { slug: GAME, name: "Merge Test", version: "1.0.0", discoveryConfig: {}, sourceConfigs: {} },
  });
  installId = (await prisma.tcgProfileInstall.create({ data: { packageId: pkg.id, installedVersion: "1.0.0", enabled: true } })).id;
  users = [];
  for (let i = 0; i < 3; i++) users.push((await prisma.user.create({ data: { email: `merge-${i}-${SUFFIX}@example.com` } })).id);
  for (const provider of Object.values(providers)) registerProvider(provider);
});

beforeEach(async () => {
  const keys = { providerKey: { in: Object.values(providers).map((provider) => provider.key) } };
  await prisma.productSet.deleteMany({ where: { tcgProfileInstallId: installId } });
  await prisma.providerRead.deleteMany({ where: keys });
  await prisma.rawPayload.deleteMany({ where: keys });
  await prisma.deletedRelease.deleteMany();
  dispatchAdminAlarm.mockClear();
});

afterAll(async () => {
  for (const provider of Object.values(providers)) unregisterProvider(provider.key);
  await prisma.deletedRelease.deleteMany();
  // Its nights run past today. Left behind, they would stay the "latest run" for
  // every test file after this one.
  await prisma.scanRun.deleteMany({ where: { scopeId: installId } });
  await prisma.tcgProfileInstall.update({ where: { id: installId }, data: { enabled: false } });
  await prisma.$disconnect();
});

const wikiRow = (overrides: Partial<Row> = {}): Row => ({ id: "Into the Inkdark", date: "2027-02-12", ...overrides });
const shopRow = (overrides: Partial<Row> = {}): Row => ({ id: "24890", name: "Into the Inkdark", code: "15", date: "2027-02-12", ...overrides });

describe("a merge, through a whole night", () => {
  it("leaves one product with the older address, the real code, every id and the better date", async () => {
    const { old, dup, oldEvent } = await addTwins();
    await prisma.productSet.update({ where: { id: dup.id }, data: { description: "A set.", imageUrl: "https://x.example/i.png", imageKind: "ART" } });
    const night = await runNight({ wikipedia: [wikiRow()], tcgplayer: [shopRow()] });
    expect(night).toMatchObject({ productSetsMerged: 1, productSetsCreated: 0, errors: 0 });

    const sets = await prisma.productSet.findMany({ where: { tcgProfileInstallId: installId }, include: { identities: true, releaseEvents: true } });
    expect(sets).toHaveLength(1);
    expect(sets[0]).toMatchObject({ id: old.id, code: "15", codeIsSynthetic: false, slug: "inkdark", description: "A set.", imageKind: "ART" });
    expect(sets[0].identities.map((row) => row.origin).sort()).toEqual(["tcgplayer", "wikipedia"]);
    // Shown at once: not a 42-day move that has to wait three days.
    expect(sets[0].releaseEvents).toMatchObject([{ id: oldEvent.id, dateExact: new Date("2027-02-12"), status: "CONFIRMED" }]);
    // Nothing happened that a follower should be mailed about as a new release.
    expect(night.diffChanges).toMatchObject([{ releaseEventId: oldEvent.id, before: { date: "2027-02-12T00:00:00.000Z" } }]);

    expect((await runNight()).productSetsMerged).toBe(0);
  });

  it("redirects the old address, through a second merge as well, and never gives it to another product", async () => {
    const { old, dup } = await addTwins();
    await runNight({ wikipedia: [wikiRow()] });
    expect(await getProductSetByGameAndSlug(GAME, "inkdark-15")).toBeNull();
    expect(await getMergedProductSlug(GAME, "inkdark-15")).toBe("inkdark");
    expect(await getMergedProductSlug(GAME, "never-was")).toBeNull();
    expect(dup.id).not.toBe(old.id);

    const older = await addProduct({ name: "Inkdark", code: "1 5", slug: "first", createdAt: "2026-08-01" });
    await runNight();
    expect(await prisma.productSet.findMany({ where: { tcgProfileInstallId: installId }, select: { id: true } })).toEqual([{ id: older.id }]);
    expect(await getMergedProductSlug(GAME, "inkdark-15")).toBe("first");
    expect(await getMergedProductSlug(GAME, "inkdark")).toBe("first");

    const fresh = await ingestRepo.createProductSet({ tcgProfileInstallId: installId, code: "ZZ", name: "Inkdark" });
    expect(fresh.slug).toBe("inkdark-zz");
  });

  it("keeps both products' standing claims", async () => {
    const { oldEvent, dupEvent } = await addTwins();
    // Both read last night, by code that did not merge.
    const find = vi.spyOn(mergeRepo, "findOriginListingBoth").mockResolvedValue("test");
    await runNight({ wikipedia: [wikiRow()], tcgplayer: [shopRow()] });
    find.mockRestore();
    expect(await prisma.sourceClaim.count({ where: { releaseEventId: dupEvent.id } })).toBe(1);

    // Tonight neither page changed, so what they said must still stand.
    const night = await runNight();
    expect(night).toMatchObject({ productSetsMerged: 1, claimsWritten: 0 });
    const claims = await prisma.sourceClaim.findMany({ where: { releaseEventId: oldEvent.id }, orderBy: { origin: "asc" } });
    expect(claims.map((claim) => claim.origin)).toEqual(["tcgplayer", "wikipedia"]);
    expect(night.diffChanges).toMatchObject([{ rule: "G2", reason: "INDEPENDENT_AGREEMENT", statusAfter: "CONFIRMED" }]);
  });

  it("tells admins once, with the evidence", async () => {
    await addTwins();
    const { now, diffChanges } = await runNight({ wikipedia: [wikiRow()] });
    await prisma.providerAlarm.deleteMany();
    const alert = await runAdminAlertPass({ now, changes: diffChanges });
    expect(alert?.body).toContain(
      "Duplicate products merged (1):\n- Into the Inkdark (Merge Test): identical names; one code was invented, the other is 15.",
    );
    expect((await runAdminAlertPass({ now, changes: [] }))?.body ?? "").not.toContain("Duplicate products");
  });

  it("does not happen if a source ever listed both in one run", async () => {
    const { oldEvent, dupEvent } = await addTwins();
    await addClaim(oldEvent.id, "wikipedia", "some-old-run");
    await addClaim(dupEvent.id, "wikipedia", "some-old-run");
    expect(await runNight({ wikipedia: [wikiRow()] })).toMatchObject({ productSetsMerged: 0, errors: 0 });
    expect(await prisma.productSet.count({ where: { tcgProfileInstallId: installId } })).toBe(2);
  });

  it("leaves both products untouched if it fails, and does not stop the run", async () => {
    const { oldEvent, dupEvent } = await addTwins();
    await prisma.eventFollow.create({ data: { userId: users[0], releaseEventId: dupEvent.id } });
    // Fails on the last step, after everything has been moved.
    const remember = vi.spyOn(cleanupRepo, "rememberForAllPins").mockRejectedValue(new Error("disk full"));
    const night = await runNight({ wikipedia: [wikiRow()] });
    remember.mockRestore();
    expect(night).toMatchObject({ productSetsMerged: 0, errors: 1, candidates: 1 });
    expect(await prisma.eventFollow.count({ where: { releaseEventId: dupEvent.id } })).toBe(1);
    expect(await prisma.productMerge.count({ where: { tcgProfileInstallId: installId } })).toBe(0);

    expect((await runNight()).productSetsMerged).toBe(1);
    expect(await prisma.eventFollow.count({ where: { releaseEventId: oldEvent.id } })).toBe(1);
  });
});

describe("what people attached", () => {
  it("moves to the surviving event, and nobody ends up with two of anything", async () => {
    const { oldEvent, dupEvent } = await addTwins();
    const [ann, bob, cat] = users;
    const on = (userId: string, releaseEventId: string) => ({ userId, releaseEventId });
    for (const user of [ann, bob]) await prisma.eventFollow.create({ data: on(user, dupEvent.id) });
    await prisma.eventFollow.create({ data: on(ann, oldEvent.id) });
    await prisma.userNote.create({ data: { ...on(ann, oldEvent.id), content: "first" } });
    await prisma.userNote.create({ data: { ...on(bob, dupEvent.id), content: "second" } });
    await prisma.eventPersonalNote.create({ data: { ...on(ann, oldEvent.id), content: "preorder" } });
    await prisma.eventPersonalNote.create({ data: { ...on(ann, dupEvent.id), content: "ask the shop" } });
    await prisma.eventPersonalNote.create({ data: { ...on(bob, dupEvent.id), content: "mine" } });
    await prisma.eventReaction.create({ data: { ...on(ann, oldEvent.id), emoji: "old" } });
    await prisma.eventReaction.create({ data: { ...on(ann, dupEvent.id), emoji: "new", updatedAt: new Date(Date.now() + DAY) } });
    await prisma.eventReaction.create({ data: { ...on(bob, dupEvent.id), emoji: "bob" } });
    // Cat hid both copies. Ann hid one and Bob the other, so both could still see it.
    await prisma.eventDismissal.createMany({
      data: [on(cat, oldEvent.id), on(cat, dupEvent.id), on(ann, dupEvent.id), on(bob, oldEvent.id)],
    });

    expect((await runNight({ wikipedia: [wikiRow()] })).productSetsMerged).toBe(1);

    const where = { releaseEventId: oldEvent.id };
    expect((await prisma.eventFollow.findMany({ where })).map((row) => row.userId).sort()).toEqual([ann, bob].sort());
    expect((await prisma.userNote.findMany({ where })).map((row) => row.content).sort()).toEqual(["first", "second"]);
    const notes = await prisma.eventPersonalNote.findMany({ where });
    expect(notes.map((row) => row.content).sort()).toEqual(["mine", "preorder\n\nask the shop"]);
    const reactions = await prisma.eventReaction.findMany({ where });
    expect(reactions.map((row) => row.emoji).sort()).toEqual(["bob", "new"]);
    expect((await prisma.eventDismissal.findMany({ where })).map((row) => row.userId)).toEqual([cat]);
    expect(await prisma.releaseEvent.findUnique({ where: { id: dupEvent.id } })).toBeNull();
  });

  it("keeps claims both products have from one source and run", async () => {
    const { old, dup, oldEvent, dupEvent } = await addTwins();
    await addClaim(oldEvent.id, "wikipedia", "shared-run", "2027-01-01");
    await addClaim(dupEvent.id, "wikipedia", "shared-run", "2027-02-12");
    const plan = planMerge(await mergeRepo.listMergeEvents(old.id), await mergeRepo.listMergeEvents(dup.id));
    await mergeRepo.mergeProducts({ survivorId: old.id, duplicateId: dup.id, evidence: "test", plan, takeName: false, now: NOW });
    const claims = await prisma.sourceClaim.findMany({ where: { releaseEventId: oldEvent.id }, orderBy: { entry: "asc" } });
    expect(claims.map((claim) => [claim.entry, claim.dateExact?.toISOString().slice(0, 10)])).toEqual([
      [0, "2027-01-01"],
      [1, "2027-02-12"],
    ]);
  });

  it("ends the open issues of the date that is not kept, and keeps the others open", async () => {
    const { old, dup, oldEvent, dupEvent } = await addTwins();
    const issue = { reason: "CONFLICT" as const, detail: {}, startNotifiedAt: NOW };
    await prisma.reviewItem.create({ data: { ...issue, releaseEventId: oldEvent.id } });
    await prisma.reviewItem.create({ data: { ...issue, releaseEventId: dupEvent.id } });
    const plan = planMerge(await mergeRepo.listMergeEvents(old.id), await mergeRepo.listMergeEvents(dup.id));
    expect(plan.pairs[0].takeState).toBe(true);
    await mergeRepo.mergeProducts({ survivorId: old.id, duplicateId: dup.id, evidence: "test", plan, takeName: false, now: NOW });
    const items = await prisma.reviewItem.findMany({ where: { releaseEventId: oldEvent.id } });
    expect(items.map((item) => item.resolvedNote !== null).sort()).toEqual([false, true]);
  });
});

describe("releases deleted for their age stay out", () => {
  const remembered = () => prisma.deletedRelease.findMany({ select: { origin: true, externalId: true, type: true } });

  it("when a merge gives their product more ids", async () => {
    // Its shelf release was deleted; only the prerelease is left.
    const { old, dup, oldEvent, dupEvent } = await addTwins();
    await prisma.releaseEvent.updateMany({ where: { id: { in: [oldEvent.id, dupEvent.id] } }, data: { type: "PROMO" } });
    await prisma.deletedRelease.create({ data: { origin: "wikipedia", externalId: "Into the Inkdark", type: "SHELF", region: "GLOBAL", deletedAt: NOW } });

    const night = await runNight({ tcgplayer: [shopRow({ date: null })] });
    expect(night).toMatchObject({ productSetsMerged: 1, productSetsCreated: 0 });
    expect(await remembered()).toContainEqual({ origin: "tcgplayer", externalId: "24890", type: "SHELF" });
    expect(await prisma.releaseEvent.count({ where: { productSetId: { in: [old.id, dup.id] }, type: "SHELF" } })).toBe(0);
  });

  it("when a source's new id is pinned to their product, unless the date is still ahead", async () => {
    const set = await addProduct({ name: "Lasting", code: "LAS", slug: "lasting", pins: [["wikipedia", "Lasting"]], createdAt: "2026-09-01" });
    await addEvent(set.id, exact("2027-03-01"), { type: "PROMO" });
    await prisma.deletedRelease.create({ data: { origin: "wikipedia", externalId: "Lasting", type: "SHELF", region: "GLOBAL", deletedAt: NOW } });
    const shelf = () => prisma.releaseEvent.count({ where: { productSetId: set.id, type: "SHELF" } });

    await runNight({ tcgplayer: [{ id: "7", name: "Lasting", code: "LAS", date: null }] });
    expect(await remembered()).toContainEqual({ origin: "tcgplayer", externalId: "7", type: "SHELF" });
    expect(await shelf()).toBe(0);
    await runNight({ tcgplayer: [{ id: "7", name: "Lasting", code: "LAS", date: "2027-04-02" }] });
    expect(await shelf()).toBe(1);
  });
});

describe("invented codes and names, through whole nights", () => {
  it("a source with the real code joins the product, gives it the code, and leaves the address alone", async () => {
    await runNight({ wikipedia: [{ id: "Zhalfir", date: "2027-10-01" }] });
    const before = await prisma.productSet.findFirstOrThrow({ where: { tcgProfileInstallId: installId } });
    expect(before).toMatchObject({ codeIsSynthetic: true, slug: "zhalfir" });

    const night = await runNight({
      scryfall: [
        { id: "s1", name: "Zhalfir", code: "ZHA", date: "2027-10-01" },
        { id: "s2", name: "Zhalfir Commander", code: "ZHC", date: "2027-10-01" },
      ],
    });
    expect(night).toMatchObject({ productSetsCreated: 1, productSetsMerged: 0 });
    const after = await prisma.productSet.findMany({ where: { tcgProfileInstallId: installId }, orderBy: { code: "asc" } });
    expect(after).toMatchObject([
      { id: before.id, code: "ZHA", codeIsSynthetic: false, slug: "zhalfir" },
      { name: "Zhalfir Commander", code: "ZHC" },
    ]);
  });

  it("a corrected name arrives, and the address stays", async () => {
    await runNight({ scryfall: [{ id: "s1", name: "Immortal Pheonix", code: "IMPH", date: "2027-01-29" }] });
    await runNight({ scryfall: [{ id: "s1", name: "Immortal Phoenix", code: "IMPH", date: "2027-01-29" }] });
    expect(await prisma.productSet.findMany({ where: { tcgProfileInstallId: installId } })).toMatchObject([
      { name: "Immortal Phoenix", nameOrigin: "scryfall", slug: "immortal-pheonix" },
    ]);
  });
});

describe("one source listing an event twice", () => {
  const listed = (dates: string[]) => dates.map((date, index): Row => ({ id: `row-${index}`, name: "Doubled", code: "DBL", date }));
  const claims = (scanRunId: string) =>
    prisma.sourceClaim.findMany({ where: { scanRunId }, orderBy: { entry: "asc" }, select: { origin: true, entry: true, dateExact: true } });

  it("stores both dates, shows the one another source supports, and still does while the page is unchanged", async () => {
    const twice = await runNight({ wikipedia: listed(["2027-03-05", "2027-04-02"]) });
    expect(await claims(twice.runId)).toEqual([
      { origin: "wikipedia", entry: 0, dateExact: new Date("2027-03-05") },
      { origin: "wikipedia", entry: 1, dateExact: new Date("2027-04-02") },
    ]);
    await runNight({ tcgplayer: [{ id: "9", name: "Doubled", code: "DBL", date: "2027-04-02" }] });
    const shown = await prisma.releaseEvent.findFirstOrThrow({ where: { productSet: { tcgProfileInstallId: installId } } });
    expect(shown).toMatchObject({ dateExact: new Date("2027-04-02"), status: "CONFIRMED" });
  });

  it("drops the second date when a replay no longer reads it", async () => {
    const { runId, now } = await runNight({ wikipedia: listed(["2027-03-05", "2027-04-02"]) });
    await prisma.rawPayload.updateMany({ where: { scanRunId: runId }, data: packPayloadBody(listed(["2027-04-02"])) });
    await runStagesFromPayloads({ scanRunId: runId, now, installs: [{ id: installId, package: { slug: GAME } }] });
    expect(await claims(runId)).toEqual([{ origin: "wikipedia", entry: 0, dateExact: new Date("2027-04-02") }]);
  });
});
