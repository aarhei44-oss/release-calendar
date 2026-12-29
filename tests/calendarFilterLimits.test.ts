import { afterAll, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";

vi.mock("next-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next-auth")>();
  return { ...actual, getServerSession: vi.fn().mockResolvedValue(null) };
});

import { prisma } from "@/lib/prisma";
import { getFilteredEvents } from "@/app/calendar/actions";
import { monthRange, parseCalendarSearchParams } from "@/app/calendar/searchParams";
import {
  MAX_ENUM_FILTER_ENTRIES,
  MAX_ID_LENGTH,
  MAX_INSTALL_IDS,
  MAX_RANGE_DAYS,
  MAX_SEARCH_LENGTH,
} from "@/app/calendar/filterLimits";

afterAll(async () => {
  await prisma.$disconnect();
});

const DAY_MS = 24 * 60 * 60 * 1000;

/** A valid one-month window, so each test below varies only the field it's about. */
const MONTH = monthRange("2026-12");

async function zodErrorFrom(promise: Promise<unknown>): Promise<ZodError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ZodError);
  return error as ZodError;
}

describe("getFilteredEvents action: rejects oversized input from a direct caller", () => {
  it("rejects more than MAX_INSTALL_IDS install ids", async () => {
    const installIds = Array.from({ length: MAX_INSTALL_IDS + 1 }, (_, i) => `id-${i}`);
    await zodErrorFrom(getFilteredEvents({ ...MONTH, installIds }));
  });

  it("accepts exactly MAX_INSTALL_IDS install ids", async () => {
    const installIds = Array.from({ length: MAX_INSTALL_IDS }, (_, i) => `id-${i}`);
    await expect(getFilteredEvents({ ...MONTH, installIds })).resolves.toEqual([]);
  });

  it("rejects an install id longer than MAX_ID_LENGTH, and an empty one", async () => {
    await zodErrorFrom(getFilteredEvents({ ...MONTH, installIds: ["x".repeat(MAX_ID_LENGTH + 1)] }));
    await zodErrorFrom(getFilteredEvents({ ...MONTH, installIds: [""] }));
  });

  it("checks an array's length before its elements, so a huge junk array yields one small error", async () => {
    // Without the length-first ordering zod reports every bad element, and
    // withActionLogging writes that whole message to the log.
    const junk = Array(50_000).fill("NOT_A_TYPE") as never[];
    const error = await zodErrorFrom(getFilteredEvents({ ...MONTH, types: junk }));
    expect(error.issues).toHaveLength(1);
    expect(error.issues[0].code).toBe("too_big");
    expect(error.message.length).toBeLessThan(2_000);

    const idError = await zodErrorFrom(getFilteredEvents({ ...MONTH, installIds: Array(50_000).fill(42) as never[] }));
    expect(idError.issues).toHaveLength(1);
  });

  it("rejects more than MAX_ENUM_FILTER_ENTRIES raw enum entries, but tolerates repeats below that", async () => {
    await zodErrorFrom(getFilteredEvents({ ...MONTH, statuses: Array(MAX_ENUM_FILTER_ENTRIES + 1).fill("RUMORED") }));
    await expect(getFilteredEvents({ ...MONTH, types: ["SHELF", "SHELF", "SHELF"] })).resolves.toBeInstanceOf(Array);
  });

  it("rejects a search longer than MAX_SEARCH_LENGTH", async () => {
    await zodErrorFrom(getFilteredEvents({ ...MONTH, search: "a".repeat(MAX_SEARCH_LENGTH + 1) }));
  });

  it("rejects a range wider than MAX_RANGE_DAYS", async () => {
    const from = new Date("2026-01-01T00:00:00Z");
    const to = new Date(from.getTime() + (MAX_RANGE_DAYS + 1) * DAY_MS);
    await zodErrorFrom(getFilteredEvents({ from, to }));
  });

  it("accepts the per-game page's window (30 days back, 365 ahead)", async () => {
    // Mirrors app/calendar/[gameSlug]/page.tsx, the widest real caller.
    const from = new Date();
    from.setDate(from.getDate() - 30);
    const to = new Date();
    to.setDate(to.getDate() + 365);
    await expect(getFilteredEvents({ from, to, types: ["SHELF", "PRERELEASE", "SPECIAL"] })).resolves.toBeInstanceOf(Array);
  });

  it("rejects a range that ends before it starts", async () => {
    await zodErrorFrom(getFilteredEvents({ from: MONTH.to, to: MONTH.from }));
  });

  it("rejects a one-sided range", async () => {
    await zodErrorFrom(getFilteredEvents({ from: MONTH.from }));
    await zodErrorFrom(getFilteredEvents({ to: MONTH.to }));
  });

  it("rejects a query with no range, unless it is exactly the Unconfirmed tab's TBD query", async () => {
    await zodErrorFrom(getFilteredEvents({}));
    await zodErrorFrom(getFilteredEvents({ dateTypes: ["TBD", "EXACT"] }));
    await zodErrorFrom(getFilteredEvents({ dateTypes: ["EXACT"] }));
    await expect(getFilteredEvents({ dateTypes: ["TBD"] })).resolves.toBeInstanceOf(Array);
    // A repeat collapses to the same query rather than tripping the check.
    await expect(getFilteredEvents({ dateTypes: ["TBD", "TBD"] })).resolves.toBeInstanceOf(Array);
  });
});

describe("/calendar URL parsing: clamps oversized input instead of erroring", () => {
  it("de-duplicates install ids, drops over-long ones, and keeps at most MAX_INSTALL_IDS", () => {
    const ids = Array.from({ length: 5_000 }, (_, i) => `id-${i % 200}`);
    ids.unshift("y".repeat(MAX_ID_LENGTH + 1));
    const parsed = parseCalendarSearchParams({ installIds: ids.join(",") });
    expect(parsed.installIds).toHaveLength(MAX_INSTALL_IDS);
    expect(new Set(parsed.installIds).size).toBe(MAX_INSTALL_IDS);
    expect(parsed.installIds[0]).toBe("id-0");
    expect(parsed.installIds.every((id) => id.length <= MAX_ID_LENGTH)).toBe(true);
  });

  it("de-duplicates repeated types and statuses", () => {
    const parsed = parseCalendarSearchParams({
      types: Array(500).fill("SHELF").join(","),
      statuses: "RUMORED,RUMORED,CONFIRMED,RUMORED",
    });
    expect(parsed.types).toEqual(["SHELF"]);
    expect(parsed.statuses).toEqual(["RUMORED", "CONFIRMED"]);
  });

  it("truncates an over-long search to MAX_SEARCH_LENGTH", () => {
    const parsed = parseCalendarSearchParams({ search: "q".repeat(5_000) });
    expect(parsed.search).toHaveLength(MAX_SEARCH_LENGTH);
  });

  it("turns an abusive URL into filters the action accepts, so the page renders instead of erroring", async () => {
    // What app/calendar/page.tsx does with a hand-edited link, end to end.
    const parsed = parseCalendarSearchParams({
      tab: "list",
      listMonth: "2026-12",
      installIds: Array.from({ length: 2_000 }, (_, i) => `id-${i}`).join(","),
      types: Array(100).fill("PROMO").join(","),
      statuses: Array(100).fill("CONFIRMED").join(","),
      search: "s".repeat(1_000),
    });
    await expect(
      getFilteredEvents({
        installIds: parsed.installIds,
        types: parsed.types,
        statuses: parsed.statuses,
        search: parsed.search || undefined,
        ...monthRange(parsed.listMonth),
      }),
    ).resolves.toEqual([]);
  });
});
