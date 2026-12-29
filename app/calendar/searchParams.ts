import type { ReleaseEventType, ReleaseStatus } from "@/app/generated/prisma/client";
import { MAX_ID_LENGTH, MAX_INSTALL_IDS, MAX_SEARCH_LENGTH } from "./filterLimits";

export const CALENDAR_TABS = ["calendar", "list", "upcoming", "unconfirmed"] as const;

export type CalendarTab = (typeof CALENDAR_TABS)[number];

export type ParsedCalendarSearchParams = {
  tab: CalendarTab;
  calMonth: string; // YYYY-MM, used by the "calendar" tab
  listMonth: string; // YYYY-MM, used by the "list" tab
  installIds: string[];
  types: ReleaseEventType[];
  statuses: ReleaseStatus[];
  search: string;
  eventId: string | null;
};

const RELEASE_EVENT_TYPES: ReleaseEventType[] = ["SHELF", "PRERELEASE", "PROMO", "SPECIAL"];
const RELEASE_STATUSES: ReleaseStatus[] = ["RUMORED", "ANNOUNCED", "CONFIRMED", "RELEASED", "CANCELLED"];

/** Applied on a completely bare /calendar visit -- promos are hidden by default but the type filter's "Promo" checkbox still opts back in. */
export const DEFAULT_RELEASE_EVENT_TYPES: ReleaseEventType[] = RELEASE_EVENT_TYPES.filter(
  (type) => type !== "PROMO",
);

function currentMonth(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

function parseMonth(value: string | undefined): string {
  if (value && /^\d{4}-\d{2}$/.test(value)) return value;
  return currentMonth();
}

// The parsers below *clamp* to filterLimits.ts rather than rejecting: their
// output feeds getFilteredEvents' schema, which throws past those limits, and a
// long or hand-edited /calendar link should still render a page, not an error.

function parseCsv<T extends string>(value: string | undefined, allowed: T[]): T[] {
  if (!value) return [];
  const set = new Set(allowed);
  const values = value
    .split(",")
    .map((v) => v.trim())
    .filter((v): v is T => set.has(v as T));
  return [...new Set(values)];
}

/** Like parseCsv, but for values (e.g. DB ids) that aren't drawn from a fixed enum. Over-long values can't be ids and are dropped; past MAX_INSTALL_IDS the rest are ignored. */
function parseIdCsv(value: string | undefined): string[] {
  if (!value) return [];
  const values = value
    .split(",")
    .map((v) => v.trim())
    .filter((v) => v.length > 0 && v.length <= MAX_ID_LENGTH);
  return [...new Set(values)].slice(0, MAX_INSTALL_IDS);
}

function isCalendarTab(value: string | undefined): value is CalendarTab {
  return value !== undefined && (CALENDAR_TABS as readonly string[]).includes(value);
}

export type RawSearchParams = Record<string, string | string[] | undefined>;

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * The canonical URL for a /calendar request -- keeps only `tab` and
 * whichever month param that tab uses, both only when the visitor actually
 * set them. installIds/types/statuses/search/eventId are dropped
 * unconditionally: they open the same server-rendered HTML as the
 * unfiltered page (eventId's drawer is filled client-side, see
 * EventDrawer's own fetch), so every combination of them is duplicate
 * content that should consolidate back to the bare tab/month URL rather
 * than each being its own indexable page.
 */
export function canonicalCalendarPath(raw: RawSearchParams, parsed: ParsedCalendarSearchParams): string {
  const params = new URLSearchParams();
  if (first(raw.tab) !== undefined) params.set("tab", parsed.tab);
  if (parsed.tab === "list") {
    if (first(raw.listMonth) !== undefined) params.set("listMonth", parsed.listMonth);
  } else if (parsed.tab === "calendar") {
    if (first(raw.calMonth) !== undefined) params.set("calMonth", parsed.calMonth);
  }
  const qs = params.toString();
  return qs ? `/calendar?${qs}` : "/calendar";
}

/**
 * `defaultTab` only applies when the URL has no (or an unrecognized) `tab`
 * value -- an explicit `?tab=calendar` always wins. Callers use this to
 * steer a bare `/calendar` visit toward the List tab on a phone, where the
 * Calendar tab's month grid has much less room to work with.
 */
export function parseCalendarSearchParams(
  raw: RawSearchParams,
  defaultTab: CalendarTab = "calendar",
): ParsedCalendarSearchParams {
  const tabRaw = first(raw.tab);
  const tab: CalendarTab = isCalendarTab(tabRaw) ? tabRaw : defaultTab;

  return {
    tab,
    calMonth: parseMonth(first(raw.calMonth)),
    listMonth: parseMonth(first(raw.listMonth)),
    installIds: parseIdCsv(first(raw.installIds)),
    types: parseCsv(first(raw.types), RELEASE_EVENT_TYPES),
    statuses: parseCsv(first(raw.statuses), RELEASE_STATUSES),
    search: first(raw.search)?.trim().slice(0, MAX_SEARCH_LENGTH) ?? "",
    eventId: first(raw.eventId) ?? null,
  };
}

/** Builds a query string, merging `overrides` onto the currently parsed params. */
export function buildCalendarHref(
  params: ParsedCalendarSearchParams,
  overrides: Partial<Record<keyof ParsedCalendarSearchParams, string | string[] | null>>,
): string {
  const next = new URLSearchParams();
  const merged: Record<string, string> = {
    tab: params.tab,
    calMonth: params.calMonth,
    listMonth: params.listMonth,
    installIds: params.installIds.join(","),
    types: params.types.join(","),
    statuses: params.statuses.join(","),
    search: params.search,
    eventId: params.eventId ?? "",
  };

  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) {
      delete merged[key];
    } else {
      merged[key] = Array.isArray(value) ? value.join(",") : value;
    }
  }

  for (const [key, value] of Object.entries(merged)) {
    if (value) next.set(key, value);
  }

  const qs = next.toString();
  return qs ? `/calendar?${qs}` : "/calendar";
}

export function addMonths(month: string, delta: number): string {
  const [year, mon] = month.split("-").map(Number);
  const date = new Date(year, mon - 1 + delta, 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

export function monthRange(month: string): { from: Date; to: Date } {
  const [year, mon] = month.split("-").map(Number);
  const from = new Date(year, mon - 1, 1);
  const to = new Date(year, mon, 0, 23, 59, 59, 999);
  return { from, to };
}
