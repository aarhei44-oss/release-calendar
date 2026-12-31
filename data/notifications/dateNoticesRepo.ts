import type { Prisma, ReleaseStatus } from "@/app/generated/prisma/client";
import { findShownPrerelease } from "@/data/calendar/calendarRepo";
import { prisma } from "@/lib/prisma";
import {
  deserializeDate,
  fromEventDateColumns,
  isSameDate,
  serializeDate,
  type CandidateDate,
  type SerializedDate,
} from "@/lib/ingest/types";

/**
 * Database access for telling followers that a date moved. Which moves count is
 * decided in lib/notifications/dateMoves.ts.
 *
 * One row per person and event, unseen until `displayedAt` is set. A later move
 * reuses it. A row only exists while its owner follows the event.
 */

const EVENT_DATE_COLUMNS = {
  dateType: true,
  dateExact: true,
  dateStart: true,
  dateEnd: true,
  windowGranularity: true,
  windowStart: true,
  windowEnd: true,
} satisfies Prisma.ReleaseEventSelect;

/** What a message needs to name an event. */
const EVENT_NAME_FIELDS = {
  type: true,
  region: true,
  productSet: {
    select: {
      name: true,
      code: true,
      tcgProfileInstallId: true,
      install: { select: { package: { select: { name: true } } } },
    },
  },
} satisfies Prisma.ReleaseEventSelect;

/** One follow, and what its event shows at the moment of reading. */
export type FollowedDate = { userId: string; eventId: string; date: CandidateDate; status: ReleaseStatus; hidden: boolean };

/**
 * Every follow by someone we notify. Premium only, like the alerts themselves
 * (getFollowersForEvents): being told is what following an event is for.
 */
export async function listFollowedDates(): Promise<FollowedDate[]> {
  const follows = await prisma.eventFollow.findMany({
    where: { user: { isPremium: true, removalDate: null, bannedAt: null } },
    select: {
      userId: true,
      releaseEventId: true,
      releaseEvent: { select: { status: true, archivedAt: true, ...EVENT_DATE_COLUMNS } },
    },
    orderBy: { createdAt: "asc" },
  });
  return follows.map(({ userId, releaseEventId, releaseEvent }) => ({
    userId,
    eventId: releaseEventId,
    date: fromEventDateColumns(releaseEvent),
    status: releaseEvent.status,
    hidden: releaseEvent.archivedAt !== null,
  }));
}

/** The event that took each other one's place: by a merge, or on the calendar, as a computed prerelease does for an undated one. */
export async function listReplacedEvents(): Promise<Map<string, string>> {
  const [merged, undated] = await Promise.all([
    prisma.mergedEvent.findMany(),
    prisma.releaseEvent.findMany({
      where: { type: "PRERELEASE", dateType: "TBD", archivedAt: null },
      select: { id: true, type: true, dateType: true, productSetId: true, region: true },
    }),
  ]);
  const shownFor = new Map<string, string>();
  for (const event of undated) {
    const shownId = await findShownPrerelease(event);
    if (shownId) shownFor.set(event.id, shownId);
  }
  return new Map([
    ...shownFor,
    ...merged.map((row) => [row.fromEventId, shownFor.get(row.releaseEventId) ?? row.releaseEventId] as const),
  ]);
}

export async function listEventNames(eventIds: string[]) {
  return prisma.releaseEvent.findMany({
    where: { id: { in: eventIds } },
    select: { id: true, status: true, ...EVENT_NAME_FIELDS },
  });
}

function toJson(date: CandidateDate): Prisma.InputJsonValue {
  return serializeDate(date) as unknown as Prisma.InputJsonValue;
}

function fromJson(value: Prisma.JsonValue): CandidateDate | null {
  return deserializeDate(value as unknown as SerializedDate);
}

/** Far longer than any run needs; the default of 5 seconds might not cover a night when a popular game moves. */
const SAVE_TIMEOUT_MS = 60_000;

export type DateMove = { userId: string; eventId: string; from: CandidateDate; to: CandidateDate };

/** Stores a run's moves, all or nothing. An unseen notice keeps the old date it started with. */
export async function saveDateMoves(moves: DateMove[], now: Date): Promise<void> {
  await prisma.$transaction(async (tx) => {
    for (const { userId, eventId, from, to } of moves) {
      const key = { userId, releaseEventId: eventId };
      const existing = await tx.dateNotice.findUnique({ where: { userId_releaseEventId: key } });
      if (existing && existing.displayedAt === null) continue; // brought up to date below
      const data = { oldDate: toJson(from), newDate: toJson(to), createdAt: now, displayedAt: null };
      await tx.dateNotice.upsert({
        where: { userId_releaseEventId: key },
        update: data,
        create: { ...key, ...data },
      });
    }
    await syncUnseen(tx);
  }, { timeout: SAVE_TIMEOUT_MS });
}

/**
 * Brings unseen notices in line with what their events show now, and drops those
 * whose event is back on its old date. Creates none, so a replay may call it.
 */
export async function syncUnseenNotices(): Promise<void> {
  await prisma.$transaction(syncUnseen, { timeout: SAVE_TIMEOUT_MS });
}

async function syncUnseen(tx: Prisma.TransactionClient): Promise<void> {
  const unseen = await tx.dateNotice.findMany({
    where: { displayedAt: null, releaseEvent: { archivedAt: null } },
    include: { releaseEvent: { select: EVENT_DATE_COLUMNS } },
  });
  for (const notice of unseen) {
    const current = fromEventDateColumns(notice.releaseEvent);
    if (isSameDate(current, fromJson(notice.oldDate))) {
      await tx.dateNotice.delete({ where: { id: notice.id } });
    } else if (!isSameDate(current, fromJson(notice.newDate))) {
      await tx.dateNotice.update({ where: { id: notice.id }, data: { newDate: toJson(current) } });
    }
  }
}

/** Moves the notices of an event that is being merged away. Someone with one on both keeps one, unseen if either is. */
export async function mergeDateNotices(tx: Prisma.TransactionClient, dropId: string, keepId: string): Promise<void> {
  for (const notice of await tx.dateNotice.findMany({ where: { releaseEventId: dropId } })) {
    const own = await tx.dateNotice.findUnique({
      where: { userId_releaseEventId: { userId: notice.userId, releaseEventId: keepId } },
    });
    if (own && (own.displayedAt === null || notice.displayedAt !== null)) continue;
    if (own) await tx.dateNotice.delete({ where: { id: own.id } });
    await tx.dateNotice.update({ where: { id: notice.id }, data: { releaseEventId: keepId } });
  }
}

/** The most one banner shows. Any more wait for the next visit. */
export const MAX_NOTICES_SHOWN = 100;

/** The notices this person hasn't been shown, oldest first. */
export async function listUnseenNotices(userId: string) {
  const notices = await prisma.dateNotice.findMany({
    where: { userId, displayedAt: null, releaseEvent: { archivedAt: null } },
    orderBy: { createdAt: "asc" },
    take: MAX_NOTICES_SHOWN,
    include: { releaseEvent: { select: EVENT_NAME_FIELDS } },
  });
  return notices.map(({ releaseEvent, ...notice }) => ({
    id: notice.id,
    updatedAt: notice.updatedAt,
    eventId: notice.releaseEventId,
    event: releaseEvent,
    from: fromJson(notice.oldDate),
    to: fromJson(notice.newDate),
  }));
}

/** Records that these were on screen. `updatedAt` must match, so a move that arrived meanwhile is still shown. */
export async function markNoticesDisplayed(userId: string, shown: { id: string; updatedAt: Date }[], now: Date) {
  await prisma.$transaction(
    shown.map(({ id, updatedAt }) =>
      prisma.dateNotice.updateMany({ where: { id, userId, updatedAt, displayedAt: null }, data: { displayedAt: now } }),
    ),
  );
}
