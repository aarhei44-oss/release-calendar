import * as cleanupRepo from "@/data/ingest/cleanupRepo";
import type { CleanupCounts } from "@/data/ingest/cleanupRepo";
import * as coverageRepo from "@/data/ingest/coverageRepo";
import * as ingestRepo from "@/data/ingest/ingestRepo";
import * as mergeRepo from "@/data/ingest/mergeRepo";
import { logEvent } from "@/lib/logger";
import { dispatchAdminAlarm, type AdminAlarm } from "@/lib/notifications/dispatch";
import { runProviderFreshnessAlarmPass, type FreshnessAlarmResult } from "./freshness";
import type { RunDiffChange } from "./types";

/**
 * Tells admins what an ingest run decided: at most one message per run, each
 * issue once when it starts and once when it ends.
 *
 * Nothing in the message needs an answer. What is still unannounced is read from
 * the decision log rather than from the run in hand, so a run that died before
 * this pass, or a replay (which sends nothing), leaves its news for the next one.
 */

export type AlertItem = Awaited<ReturnType<typeof ingestRepo.getUnannouncedReviewItems>>[number];

export type AlertCleanup = Pick<
  Awaited<ReturnType<typeof cleanupRepo.getUnannouncedCleanups>>[number],
  "cutoff" | "status" | "counts" | "note"
>;

export type AlertMerge = Omit<Awaited<ReturnType<typeof mergeRepo.getUnannouncedMerges>>[number], "id">;

export type AlertGap = Omit<Awaited<ReturnType<typeof coverageRepo.getUnannouncedGaps>>[number], "id">;

export type AlertInput = {
  items: AlertItem[];
  /** What the calendar may be missing (lib/ingest/coverage.ts). */
  gaps: AlertGap[];
  /** Cleanups admins haven't heard about: normally none, and one on the first run of a month. */
  cleanups: AlertCleanup[];
  /** Duplicate products merged since the last message. */
  merges: AlertMerge[];
  /** Releases marked cancelled this run, by name. */
  cancelled: string[];
  freshness: Pick<FreshnessAlarmResult, "alarmLines" | "recovered">;
};

/** Discord cuts a message at 2,000 characters, so a busy night lists the first few of each kind and counts the rest. */
const MAX_LINES_PER_SECTION = 10;

const TITLES: Record<string, { started: string; ended: string }> = {
  LARGE_SHIFT: { started: "Big date moves, waiting 3 days", ended: "Big date moves, settled" },
  CONFLICT: { started: "New date conflicts", ended: "Date conflicts over" },
  REMOVED_FROM_OFFICIAL: {
    started: "Gone from the official page (possible cancellation)",
    ended: "Gone from the official page, over",
  },
};
const OTHER_TITLE = { started: "Other issues", ended: "Other issues, closed" };

const GAP_TITLES: Record<AlertGap["check"], { started: string; ended: string }> = {
  PARTIAL_FAILURE: { started: "Sources that can only partly be read", ended: "Partly read sources, over" },
  SUDDEN_DROP: { started: "Sources that suddenly list far fewer products", ended: "Sudden drops, over" },
  EMPTY_GAME: { started: "Games with nothing upcoming", ended: "Games with nothing upcoming, over" },
  MISSING_FROM_OFFICIAL: {
    started: "On TCGplayer for a week, but not on the official page",
    ended: "Missing from the official page, over",
  },
};

function nameOf(item: AlertItem): string {
  const type = item.eventType === "SHELF" ? "" : `, ${item.eventType.toLowerCase()}`;
  const region = item.eventRegion === "GLOBAL" ? "" : `, ${item.eventRegion}`;
  return `${item.productSetName} (${item.gameName}${type}${region})`;
}

function describeCleanup({ cutoff, status, counts, note }: AlertCleanup): string {
  const before = cutoff.toISOString().slice(0, 10);
  if (status !== "SUCCEEDED") {
    const what = status === "REFUSED" ? "stopped" : "failed";
    return `Releases before ${before}: ${what}, nothing was deleted, because ${note ?? "of an unknown error"}. The next run tries again.`;
  }
  const c = counts as CleanupCounts;
  return (
    `Permanently deleted ${c.datedEvents} releases from before ${before} and ${c.undatedEvents} undated ones no source lists, ` +
    `with ${c.userRows} comments, notes, follows, reactions and dismissals; ` +
    `${c.productSets} products, ${c.payloads} stored pages and ${c.runs} old runs.`
  );
}

function describeMerge({ productSetName, gameName, fromName, fromCode, evidence }: AlertMerge): string {
  const from = fromName && fromName !== productSetName ? `, was also "${fromName}" [${fromCode}]` : "";
  return `${productSetName} (${gameName})${from}: ${evidence}.`;
}

/** Pure: the message for one run, or null when there is nothing to say. */
export function buildAdminAlert({ items, gaps, cleanups, merges, cancelled, freshness }: AlertInput): AdminAlarm | null {
  const sections: { title: string; lines: string[] }[] = [{ title: "Marked cancelled", lines: cancelled }];

  for (const reason of ["REMOVED_FROM_OFFICIAL", "LARGE_SHIFT", "CONFLICT", null]) {
    const ofReason = items.filter((item) => (reason ? item.reason === reason : !(item.reason in TITLES)));
    const titles = reason ? TITLES[reason] : OTHER_TITLE;
    sections.push({
      title: titles.started,
      lines: ofReason
        .filter((item) => item.resolvedAt === null)
        .map((item) => `${nameOf(item)}: ${item.summary ?? "no details recorded"}`),
    });
    sections.push({
      title: titles.ended,
      lines: ofReason
        .filter((item) => item.resolvedAt !== null)
        .map((item) => `${nameOf(item)}: ${item.resolvedNote ?? "ended"}`),
    });
  }
  sections.push({ title: "Duplicate products merged", lines: merges.map(describeMerge) });
  sections.push({ title: "Monthly cleanup", lines: cleanups.map(describeCleanup) });
  sections.push({ title: "Sources that can't be read", lines: freshness.alarmLines });
  sections.push({ title: "Sources working again", lines: freshness.recovered });
  for (const [check, titles] of Object.entries(GAP_TITLES)) {
    const ofCheck = gaps.filter((gap) => gap.check === check);
    sections.push({ title: titles.started, lines: ofCheck.filter((gap) => !gap.closedAt).map((gap) => gap.summary) });
    sections.push({
      title: titles.ended,
      lines: ofCheck.filter((gap) => gap.closedAt).map((gap) => gap.closedNote ?? gap.summary),
    });
  }

  const filled = sections.filter((section) => section.lines.length > 0);
  if (filled.length === 0) return null;

  const count = filled.reduce((sum, section) => sum + section.lines.length, 0);
  return {
    subject: `Release Watcher: ${count} ingest ${count === 1 ? "update" : "updates"}`,
    body: [
      ...filled.flatMap(({ title, lines }) => [
        `${title} (${lines.length}):`,
        ...lines.slice(0, MAX_LINES_PER_SECTION).map((line) => `- ${line}`),
        ...(lines.length > MAX_LINES_PER_SECTION ? [`- and ${lines.length - MAX_LINES_PER_SECTION} more`] : []),
        "",
      ]),
      "Nothing needs a decision. Details are in the admin Decisions and System tabs.",
    ].join("\n"),
  };
}

export async function runAdminAlertPass(params: { now: Date; changes: RunDiffChange[] }): Promise<AdminAlarm | null> {
  const { now, changes } = params;
  const freshness = await runProviderFreshnessAlarmPass({ now, notify: false });
  const items = await ingestRepo.getUnannouncedReviewItems();
  const cancelledIds = changes
    .filter((change) => change.statusAfter === "CANCELLED" && change.statusBefore !== "CANCELLED")
    .map((change) => change.releaseEventId);
  const cancelled = (await ingestRepo.getChangeContextForEvents(cancelledIds)).map(
    (context) => `${context.productSetName} (${context.gameName})`,
  );

  const cleanups = await cleanupRepo.getUnannouncedCleanups();
  const merges = await mergeRepo.getUnannouncedMerges();

  const gaps = await coverageRepo.getUnannouncedGaps();

  const alert = buildAdminAlert({ items, gaps, cleanups, merges, cancelled, freshness });
  if (alert) await dispatchAdminAlarm(alert);
  await ingestRepo.markReviewItemsAnnounced(
    items.map((item) => ({ id: item.id, ended: item.resolvedAt !== null })),
    now,
  );
  await cleanupRepo.markCleanupsAnnounced(
    cleanups.map((cleanup) => cleanup.id),
    now,
  );
  await mergeRepo.markMergesAnnounced(
    merges.map((merge) => merge.id),
    now,
  );
  await coverageRepo.markGapsAnnounced(gaps, now);
  logEvent({ action: "ingest.adminAlertPass", outcome: "success", announced: items.length, sent: alert !== null });
  return alert;
}
