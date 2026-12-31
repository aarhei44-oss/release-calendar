import type { ReleaseStatus } from "@/app/generated/prisma/client";

/**
 * A single notable thing that happened to a release event during a scan --
 * either it's brand new, its status progressed (RUMORED->ANNOUNCED-> etc.,
 * driven by fresh source claims), it crossed into RELEASED via the
 * date-based lifecycle pass, or its date moved. Collected during an ingest run
 * (lib/ingest/orchestrate.ts) and
 * fanned out to subscribed users' alert channels (email, Discord) once the
 * scan finishes.
 */
export type ScanChange = {
  installId: string;
  eventId: string;
  gameName: string;
  productSetName: string;
  status: ReleaseStatus;
  kind: "created" | "status_changed" | "released" | "date_changed";
  previousStatus?: ReleaseStatus;
  /** date_changed only: the dates in words. No previous one means the event had none. */
  previousDate?: string;
  date?: string;
};

/** A change for one person only: two followers of one event may have been shown different dates. */
export type PersonalChange = { userId: string; change: ScanChange };

export function describeChange(change: ScanChange): string {
  if (change.kind === "created") return `new release tracked (${change.status})`;
  if (change.kind === "released") return "is now released";
  if (change.kind === "date_changed") {
    return change.previousDate ? `date changed: ${change.previousDate} -> ${change.date}` : `now has a date: ${change.date}`;
  }
  return change.previousStatus
    ? `status changed: ${change.previousStatus} -> ${change.status}`
    : `status changed to ${change.status}`;
}
