import * as dateNoticesRepo from "@/data/notifications/dateNoticesRepo";
import type { DateMove, FollowedDate } from "@/data/notifications/dateNoticesRepo";
import { formatEventDate } from "@/app/calendar/eventDisplay";
import { eventFullTitle } from "@/app/calendar/mapEvents";
import { hasDate, isSameDate, toEventDateColumns, type CandidateDate } from "@/lib/ingest/types";
import type { PersonalChange } from "./types";

/**
 * Telling followers that an event's date moved.
 *
 * Found by comparing what every followed event showed before a run with what it
 * shows after it, rather than from the gate's verdicts, because dates also move
 * outside the gate: by a merge, and for prereleases computed from a release date.
 */

/** Pure: which follows had their date change. `mergedInto` maps an event that was merged away to the one that stayed. */
export function findDateMoves(
  before: FollowedDate[],
  after: FollowedDate[],
  mergedInto: ReadonlyMap<string, string>,
  repairedEventIds: ReadonlySet<string> = new Set(),
): DateMove[] {
  const shown = new Map<string, FollowedDate>();
  for (const follow of before) {
    const key = `${follow.userId}\0${mergedInto.get(follow.eventId) ?? follow.eventId}`;
    // Someone who followed both copies of a merged event compares the surviving one with itself.
    if (!shown.has(key) || !mergedInto.has(follow.eventId)) shown.set(key, follow);
  }

  return after.flatMap(({ userId, eventId, date, hidden }) => {
    const old = shown.get(`${userId}\0${eventId}`);
    if (!old || hidden || isSameDate(old.date, date)) return [];
    // Undoing a wrong cancellation is not news, whatever else it corrects.
    if (old.status === "CANCELLED" || repairedEventIds.has(eventId)) return [];
    return [{ userId, eventId, from: old.date, to: date }];
  });
}

export function describeDate(date: CandidateDate | null): string {
  return formatEventDate(toEventDateColumns(date));
}

/** Stores a notice for everyone whose followed event moved since `before`, and returns the alerts to send about it. */
export async function recordDateMoves(
  before: FollowedDate[],
  now: Date,
  repairedEventIds?: ReadonlySet<string>,
): Promise<PersonalChange[]> {
  const after = await dateNoticesRepo.listFollowedDates();
  const moves = findDateMoves(before, after, await dateNoticesRepo.listMergedEvents(), repairedEventIds);
  await dateNoticesRepo.saveDateMoves(moves, now);

  const names = await dateNoticesRepo.listEventNames([...new Set(moves.map((move) => move.eventId))]);
  const eventById = new Map(names.map((event) => [event.id, event]));
  return moves.flatMap(({ userId, eventId, from, to }) => {
    const event = eventById.get(eventId);
    if (!event) return [];
    return [
      {
        userId,
        change: {
          installId: event.productSet.tcgProfileInstallId,
          eventId,
          gameName: event.productSet.install.package.name,
          productSetName: eventFullTitle(event),
          status: event.status,
          kind: "date_changed" as const,
          previousDate: hasDate(from) ? describeDate(from) : undefined,
          date: describeDate(to),
        },
      },
    ];
  });
}
