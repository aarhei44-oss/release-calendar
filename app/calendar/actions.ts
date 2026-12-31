"use server";

import { z } from "zod";
import { getServerSession } from "next-auth";
import { authOptions } from "@/app/auth";
import {
  getFilteredEvents as repoGetFilteredEvents,
  getEventDetail as repoGetEventDetail,
  createComment,
  getCommentById,
  deleteCommentById,
} from "@/data/calendar/calendarRepo";
import {
  stripPremiumImageUrls,
  stripDescriptionForAnonymous,
  gateProductSetForViewer,
  groupSourceClaims,
  REACTION_EMOJIS,
} from "./eventDisplay";
import {
  followEvent as repoFollowEvent,
  unfollowEvent as repoUnfollowEvent,
  dismissEvent as repoDismissEvent,
  undismissEvent as repoUndismissEvent,
  savePersonalNote as repoSavePersonalNote,
  getEventPersonalization as repoGetEventPersonalization,
  setEventReaction as repoSetEventReaction,
  clearEventReaction as repoClearEventReaction,
  getEventReactionSummary as repoGetEventReactionSummary,
} from "@/data/events/eventPersonalizationRepo";
import { listUnseenNotices, markNoticesDisplayed, MAX_NOTICES_SHOWN } from "@/data/notifications/dateNoticesRepo";
import { describeDate } from "@/lib/notifications/dateMoves";
import { eventFullTitle } from "./mapEvents";
import { requireUser, requirePremium, ForbiddenError } from "@/lib/authGuards";
import { checkRateLimit } from "@/lib/rateLimit";
import { withActionLogging } from "@/lib/logger";
import { assertCommentContentAllowed } from "@/lib/moderation/contentFilter";
import {
  MAX_ENUM_FILTER_ENTRIES,
  MAX_ID_LENGTH,
  MAX_INSTALL_IDS,
  MAX_RANGE_DAYS,
  MAX_SEARCH_LENGTH,
} from "./filterLimits";

const releaseEventType = z.enum(["SHELF", "PRERELEASE", "PROMO", "SPECIAL"]);
const releaseStatus = z.enum(["RUMORED", "ANNOUNCED", "CONFIRMED", "RELEASED", "CANCELLED"]);
const dateType = z.enum(["EXACT", "RANGE", "WINDOW", "TBD"]);

/**
 * An array whose *length* is checked before any element is. Order matters:
 * zod reports one issue per bad element before it applies .max(), so a plain
 * z.array(elem).max(n) handed 100k junk values builds a 100k-issue error whose
 * message withActionLogging then writes to the log in full (megabytes from a
 * single 1MB request). Piping from z.array(z.unknown()) stops at one too_big.
 */
function boundedArray<T extends z.ZodType>(element: T, max: number) {
  return z.array(z.unknown()).max(max).pipe(z.array(element));
}

/** Bounded, then de-duplicated: the /calendar URL passes repeats straight through (?types=SHELF,SHELF), which are harmless and shouldn't be an error. */
function enumFilter<T extends z.ZodType<string>>(element: T) {
  return boundedArray(element, MAX_ENUM_FILTER_ENTRIES).transform((values) => [...new Set(values)]);
}

const MAX_RANGE_MS = MAX_RANGE_DAYS * 24 * 60 * 60 * 1000;

/**
 * Public and unauthenticated, so every input is bounded -- see filterLimits.ts.
 * The date rule is what bounds the result size: a query must either name a
 * from..to window of at most MAX_RANGE_DAYS, or be exactly the Unconfirmed
 * tab's undated query (dateTypes ["TBD"], no range -- TBD events have no date
 * a range could check). A one-sided or absent range would otherwise mean
 * "every event ever tracked", which no page asks for. No row `take` on top of
 * this: the largest request allowed is one a real page already makes, and a
 * cap could only silently cut the Unconfirmed tab short.
 */
const filtersSchema = z
  .object({
    installIds: boundedArray(z.string().min(1).max(MAX_ID_LENGTH), MAX_INSTALL_IDS).optional(),
    types: enumFilter(releaseEventType).optional(),
    statuses: enumFilter(releaseStatus).optional(),
    search: z.string().max(MAX_SEARCH_LENGTH).optional(),
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
    dateTypes: enumFilter(dateType).optional(),
  })
  .superRefine((filters, ctx) => {
    const { from, to, dateTypes } = filters;
    if (from && to) {
      const span = to.getTime() - from.getTime();
      if (span < 0) ctx.addIssue({ code: "custom", path: ["to"], message: "to must not be before from" });
      else if (span > MAX_RANGE_MS) {
        ctx.addIssue({ code: "custom", path: ["to"], message: `date range may span at most ${MAX_RANGE_DAYS} days` });
      }
    } else if (from || to) {
      ctx.addIssue({ code: "custom", path: [from ? "to" : "from"], message: "from and to must be given together" });
    } else if (!(dateTypes?.length === 1 && dateTypes[0] === "TBD")) {
      ctx.addIssue({ code: "custom", path: ["from"], message: 'a from/to range is required unless dateTypes is ["TBD"]' });
    }
  });

export async function getFilteredEvents(input: z.input<typeof filtersSchema>) {
  return withActionLogging("calendar.getFilteredEvents", async () => {
    const filters = filtersSchema.parse(input);
    const events = await repoGetFilteredEvents(filters);
    const session = await getServerSession(authOptions);
    const withoutImages = stripPremiumImageUrls(events, session?.user?.isPremium ?? false);
    return stripDescriptionForAnonymous(withoutImages, !!session?.user);
  });
}

const eventIdSchema = z.string().min(1);

/**
 * Strips productSet.imageUrl for a non-premium (or anonymous) caller
 * rather than leaving that to the client to hide -- getEventDetail's
 * return value is the server action's wire payload, sent to every caller
 * regardless of what the UI later chooses to render from it. Leaving the
 * real URL in a response the client just blurs with CSS would mean the
 * "premium" asset is one Network-tab inspection away from anyone, premium
 * or not. hasMarketingImage lets the UI still show a locked/upsell state
 * without needing the URL itself. description gets the same treatment for
 * signed-out visitors -- it's free once signed in, not premium, but still
 * shouldn't ride along in the payload to an anonymous caller; hasDescription
 * lets the drawer show a "sign in to view" prompt without the text itself.
 */
export async function getEventDetail(eventId: string) {
  return withActionLogging("calendar.getEventDetail", async () => {
    const parsed = eventIdSchema.parse(eventId);
    const detail = await repoGetEventDetail(parsed);
    if (!detail) return detail;

    const session = await getServerSession(authOptions);
    const isPremium = session?.user?.isPremium ?? false;
    const isLoggedIn = !!session?.user;

    return {
      ...detail,
      // Fetched fresh on every drawer open (unlike the client's cached
      // useSession(), which only refetches on window focus/an explicit
      // update() -- stale right after a premium status change in an
      // already-open tab, which silently re-locks every premium control
      // in the drawer even though the server would allow them). The
      // drawer should read premium status from here, not from useSession().
      viewerIsPremium: isPremium,
      // Collapsed here rather than in the drawer so the run-by-run history
      // doesn't ride along in the wire payload either -- an event scanned
      // nightly for a year has hundreds of near-identical claim rows, and the
      // drawer only ever wants one line per source. See groupSourceClaims.
      sourceClaims: groupSourceClaims(detail.sourceClaims),
      productSet: gateProductSetForViewer(detail.productSet, { isPremium, isLoggedIn }),
    };
  });
}

const addCommentSchema = z.object({
  eventId: z.string().min(1),
  content: z.string().trim().min(1).max(2000),
});

export async function addComment(input: z.infer<typeof addCommentSchema>) {
  return withActionLogging("calendar.addComment", async () => {
    const user = await requireUser();
    const { eventId, content } = addCommentSchema.parse(input);
    checkRateLimit(`addComment:${user.id}`, { max: 10, windowMs: 60_000 });
    assertCommentContentAllowed(content);
    return createComment({ userId: user.id, releaseEventId: eventId, content });
  });
}

export async function deleteComment(commentId: string) {
  return withActionLogging("calendar.deleteComment", async () => {
    const user = await requireUser();
    const parsed = eventIdSchema.parse(commentId);

    const comment = await getCommentById(parsed);
    if (!comment) return;

    if (comment.userId !== user.id && user.role !== "ADMIN") {
      throw new ForbiddenError("You can only delete your own comments.");
    }

    await deleteCommentById(parsed);
  });
}

// Premium event-level personalization (item 24): follow, "not interested",
// and a private note, all scoped per (user, event) -- distinct from the
// public comment thread above (UserNote/CommentsForEvent), which every
// viewer can see.

/** Read is allowed for any signed-in user (not premium-gated), so a lapsed-premium user can still see their own past follow/note/dismissal state; only the write actions below require active premium. */
export async function getEventPersonalization(eventId: string) {
  return withActionLogging("calendar.getEventPersonalization", async () => {
    const user = await requireUser();
    const parsed = eventIdSchema.parse(eventId);
    return repoGetEventPersonalization(user.id, parsed);
  });
}

export async function followEvent(eventId: string) {
  return withActionLogging("calendar.followEvent", async () => {
    const user = await requirePremium();
    const parsed = eventIdSchema.parse(eventId);
    return repoFollowEvent(user.id, parsed);
  });
}

export async function unfollowEvent(eventId: string) {
  return withActionLogging("calendar.unfollowEvent", async () => {
    const user = await requirePremium();
    const parsed = eventIdSchema.parse(eventId);
    return repoUnfollowEvent(user.id, parsed);
  });
}

export async function dismissEvent(eventId: string) {
  return withActionLogging("calendar.dismissEvent", async () => {
    const user = await requirePremium();
    const parsed = eventIdSchema.parse(eventId);
    return repoDismissEvent(user.id, parsed);
  });
}

export async function undismissEvent(eventId: string) {
  return withActionLogging("calendar.undismissEvent", async () => {
    const user = await requirePremium();
    const parsed = eventIdSchema.parse(eventId);
    return repoUndismissEvent(user.id, parsed);
  });
}

const personalNoteSchema = z.string().trim().max(2000);

export async function savePersonalNote(eventId: string, content: string) {
  return withActionLogging("calendar.savePersonalNote", async () => {
    const user = await requirePremium();
    const parsedEventId = eventIdSchema.parse(eventId);
    const parsedContent = personalNoteSchema.parse(content);
    return repoSavePersonalNote(user.id, parsedEventId, parsedContent);
  });
}

/** The date moves this follower has yet to be shown. Reading them doesn't use them up: see markDateNoticesDisplayed. */
export async function getDateNotices() {
  return withActionLogging("calendar.getDateNotices", async () => {
    const user = await requireUser();
    return (await listUnseenNotices(user.id)).map(({ id, updatedAt, eventId, event, from, to }) => ({
      id,
      updatedAt,
      eventId,
      title: eventFullTitle(event),
      oldDate: describeDate(from),
      newDate: describeDate(to),
    }));
  });
}

const shownNoticesSchema = boundedArray(
  z.object({ id: z.string().min(1).max(MAX_ID_LENGTH), updatedAt: z.date() }),
  MAX_NOTICES_SHOWN,
);

/** Called by the banner once it is really on screen, after which these are never shown again. */
export async function markDateNoticesDisplayed(shown: z.input<typeof shownNoticesSchema>) {
  return withActionLogging("calendar.markDateNoticesDisplayed", async () => {
    const user = await requireUser();
    await markNoticesDisplayed(user.id, shownNoticesSchema.parse(shown), new Date());
  });
}

// Free-tier emoji reactions (item 32) -- unlike the premium personalization
// above, reading the aggregate counts is public (no sign-in required) since
// it's meant to show at a glance how hyped the community is about a release;
// only casting/clearing a reaction requires requireUser().

const reactionEmojiSchema = z.enum(REACTION_EMOJIS.map((r) => r.emoji) as [string, ...string[]]);

export async function getEventReactionSummary(eventId: string) {
  return withActionLogging("calendar.getEventReactionSummary", async () => {
    const parsed = eventIdSchema.parse(eventId);
    const session = await getServerSession(authOptions);
    return repoGetEventReactionSummary(parsed, session?.user?.id);
  });
}

export async function setEventReaction(eventId: string, emoji: string) {
  return withActionLogging("calendar.setEventReaction", async () => {
    const user = await requireUser();
    const parsedEventId = eventIdSchema.parse(eventId);
    const parsedEmoji = reactionEmojiSchema.parse(emoji);
    await repoSetEventReaction(user.id, parsedEventId, parsedEmoji);
    return repoGetEventReactionSummary(parsedEventId, user.id);
  });
}

export async function clearEventReaction(eventId: string) {
  return withActionLogging("calendar.clearEventReaction", async () => {
    const user = await requireUser();
    const parsedEventId = eventIdSchema.parse(eventId);
    await repoClearEventReaction(user.id, parsedEventId);
    return repoGetEventReactionSummary(parsedEventId, user.id);
  });
}
