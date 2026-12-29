/**
 * Size limits for the public calendar filter (app/calendar/actions.ts's
 * getFilteredEvents), shared by the two ways input reaches it:
 *
 * - the server action itself, callable over HTTP by anyone with no auth --
 *   it *rejects* anything past these limits, since no real page sends them;
 * - the /calendar URL (searchParams.ts), which *clamps* to them instead, so a
 *   long or hand-edited link still renders a page rather than an error.
 *
 * They live here rather than in actions.ts because a "use server" file may
 * only export async functions.
 */

/** Ten installs exist today; this leaves room to grow without allowing an array big enough to strain SQLite's bound-parameter limit. */
export const MAX_INSTALL_IDS = 50;

/** Install ids are cuids (25 chars); anything far longer is not an id. */
export const MAX_ID_LENGTH = 64;

/** Raw entries accepted for each enum filter (types/statuses/dateTypes) before de-duplication -- the enums have at most 5 members. */
export const MAX_ENUM_FILTER_ENTRIES = 20;

export const MAX_SEARCH_LENGTH = 200;

/**
 * Longest from..to span the action accepts. The widest real caller is the
 * per-game page (app/calendar/[gameSlug]/page.tsx): 30 days back plus 365
 * ahead = 395 days. Months are <=31 and the Upcoming tab is 90. Raise this
 * if that page's window grows.
 */
export const MAX_RANGE_DAYS = 400;
