import { prisma } from "@/lib/prisma";
import type { UserRole } from "@/app/generated/prisma/client";
import { JOB_NAME, LOCK_SCOPE_KEY, LOCK_TTL_MS, startIngest, type IngestTotals } from "@/lib/ingest/orchestrate";
import { runMonthlyCleanup, type CleanupOutcome } from "@/lib/ingest/cleanup";
import * as coverageRepo from "@/data/ingest/coverageRepo";
import * as ingestRepo from "@/data/ingest/ingestRepo";
import { evaluateFreshness, PROVIDER_STALE_AFTER_HOURS, runProviderFreshnessAlarmPass } from "@/lib/ingest/freshness";
import { replayRun, retryRun } from "@/lib/ingest/replay";
import {
  fromEventDateColumns,
  type CandidateDate,
  type RunDiffChange,
  type SerializedDate,
} from "@/lib/ingest/types";
import { logEvent } from "@/lib/logger";

export async function listPackagesWithInstalls() {
  return prisma.tcgProfilePackage.findMany({
    include: { installs: { include: { _count: { select: { productSets: true } } } } },
    orderBy: { name: "asc" },
  });
}

export async function toggleInstallEnabled(installId: string, enabled: boolean) {
  return prisma.tcgProfileInstall.update({
    where: { id: installId },
    data: { enabled },
  });
}

/**
 * Enables the install and, if it has no product sets yet, creates one
 * placeholder set so the install isn't empty in the UI while the admin
 * waits on real data. The next ingest run supersedes this placeholder with
 * real discovered product sets; it is never overwritten automatically
 * before that.
 */
export async function enableAndSeedInstall(installId: string) {
  const install = await prisma.tcgProfileInstall.update({
    where: { id: installId },
    data: { enabled: true },
    include: { _count: { select: { productSets: true } } },
  });

  if (install._count.productSets === 0) {
    await prisma.productSet.create({
      data: {
        tcgProfileInstallId: installId,
        code: `PLACEHOLDER-${installId}`,
        name: "Placeholder product set (awaiting crawler data)",
        meta: { placeholder: true },
      },
    });
  }

  return install;
}

export async function listUsers() {
  return prisma.user.findMany({ orderBy: { createdAt: "asc" } });
}

export async function getUserRole(userId: string): Promise<UserRole> {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { role: true } });
  return user.role;
}

export async function setUserRole(userId: string, role: UserRole) {
  return prisma.user.update({ where: { id: userId }, data: { role } });
}

export async function setUserActive(userId: string, active: boolean) {
  return prisma.user.update({ where: { id: userId }, data: { active } });
}

/**
 * Manual override, independent of the real Stripe billing in
 * data/billing/billingRepo.ts. Setting premiumOverride alongside isPremium
 * tells the webhook (syncSubscriptionFromStripe/clearSubscription) to leave
 * isPremium alone on future subscription events, so this grant survives a
 * routine renewal/cancellation webhook until the user completes a real
 * checkout (which clears the override) or an admin toggles it again.
 */
export async function setUserPremium(userId: string, isPremium: boolean) {
  return prisma.user.update({ where: { id: userId }, data: { isPremium, premiumOverride: true } });
}

export async function listScanRuns(installId?: string) {
  return prisma.scanRun.findMany({
    where: installId ? { scopeId: installId } : undefined,
    orderBy: { createdAt: "desc" },
    take: 50,
  });
}

/**
 * Fire-and-forget, mirroring app/api/ingest/run/route.ts's own trigger: a
 * full rescan can take tens of seconds, and this is called directly from a
 * Server Action awaited by the browser (SystemTab.tsx) -- awaiting it here
 * risks the request outliving the reverse proxy's read timeout even though
 * the scan itself would have succeeded. startIngest's ScanRun row is what
 * the admin System tab already polls, so there's nothing this loses except
 * the immediate result, which the return value below still reports (a
 * double-click or two admins racing the same install now surfaces as
 * `started: false` rather than a silent no-op).
 */
export async function triggerRescan(installId: string): Promise<{ started: boolean; reason?: string }> {
  const result = await startIngest({ scope: { scopeType: "INSTALL", scopeId: installId }, trigger: "MANUAL" });
  if (!result.started) {
    return { started: false, reason: result.reason };
  }

  result.completed.catch((error) => {
    logEvent({
      action: "admin.triggerRescan.background",
      tcgProfileInstallId: installId,
      scanRunId: result.scanRunId,
      outcome: "error",
      error: error instanceof Error ? error.message : String(error),
    });
  });
  return { started: true };
}

/**
 * Runs the monthly cleanup now, by the same rules, even if this month's is done.
 * Under the ingest lock, because it deletes what a run would be reading. Admins
 * are told of the result by the next ingest run's alert.
 */
export async function triggerCleanup(): Promise<CleanupOutcome | { status: "BUSY" }> {
  const lock = await ingestRepo.acquireJobLock(JOB_NAME, LOCK_SCOPE_KEY, LOCK_TTL_MS);
  if (!lock) return { status: "BUSY" };
  try {
    return await runMonthlyCleanup({ now: new Date(), force: true });
  } finally {
    await ingestRepo.releaseJobLock(JOB_NAME, LOCK_SCOPE_KEY, lock.ownerId);
  }
}

// ---------------------------------------------------------------------------
// v2 ingest: provider health, replay/retry, freshness alarms
//
// Phases 1-4 record all of this (ProviderRun, ProviderEtag, ProviderAlarm) and
// nothing displayed it. The reads live here rather than in the component, so
// the System tab stays a rendering concern -- same split as the rest of this
// file.
// ---------------------------------------------------------------------------

export type ProviderRunSummary = {
  providerKey: string;
  status: string;
  candidates: number;
  error: string | null;
  startedAt: Date;
  finishedAt: Date | null;
  durationMs: number | null;
};

/**
 * Whether a run's providers all worked, all failed, or -- the case worth
 * naming -- some of each.
 *
 * PARTIAL exists because ScanRun.status cannot express it: a run where four
 * providers succeeded and one failed is stored as SUCCEEDED (deliberately; see
 * orchestrate.ts's finalize comment), and reading that as "fine" is how a
 * provider stays broken for a fortnight. Reading it as "failed" is no better,
 * because it invites an operator to re-run the four that worked. So the
 * distinction is computed here and shown as its own state.
 */
export type RunHealthStatus = "OK" | "PARTIAL" | "FAILED" | "NO_PROVIDERS";

export type IngestRunHealth = {
  id: string;
  scopeType: string;
  scopeId: string | null;
  status: string;
  trigger: string;
  retryOfRunId: string | null;
  createdAt: Date;
  finishedAt: Date | null;
  providerRuns: ProviderRunSummary[];
  providerHealth: RunHealthStatus;
  /** Only the latest run can be replayed or retried; older data has been superseded (lib/ingest/replay.ts). */
  isLatest: boolean;
  /** Whether any provider FAILED, i.e. whether "Retry failed" has anything to do. */
  hasFailedProviders: boolean;
  /** Aggregate counts Apply recorded for this run (see orchestrate.ts's IngestTotals). Null for a run from before totals existed. */
  totals: IngestTotals | null;
  /** Derived from this run's RunDiff -- null when the run recorded no diff (e.g. it errored before Apply). */
  diffSummary: RunDiffSummary | null;
};

export type RunDiffSummary = {
  totalChanges: number;
  /** Events that did not exist before this run -- statusBefore is null exactly when applyOne saw no prior PublishedState. */
  newEvents: number;
  /** Events whose status became CONFIRMED this run, having not already been CONFIRMED. */
  newlyConfirmed: number;
};

/** Narrows ScanRun.totals (a nullable Json column) to IngestTotals. Malformed or pre-totals rows read as null rather than throwing. */
function toIngestTotals(totals: unknown): IngestTotals | null {
  if (!totals || typeof totals !== "object") return null;
  return totals as IngestTotals;
}

function toRunDiffChanges(changes: unknown): RunDiffChange[] {
  return Array.isArray(changes) ? (changes as RunDiffChange[]) : [];
}

function summarizeRunDiff(changes: RunDiffChange[]): RunDiffSummary {
  return {
    totalChanges: changes.length,
    newEvents: changes.filter((change) => change.statusBefore === null).length,
    newlyConfirmed: changes.filter(
      (change) => change.statusAfter === "CONFIRMED" && change.statusBefore !== "CONFIRMED",
    ).length,
  };
}

function healthFor(providerRuns: ProviderRunSummary[]): RunHealthStatus {
  if (providerRuns.length === 0) return "NO_PROVIDERS";
  const failed = providerRuns.filter((run) => run.status === "FAILED").length;
  if (failed === 0) return "OK";
  return failed === providerRuns.length ? "FAILED" : "PARTIAL";
}

/**
 * Recent ScanRuns with each run's per-provider outcome attached.
 *
 * ProviderRun has no Prisma relation to ScanRun (it is keyed by a plain
 * scanRunId string -- see schema.prisma), so this is two queries joined in
 * memory rather than an `include`.
 */
export async function listIngestRunHealth(limit = 10): Promise<IngestRunHealth[]> {
  const runs = await prisma.scanRun.findMany({ orderBy: { createdAt: "desc" }, take: limit });
  if (runs.length === 0) return [];

  const runIds = runs.map((run) => run.id);
  const [latestRunId, providerRuns, runDiffs] = await Promise.all([
    ingestRepo.getLatestIngestRunId(),
    prisma.providerRun.findMany({
      where: { scanRunId: { in: runIds } },
      orderBy: [{ providerKey: "asc" }],
    }),
    prisma.runDiff.findMany({ where: { scanRunId: { in: runIds } } }),
  ]);

  const byRun = new Map<string, ProviderRunSummary[]>();
  for (const row of providerRuns) {
    const list = byRun.get(row.scanRunId) ?? [];
    list.push({
      providerKey: row.providerKey,
      status: row.status,
      candidates: row.candidates,
      error: row.error,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
      durationMs: row.finishedAt ? row.finishedAt.getTime() - row.startedAt.getTime() : null,
    });
    byRun.set(row.scanRunId, list);
  }

  const diffByRun = new Map(
    runDiffs.map((row) => [row.scanRunId, summarizeRunDiff(toRunDiffChanges(row.changes))]),
  );

  return runs.map((run) => {
    const rows = byRun.get(run.id) ?? [];
    return {
      id: run.id,
      scopeType: run.scopeType,
      scopeId: run.scopeId,
      status: run.status,
      trigger: run.trigger,
      retryOfRunId: run.retryOfRunId,
      createdAt: run.createdAt,
      finishedAt: run.finishedAt,
      providerRuns: rows,
      providerHealth: healthFor(rows),
      isLatest: run.id === latestRunId,
      hasFailedProviders: rows.some((row) => row.status === "FAILED"),
      totals: toIngestTotals(run.totals),
      diffSummary: diffByRun.get(run.id) ?? null,
    };
  });
}

/** Cron fires the v2 pipeline daily (see ops/trigger-ingest.sh); this is a day plus a buffer before the "last scheduled run" banner reads as stale rather than merely "not yet due". */
export const SCHEDULED_RUN_STALE_HOURS = 26;

export type LastScheduledRun = {
  id: string;
  status: string;
  createdAt: Date;
  finishedAt: Date | null;
  totals: IngestTotals | null;
};

/**
 * The most recent cron-triggered run, looked up directly rather than read off
 * listIngestRunHealth's limited recent-runs list -- a burst of manual reruns
 * from the System tab must never push the one signal that actually answers
 * "is the droplet's cron firing" out of view.
 */
export async function getLastScheduledRun(): Promise<LastScheduledRun | null> {
  const run = await prisma.scanRun.findFirst({
    where: { trigger: "SCHEDULED" },
    orderBy: { createdAt: "desc" },
  });
  if (!run) return null;
  return {
    id: run.id,
    status: run.status,
    createdAt: run.createdAt,
    finishedAt: run.finishedAt,
    totals: toIngestTotals(run.totals),
  };
}

export type ProviderHealth = {
  providerKey: string;
  /** Last run in which the provider returned OK or NOT_MODIFIED. */
  lastOkAt: Date | null;
  hoursSinceOk: number | null;
  stale: boolean;
  /** The provider's most recent outcome, which can be worse than its last success suggests. */
  latestStatus: string | null;
  latestError: string | null;
  latestAt: Date | null;
  /** Non-null when an alarm is currently standing for this provider. */
  alarm: { openedAt: Date; notifiedAt: Date } | null;
};

/** The threshold the UI quotes, re-exported so the tab never restates the number itself. */
export const PROVIDER_STALE_HOURS = PROVIDER_STALE_AFTER_HOURS;

/**
 * Per-provider freshness for the System tab: when each provider last returned
 * usable data, what it did most recently, and whether an alarm is standing.
 *
 * Freshness is recomputed here with the same pure function the alarm pass uses
 * (evaluateFreshness) rather than read off ProviderAlarm, so the tab shows the
 * live condition even before anything has run the alarm pass -- the alarm row
 * only ever answers "has anyone been told".
 */
export async function listProviderHealth(now: Date = new Date()): Promise<ProviderHealth[]> {
  const [timestamps, latestRuns, alarms] = await Promise.all([
    ingestRepo.getProviderRunTimestamps(),
    ingestRepo.getLatestProviderRuns(),
    ingestRepo.listProviderAlarms(),
  ]);

  const latestByKey = new Map(latestRuns.map((row) => [row.providerKey, row]));
  const alarmByKey = new Map(alarms.filter((row) => row.clearedAt === null).map((row) => [row.providerKey, row]));

  return evaluateFreshness(timestamps, now).map((freshness) => {
    const latest = latestByKey.get(freshness.providerKey);
    const alarm = alarmByKey.get(freshness.providerKey);
    return {
      providerKey: freshness.providerKey,
      lastOkAt: freshness.lastOkAt,
      hoursSinceOk: freshness.hoursSinceOk,
      stale: freshness.stale,
      latestStatus: latest?.status ?? null,
      latestError: latest?.error ?? null,
      latestAt: latest?.startedAt ?? null,
      alarm: alarm ? { openedAt: alarm.openedAt, notifiedAt: alarm.notifiedAt } : null,
    };
  });
}

/** The open gaps for the System tab, oldest first (lib/ingest/coverage.ts). */
export async function listCoverageGaps() {
  const gaps = await coverageRepo.listOpenGaps();
  return gaps.map(({ id, check, summary, openedAt }) => ({ id, check, summary, openedAt }));
}

/**
 * Re-runs Normalize -> Apply over the latest run's stored payloads. No network I/O of
 * any kind (lib/ingest/replay.ts), which is the whole point: it answers "what
 * would today's code have concluded from that day's bytes".
 *
 * Awaited rather than fired into the background, unlike triggerRescan: a replay
 * does no fetching, so it is bounded by database work and returns in about as
 * long as a page render.
 */
export async function triggerIngestReplay(runId: string) {
  return replayRun(runId);
}

/** Re-fetches only the providers that FAILED in a run, merges them into it, and replays. This one does touch the network. */
export async function triggerIngestRetry(runId: string) {
  return retryRun(runId);
}

export async function triggerFreshnessAlarmPass() {
  return runProviderFreshnessAlarmPass();
}

// ---------------------------------------------------------------------------
// v2 ingest: decision log
// ---------------------------------------------------------------------------

export type ReviewClaim = {
  index: number;
  origin: string;
  tier: string;
  date: SerializedDate;
  /** Calendar days the date has stood, or null on rows that predate counting in days. */
  heldDays: number | null;
  seenInCurrentRun: boolean;
  lastSeenAt: string;
  url?: string;
};

export type DecisionLogItem = {
  id: string;
  reason: string;
  /** What the gate decided and why, in its own words. Null on rows that predate it recording that. */
  summary: string | null;
  createdAt: Date;
  /** Null while the issue still holds. */
  resolvedAt: Date | null;
  /** How it ended. */
  resolvedNote: string | null;
  eventId: string;
  eventType: string;
  eventRegion: string;
  eventStatus: string;
  isManualOverride: boolean;
  gameName: string;
  productSetName: string | null;
  productSetCode: string | null;
  /** What the calendar shows right now, read from the event row rather than from the stored detail. */
  currentDate: CandidateDate | null;
  publishedDate: SerializedDate | null;
  proposedDate: SerializedDate | null;
  gapDays: number | null;
  claims: ReviewClaim[];
};

/** The decision log: what the gate has doubts about now, then what it had doubts about and how that ended. */
export async function listDecisionLog(): Promise<DecisionLogItem[]> {
  const items = await ingestRepo.listReviewItems();

  return items.map((item) => {
    // A row with an older shape shows with its claims missing rather than
    // failing the whole tab.
    const detail = ingestRepo.reviewDetailOf(item.detail);
    const claims = Array.isArray(detail.claims) ? detail.claims : [];
    const currentDate = fromEventDateColumns(item.releaseEvent);
    return {
      id: item.id,
      reason: item.reason,
      summary: item.summary,
      createdAt: item.createdAt,
      resolvedAt: item.resolvedAt,
      resolvedNote: item.resolvedNote,
      eventId: item.releaseEvent.id,
      eventType: item.releaseEvent.type,
      eventRegion: item.releaseEvent.region,
      eventStatus: item.releaseEvent.status,
      isManualOverride: item.releaseEvent.isManualOverride,
      gameName: item.releaseEvent.productSet.install.package.name,
      productSetName: item.releaseEvent.productSet.name,
      productSetCode: item.releaseEvent.productSet.code,
      currentDate: currentDate.kind === "TBD" ? null : currentDate,
      publishedDate: detail.publishedDate ?? null,
      proposedDate: detail.proposedDate ?? null,
      gapDays: typeof detail.gapDays === "number" ? detail.gapDays : null,
      claims: claims.map((claim, index) => ({
        index,
        origin: claim.origin,
        tier: claim.tier,
        date: claim.date,
        heldDays: claim.heldDays ?? null,
        seenInCurrentRun: claim.seenInCurrentRun,
        lastSeenAt: claim.lastSeenAt,
        url: claim.url,
      })),
    };
  });
}

// ---------------------------------------------------------------------------
// News feed (backlog item 26): source health for the admin System tab.
// ---------------------------------------------------------------------------

export type NewsSourceHealth = {
  id: string;
  label: string;
  tier: string;
  enabled: boolean;
  lastFetchedAt: Date | null;
  lastError: string | null;
  itemCount: number;
};

/** One row per NewsFeedSource with its latest fetch outcome and how many items it's produced -- the news-pipeline analogue of listProviderHealth above. */
export async function listNewsSourceHealth(): Promise<NewsSourceHealth[]> {
  const sources = await prisma.newsFeedSource.findMany({
    include: { _count: { select: { items: true } } },
    orderBy: { label: "asc" },
  });

  return sources.map((source) => ({
    id: source.id,
    label: source.label,
    tier: source.tier,
    enabled: source.enabled,
    lastFetchedAt: source.lastFetchedAt,
    lastError: source.lastError,
    itemCount: source._count.items,
  }));
}

export async function toggleNewsSourceEnabled(sourceId: string, enabled: boolean) {
  return prisma.newsFeedSource.update({
    where: { id: sourceId },
    data: { enabled },
  });
}
