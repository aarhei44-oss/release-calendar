import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildAdminAlert, runAdminAlertPass, type AlertItem } from "@/lib/ingest/alerts";
import type { RunDiffChange } from "@/lib/ingest/types";
import { prisma } from "@/lib/prisma";

const dispatchAdminAlarm = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@/lib/notifications/dispatch", () => ({ dispatchAdminAlarm }));

const NOW = new Date("2026-06-10T00:00:00.000Z");
const QUIET = { alarmLines: [], recovered: [] };

function item(overrides: Partial<AlertItem> = {}): AlertItem {
  return {
    id: "item-1",
    reason: "CONFLICT",
    summary: "a says 2026-07-01; b says 2026-07-20. Showing 2026-07-01, from a.",
    resolvedAt: null,
    resolvedNote: null,
    startAnnounced: false,
    gameName: "Test Game",
    productSetName: "Test Set",
    eventType: "SHELF",
    eventRegion: "GLOBAL",
    ...overrides,
  };
}

describe("buildAdminAlert", () => {
  it("is nothing when there is nothing to say", () => {
    expect(buildAdminAlert({ items: [], cancelled: [], freshness: QUIET })).toBeNull();
  });

  it("puts every kind of news in one message, each under its own heading", () => {
    const alert = buildAdminAlert({
      items: [
        item(),
        item({ id: "2", reason: "LARGE_SHIFT", summary: "moved. Applies on 2026-06-13", eventType: "PRERELEASE", eventRegion: "JP" }),
        item({ id: "3", reason: "LARGE_SHIFT", resolvedAt: NOW, resolvedNote: "Dropped: gone." }),
        item({ id: "4", reason: "REMOVED_FROM_OFFICIAL", summary: "no longer lists it" }),
      ],
      cancelled: ["Gone Set (Test Game)"],
      freshness: { alarmLines: ["wiki: no successful fetch for 50h"], recovered: ["shop"] },
    });
    expect(alert?.subject).toBe("Release Watcher: 7 ingest updates");
    for (const expected of [
      "Marked cancelled (1):\n- Gone Set (Test Game)",
      "New date conflicts (1):\n- Test Set (Test Game): a says",
      "Big date moves, waiting 3 days (1):\n- Test Set (Test Game, prerelease, JP): moved.",
      "Big date moves, settled (1):\n- Test Set (Test Game): Dropped: gone.",
      "Gone from the official page (possible cancellation) (1):",
      "Sources that can't be read (1):\n- wiki: no successful fetch for 50h",
      "Sources working again (1):\n- shop",
    ]) {
      expect(alert?.body).toContain(expected);
    }
  });

  it("lists the first ten of a kind and counts the rest", () => {
    const items = Array.from({ length: 13 }, (_, index) => item({ id: String(index) }));
    const body = buildAdminAlert({ items, cancelled: [], freshness: QUIET })?.body ?? "";
    expect(body.match(/^- Test Set/gm)).toHaveLength(10);
    expect(body).toContain("- and 3 more");
  });
});

describe("runAdminAlertPass", () => {
  let releaseEventId: string;
  let name: string;

  beforeAll(async () => {
    const pkg = await prisma.tcgProfilePackage.create({
      data: { slug: `alerts-test-${crypto.randomUUID()}`, name: "Alerts Test", version: "1.0.0", discoveryConfig: {}, sourceConfigs: {} },
    });
    const install = await prisma.tcgProfileInstall.create({ data: { packageId: pkg.id, installedVersion: "1.0.0", enabled: false } });
    name = `Alert Set ${crypto.randomUUID().slice(0, 8)}`;
    const set = await prisma.productSet.create({ data: { tcgProfileInstallId: install.id, code: crypto.randomUUID(), name } });
    const event = await prisma.releaseEvent.create({
      data: { productSetId: set.id, type: "SHELF", dateType: "TBD", status: "ANNOUNCED", confidence: 0.5 },
    });
    releaseEventId = event.id;
  });

  beforeEach(async () => {
    // Announce whatever other test files left behind, so only this test's news is new.
    await runAdminAlertPass({ now: NOW, changes: [] });
    dispatchAdminAlarm.mockClear();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  const pass = () => runAdminAlertPass({ now: NOW, changes: [] });

  it("announces an issue once when it starts and once when it ends, not every night", async () => {
    const { id } = await prisma.reviewItem.create({
      data: { releaseEventId, reason: "CONFLICT", detail: {}, summary: "they disagree" },
    });
    expect((await pass())?.body).toContain(`${name} (Alerts Test): they disagree`);
    expect(await pass()).toBeNull();
    expect(await pass()).toBeNull();

    await prisma.reviewItem.update({ where: { id }, data: { resolvedAt: NOW, resolvedNote: "Ended: agreed." } });
    expect((await pass())?.body).toContain("Ended: agreed.");
    expect(await pass()).toBeNull();
    expect(dispatchAdminAlarm).toHaveBeenCalledTimes(2);
  });

  it("sends one message however much happened, naming a cancellation by its product", async () => {
    for (const reason of ["CONFLICT", "LARGE_SHIFT", "REMOVED_FROM_OFFICIAL"] as const) {
      await prisma.reviewItem.create({ data: { releaseEventId, reason, detail: {}, summary: `news of ${reason}` } });
    }
    const change = { releaseEventId, statusBefore: "CONFIRMED", statusAfter: "CANCELLED" } as RunDiffChange;
    const alert = await runAdminAlertPass({ now: NOW, changes: [change] });
    expect(dispatchAdminAlarm).toHaveBeenCalledTimes(1);
    expect(alert?.body).toContain(`Marked cancelled (1):\n- ${name} (Alerts Test)`);
    expect(alert?.body).toContain("news of LARGE_SHIFT");
  });
});
