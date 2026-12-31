import type { CalendarEvent } from "@/data/calendar/calendarRepo";
import type { EventDateColumns } from "@/lib/ingest/types";

/**
 * ProductSet.imageUrl is premium-only (see EventDrawer). Any CalendarEvent[]
 * a server component is about to hand to a client component -- or a server
 * action is about to return -- must go through this first: even when
 * nothing in a list view renders the image, it would otherwise still reach
 * a non-premium browser as part of that component's serialized props/wire
 * payload, one Network-tab inspection away from anyone. See
 * app/calendar/actions.ts's getEventDetail for the single-event version of
 * this same gate (that one also needs a `hasMarketingImage` flag so the
 * detail view can still show a locked/upsell state; list views never
 * render an image at all, so a plain null-out is enough here).
 */
export function stripPremiumImageUrls(events: CalendarEvent[], isPremium: boolean): CalendarEvent[] {
  if (isPremium) return events;
  return events.map((event) =>
    event.productSet.imageUrl === null ? event : { ...event, productSet: { ...event.productSet, imageUrl: null } },
  );
}

/**
 * ProductSet.description is free once signed in, but still not for anonymous
 * visitors -- same wire-payload reasoning as stripPremiumImageUrls above:
 * list views don't render it today, but leaving it in the serialized props
 * would make it one Network-tab inspection away regardless.
 */
export function stripDescriptionForAnonymous(events: CalendarEvent[], isLoggedIn: boolean): CalendarEvent[] {
  if (isLoggedIn) return events;
  return events.map((event) =>
    event.productSet.description === null
      ? event
      : { ...event, productSet: { ...event.productSet, description: null } },
  );
}

/**
 * The single-ProductSet version of the same two gates above, with the
 * `has*` flags a UI needs to show a locked/sign-in-prompt state without the
 * gated value itself. Originally inline in app/calendar/actions.ts's
 * getEventDetail; pulled out here so the new SSR detail page
 * (app/calendar/[gameSlug]/[setSlug]/page.tsx) applies the exact same
 * gating outside of a server action, rather than a second hand-written copy
 * that could drift from it.
 */
export function gateProductSetForViewer<
  T extends { imageUrl: string | null; imageKind: unknown; description: string | null },
>(productSet: T, viewer: { isPremium: boolean; isLoggedIn: boolean }): T & { hasMarketingImage: boolean; hasDescription: boolean } {
  return {
    ...productSet,
    imageUrl: viewer.isPremium ? productSet.imageUrl : null,
    // A row whose kind is still null is one no run has classified; the UI
    // can't lay it out, so don't advertise an image it won't draw.
    hasMarketingImage: productSet.imageUrl !== null && productSet.imageKind !== null,
    description: viewer.isLoggedIn ? productSet.description : null,
    hasDescription: !!productSet.description,
  };
}

// dateExact/dateStart/dateEnd/windowStart/windowEnd are calendar days, not
// real instants -- lib/ingest/dateParsing.ts always builds them as
// Date.UTC(year, month, day) at midnight, deliberately, since "release day
// is March 15" has no time-of-day component to begin with. Formatting them
// through a viewer's IANA timeZone (as this used to, via a per-user profile
// override) reinterprets that UTC midnight as a real instant and rolls it
// back to the previous day/month for anyone behind UTC -- e.g. a WINDOW
// stored as 2026-01-01T00:00:00Z rendered as "December 2025" for an
// America/New_York viewer. Always formatting in UTC reads back exactly the
// calendar day these fields were built from, for every viewer alike.
const DATE_FORMATTER = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const MONTH_FORMATTER = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
const YEAR_FORMATTER = new Intl.DateTimeFormat("en-US", { year: "numeric", timeZone: "UTC" });

/**
 * A WINDOW's real precision is its granularity, not just windowStart -- a
 * QUARTER window is a three-month span, and formatting it through
 * MONTH_FORMATTER alone (as this used to) silently drops that down to just
 * its first month, e.g. a stored Oct 1 - Dec 31 (Q4) window reading back as
 * the falsely-precise "October 2026". Read via UTC getters, not the
 * Intl.DateTimeFormat above, since a quarter number isn't something that API
 * derives for us.
 */
function formatWindow(event: EventDateColumns): string {
  if (!event.windowStart) return "Date unconfirmed";
  switch (event.windowGranularity) {
    case "YEAR":
      return YEAR_FORMATTER.format(event.windowStart);
    case "QUARTER": {
      const quarter = Math.floor(event.windowStart.getUTCMonth() / 3) + 1;
      return `Q${quarter} ${event.windowStart.getUTCFullYear()}`;
    }
    case "MONTH":
    default:
      return MONTH_FORMATTER.format(event.windowStart);
  }
}

export function formatEventDate(event: EventDateColumns): string {
  switch (event.dateType) {
    case "EXACT":
      return event.dateExact ? DATE_FORMATTER.format(event.dateExact) : "Date unconfirmed";
    case "RANGE":
      return event.dateStart && event.dateEnd
        ? `${DATE_FORMATTER.format(event.dateStart)} – ${DATE_FORMATTER.format(event.dateEnd)}`
        : "Date unconfirmed";
    case "WINDOW":
      return formatWindow(event);
    case "TBD":
      return "Date unconfirmed";
  }
}

export function sortKeyFor(event: CalendarEvent): number {
  const date = event.dateExact ?? event.dateStart ?? event.windowStart;
  return date ? date.getTime() : Number.POSITIVE_INFINITY;
}

const RELATIVE_UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["day", 24 * 60 * 60 * 1000],
  ["hour", 60 * 60 * 1000],
  ["minute", 60 * 1000],
];
const RELATIVE_FORMATTER = new Intl.RelativeTimeFormat("en-US", { numeric: "auto" });

/** "3 days ago", "2 hours ago", etc. -- for a "what's new" feed sorted by updatedAt, where the exact date is secondary to how recently it changed. */
export function formatRelativeTime(date: Date): string {
  const diffMs = date.getTime() - Date.now();
  for (const [unit, unitMs] of RELATIVE_UNITS) {
    if (Math.abs(diffMs) >= unitMs) {
      return RELATIVE_FORMATTER.format(Math.round(diffMs / unitMs), unit);
    }
  }
  return RELATIVE_FORMATTER.format(0, "minute");
}

const STATUS_STYLES: Record<CalendarEvent["status"], string> = {
  RUMORED: "bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300",
  ANNOUNCED: "bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300",
  CONFIRMED: "bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300",
  RELEASED: "bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-300",
  CANCELLED: "bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300",
};

export function statusBadgeClass(status: CalendarEvent["status"]): string {
  return STATUS_STYLES[status];
}

/**
 * Short label for a non-global release region, or null for a global one.
 *
 * Null for GLOBAL deliberately, and the null is the feature. Most events on the
 * calendar are global, so a "GLOBAL" pill on every card would be a column of
 * identical noise that teaches a reader to stop looking at that corner of the
 * card -- which is precisely where a "JP" needs to be noticed. A region badge
 * only ever means "this date is not the one that applies to you unless you are
 * there", so it only ever appears when that is true.
 *
 * Region became a real distinction in the v2 ingest pipeline's phase 4, where it
 * joined (productSet, type) as part of the event key: a Japanese street date and
 * a global one for the same product are now two events rather than one
 * self-contradicting one, so for the first time there are events on the calendar
 * whose date genuinely does not apply everywhere.
 */
const REGION_LABELS: Record<CalendarEvent["region"], string | null> = {
  GLOBAL: null,
  NA: "NA",
  EU: "EU",
  APAC: "APAC",
  JP: "JP",
  OTHER: "Regional",
};

export function regionBadgeLabel(region: CalendarEvent["region"]): string | null {
  return REGION_LABELS[region];
}

/** The long form, for the badge's `title`/tooltip -- the short code alone is not self-explanatory. */
const REGION_TITLES: Record<CalendarEvent["region"], string> = {
  GLOBAL: "Global release date",
  NA: "North America release date",
  EU: "Europe release date",
  APAC: "Asia-Pacific release date",
  JP: "Japan release date",
  OTHER: "Region-specific release date",
};

export function regionBadgeTitle(region: CalendarEvent["region"]): string {
  return REGION_TITLES[region];
}

/**
 * Short label for a non-SHELF event type, or null for SHELF.
 *
 * Same null-for-the-common-case shape as regionBadgeLabel above: SHELF is
 * what almost every event on the calendar is, so it stays silent, and a
 * PRERELEASE/PROMO/SPECIAL badge only appears when a card needs to be told
 * apart from the general release it sits next to (e.g. a set's local-game-
 * store prerelease and its retail shelf date are two separate cards with the
 * same product name and a similar date -- without this, telling them apart
 * meant opening the drawer).
 */
const TYPE_LABELS: Record<CalendarEvent["type"], string | null> = {
  SHELF: null,
  PRERELEASE: "Prerelease",
  PROMO: "Promo",
  SPECIAL: "Special",
};

export function typeBadgeLabel(type: CalendarEvent["type"]): string | null {
  return TYPE_LABELS[type];
}

/**
 * What a Union Arena set code's trailing letters say the product actually is.
 *
 * Union Arena is the one game in the catalogue whose set *names* do not
 * distinguish its products: Bandai publishes the booster and the starter deck
 * for a franchise under the identical title, and the only thing separating
 * UE24BT from UE24ST is those last two letters. Both are called "Re:ZERO
 * -Starting Life in Another World-", both released on 18 September 2026, and on
 * the calendar they were two cards with the same words on the same day.
 *
 * Scoped to this code family on purpose. Every other game either says the
 * product type in the name already (One Piece's "STARTER DECK -BLUE Kuzan-") or
 * has no two sets whose names collide, and stamping a type on those would be
 * noise bought with nothing.
 */
const UNION_ARENA_PRODUCT_TYPES: Record<string, string> = {
  BT: "Booster",
  ST: "Starter Deck",
  DC: "Deck",
};

const UNION_ARENA_CODE = /^(?:UE|UEX|UP)\d{1,3}(BT|ST|DC)\b/i;

/**
 * A product-type label for a set whose name does not carry one, or null.
 *
 * Null whenever the name already says it, so a set that gained a clearer name
 * from a second origin later doesn't end up reading "STARTER DECK -BLUE Kuzan-
 * (Starter Deck)".
 */
export function productTypeLabel(code: string | null | undefined, name: string): string | null {
  if (!code) return null;
  const match = UNION_ARENA_CODE.exec(code.trim());
  if (!match) return null;

  const label = UNION_ARENA_PRODUCT_TYPES[match[1].toUpperCase()];
  if (!label) return null;

  const spoken = name.toLowerCase();
  if (spoken.includes("booster") || spoken.includes("starter") || spoken.includes("deck")) return null;

  return label;
}

/**
 * The neutral pill the "Range" marker already uses.
 *
 * Shared rather than restated so the two read as one family, and deliberately
 * not colour-coded per region: the label carries the meaning (a screen reader
 * and a monochrome display both get "JP"), and colour here would compete with
 * the status badge, which is the one badge on the card whose colour is load
 * bearing.
 */
export const NEUTRAL_BADGE_CLASS =
  "shrink-0 rounded bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-600 dark:bg-gray-800 dark:text-gray-300";

// Solid (not pale) colors -- these back a ~6px dot in the mobile month grid,
// where STATUS_STYLES' pastel badge backgrounds would be too faint to read.
const STATUS_DOT_STYLES: Record<CalendarEvent["status"], string> = {
  RUMORED: "bg-gray-400 dark:bg-gray-500",
  ANNOUNCED: "bg-blue-500",
  CONFIRMED: "bg-green-500",
  RELEASED: "bg-purple-500",
  CANCELLED: "bg-red-500",
};

export function statusDotClass(status: CalendarEvent["status"]): string {
  return STATUS_DOT_STYLES[status];
}

/**
 * Fixed emoji reaction set for the free-tier "hype" feature (item 32) --
 * deliberately a closed list (not free-text emoji) so counts stay
 * meaningful and there's nothing for the server action's zod schema to
 * sanitize beyond membership. Shared between the client component and
 * app/calendar/actions.ts's validation so both sides can't drift.
 */
export const REACTION_EMOJIS = [
  { emoji: "\u{1F525}", label: "Hype", sentiment: "positive" },
  { emoji: "\u{1F60D}", label: "Want it", sentiment: "positive" },
  { emoji: "\u{1F440}", label: "Watching", sentiment: "neutral" },
  { emoji: "\u{1F614}", label: "Meh", sentiment: "negative" },
  { emoji: "\u{1F644}", label: "Skip", sentiment: "negative" },
] as const;

// ---------------------------------------------------------------------------
// Source claims
// ---------------------------------------------------------------------------

/**
 * The parts of a SourceClaim row this grouping reads. Structural rather than
 * the Prisma type so the pure function stays testable without a database row.
 */
export type GroupableClaim = {
  id: string;
  origin: string | null;
  host: string | null;
  url: string;
  tier: string;
  disposition: string;
  lastVerifiedAt: Date | null;
  createdAt: Date;
};

/** One source's standing claim, with how long it has been saying it. */
export type GroupedSourceClaim = {
  /** Stable per group -- the id of the most recently verified claim in it. */
  id: string;
  origin: string | null;
  host: string | null;
  url: string;
  tier: string;
  disposition: string;
  /** Distinct calendar days this source was observed making the claim. */
  days: number;
  firstSeenAt: Date;
  lastVerifiedAt: Date;
};

function claimDay(claim: GroupableClaim): Date {
  return claim.lastVerifiedAt ?? claim.createdAt;
}

/**
 * Collapses a run-by-run claim history into one row per source.
 *
 * SourceClaim is keyed on (scanRunId, origin, releaseEventId, entry) -- see
 * data/ingest/ingestRepo.ts's upsertIngestClaim -- so a nightly scan writes a
 * *new* row for the same source saying the same thing every single day. That
 * is exactly what makes replay convergent and confidence countable, so the
 * table is right; it is only the drawer that must not read it literally. Left
 * ungrouped, an event tracked for a month listed one source thirty times, and
 * the list grew by a row a day forever.
 *
 * Grouped by `origin` (the declared upstream identity from
 * lib/ingest/types.ts's ORIGINS), not by `host` or `url`: those are where a
 * claim was *fetched*, and one origin can move hosts or paginate across URLs
 * without becoming a second source -- the same distinction gate rule G2 turns
 * on. v1 crawler rows have no origin at all, so they fall back to host, then
 * url, which keeps them one-row-per-site rather than collapsing every legacy
 * claim into a single anonymous blob.
 *
 * `days` counts distinct calendar days, not rows: an ad-hoc re-scan on an
 * afternoon already covered by that morning's run is the same day of the
 * source saying the same thing, and counting rows would let a busy day look
 * like corroboration over time.
 */
export function groupSourceClaims(claims: GroupableClaim[]): GroupedSourceClaim[] {
  const groups = new Map<string, { latest: GroupableClaim; days: Set<string>; firstSeenAt: Date; lastVerifiedAt: Date }>();

  for (const claim of claims) {
    const key = claim.origin ?? claim.host ?? claim.url;
    const seenAt = claimDay(claim);
    const group = groups.get(key);
    if (!group) {
      groups.set(key, {
        latest: claim,
        days: new Set([seenAt.toISOString().slice(0, 10)]),
        firstSeenAt: seenAt,
        lastVerifiedAt: seenAt,
      });
      continue;
    }
    group.days.add(seenAt.toISOString().slice(0, 10));
    if (seenAt > group.lastVerifiedAt) {
      group.lastVerifiedAt = seenAt;
      // The newest row is what the source says *now* -- tier, disposition and
      // URL all come from it, so a source that changed its mind isn't shown
      // still holding a position it has since abandoned.
      group.latest = claim;
    } else if (
      seenAt.getTime() === group.lastVerifiedAt.getTime() &&
      claim.disposition === "SUPPORTS" &&
      group.latest.disposition !== "SUPPORTS"
    ) {
      // A source that listed the event twice in one read, once with this date.
      group.latest = claim;
    }
    if (seenAt < group.firstSeenAt) group.firstSeenAt = seenAt;
  }

  return [...groups.values()]
    .map((group) => ({
      id: group.latest.id,
      origin: group.latest.origin,
      host: group.latest.host,
      url: group.latest.url,
      tier: group.latest.tier,
      disposition: group.latest.disposition,
      days: group.days.size,
      firstSeenAt: group.firstSeenAt,
      lastVerifiedAt: group.lastVerifiedAt,
    }))
    .sort((a, b) => b.lastVerifiedAt.getTime() - a.lastVerifiedAt.getTime());
}

/** "pokemon-official" -> "Pokemon Official", for a source row's headline. */
export function sourceLabel(claim: GroupedSourceClaim): string {
  if (claim.origin) {
    return claim.origin
      .split("-")
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(" ");
  }
  return claim.host ?? claim.url;
}

export type ReactionCounts = Record<string, number>;

/** Highest-count emoji first, capped at `limit` -- for a compact badge on a card/list row/grid cell, as opposed to EventReactions' full interactive picker. */
export function topReactions(counts: ReactionCounts | undefined, limit = 2): { emoji: string; count: number }[] {
  if (!counts) return [];
  return Object.entries(counts)
    .map(([emoji, count]) => ({ emoji, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, limit);
}
