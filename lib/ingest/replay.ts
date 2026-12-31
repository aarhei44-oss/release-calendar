import type { Prisma } from "@/app/generated/prisma/client";
import * as ingestRepo from "@/data/ingest/ingestRepo";
import { syncUnseenNotices } from "@/data/notifications/dateNoticesRepo";
import { logEvent } from "@/lib/logger";
import {
  emptyTotals,
  everyProviderFailed,
  JOB_NAME,
  LOCK_SCOPE_KEY,
  LOCK_TTL_MS,
  runStagesFromPayloads,
  type IngestTotals,
} from "./orchestrate";
import { getProvider } from "./providers/registry";
import type { FetchContext } from "./providers/types";

/**
 * Replay: re-derive a run's conclusions from the bytes it stored, and repair a
 * run whose providers partly failed.
 *
 * The two operations look similar and are deliberately different in one
 * respect. `replayRun` performs **no network I/O at all** -- not a conditional
 * GET, not a HEAD, nothing. That is the property that makes it useful: a
 * parser fix or a gate-rule change can be tried against real stored bytes
 * and the only thing that varies is our code. `retryRun` is the one that is
 * allowed to talk to the network, and only to the providers that produced
 * nothing at all last time.
 *
 * Both work on the latest run only. An older run's evidence has been superseded,
 * and applying it again would put old dates back on the calendar.
 */

/**
 * Stages the pipeline can be resumed from. Only Fetch is excluded: replay's
 * whole premise is that Fetch already happened.
 */
export type ReplayStage = "normalize" | "identity" | "gate" | "apply";

export type ReplayOptions = {
  /** Replay only these providers' payloads; all of the run's payloads when omitted. */
  providers?: string[];
  /**
   * Which stage to resume from.
   *
   * Only RawPayload is persisted between stages -- the intermediate
   * Candidate/ResolvedCandidate/Verdict sets are not, on purpose: storing them
   * would create a second source of truth that could disagree with the bytes.
   * Because stages 2-6 are pure and cheap, resuming "from the gate" is
   * implemented by re-deriving Normalize and Identity first, which is free and
   * gives the same answer by construction. So this option is recorded and
   * logged but does not currently change what runs; it exists so a caller can
   * state intent, and so a later phase that does memoize a stage has a
   * parameter to honour.
   */
  fromStage?: ReplayStage;
  now?: Date;
};

export type ReplayResult = { scanRunId: string; totals: IngestTotals };

/**
 * Re-runs Normalize -> Apply over a stored run.
 *
 * Convergent by construction: claims are keyed (scanRunId, origin,
 * releaseEventId, entry), so a replay overwrites its own previous claims rather than
 * stacking new ones, and every verdict is a pure function of that claim set.
 * Replaying the same run any number of times therefore lands in the same
 * database state as replaying it once.
 */
export async function replayRun(runId: string, options: ReplayOptions = {}): Promise<ReplayResult> {
  return withLatestRun(runId, (run) => replayLocked(run, options));
}

type StoredRun = NonNullable<Awaited<ReturnType<typeof ingestRepo.getIngestRun>>>;

/** Runs `work` under the ingest lock, having checked under it that this is still the latest run. */
async function withLatestRun<T>(runId: string, work: (run: StoredRun) => Promise<T>): Promise<T> {
  const run = await ingestRepo.getIngestRun(runId);
  if (!run) throw new Error(`No such run: ${runId}`);

  const lock = await ingestRepo.acquireJobLock(JOB_NAME, LOCK_SCOPE_KEY, LOCK_TTL_MS);
  if (!lock) throw new Error("a scan is already running");
  try {
    if ((await ingestRepo.getLatestIngestRunId()) !== runId) {
      throw new Error("Only the latest run can be replayed or retried: a newer run has superseded this one's data.");
    }
    return await work(run);
  } finally {
    await ingestRepo.releaseJobLock(JOB_NAME, LOCK_SCOPE_KEY, lock.ownerId);
  }
}

async function replayLocked(run: StoredRun, options: ReplayOptions): Promise<ReplayResult> {
  const start = Date.now();
  const now = options.now ?? new Date();
  const runId = run.id;

  // Scoped to the run's own scope, not to "everything enabled now" -- a
  // replay must reproduce the run, and widening its scope after the fact
  // would let it pass judgement over installs the original run never looked at.
  const installs = await ingestRepo.getInstallsForScan(run.scopeType, run.scopeId ?? undefined);

  // diffChanges is discarded here on purpose: replaying a run re-derives its
  // conclusions from stored bytes, but must never re-fire the subscriber/
  // follower "new release" notifications that a live run sends for the same
  // diff (see orchestrate.ts's executeIngest, the only caller that dispatches
  // them) -- a replay can happen any number of times, days or weeks later.
  // releasedEvents is dropped for the same reason: a replay must not re-announce
  // a release. Nor does it tell followers about a moved date.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- destructured purely to drop it, see comment above
  const { diffChanges: _diffChanges, releasedEvents: _releasedEvents, repairedEventIds: _repaired, ...stageTotals } = await runStagesFromPayloads({
    scanRunId: runId,
    now,
    installs,
    providerKeys: options.providers,
  });
  const totals: IngestTotals = { ...emptyTotals(), ...stageTotals };

  // Creates nothing: a notice still waiting to be seen must not give a date this replay replaced.
  await syncUnseenNotices().catch((error) => {
    logEvent({
      action: "ingest.syncUnseenNotices",
      scanRunId: runId,
      outcome: "error",
      error: error instanceof Error ? error.message : String(error),
    });
  });

  logEvent({
    action: "ingest.replayRun",
    scanRunId: runId,
    fromStage: options.fromStage ?? "normalize",
    providers: options.providers?.join(",") ?? "all",
    durationMs: Date.now() - start,
    outcome: "success",
    ...totals,
  });
  return { scanRunId: runId, totals };
}

export type RetryResult = ReplayResult & {
  refetched: string[];
  stillFailing: string[];
};

/**
 * Re-fetches exactly the providers that FAILED in a run, merges the fresh
 * payloads into that same run, and replays it.
 *
 * Providers that succeeded are never re-requested. That is a courtesy to the
 * upstreams, but mostly it is correctness: their stored bytes are what the
 * run's existing claims were derived from, and re-fetching them would quietly
 * turn a repair into a different run whose diff no longer explains what
 * changed.
 *
 * The retry writes into the original run rather than creating a sibling, and
 * records its own ScanRun row stamped with `retryOfRunId` purely as
 * provenance, so the run history shows that a repair happened without the
 * repaired data living somewhere else.
 */
export async function retryRun(
  runId: string,
  options: { now?: Date; fetchImpl?: typeof globalThis.fetch } = {},
): Promise<RetryResult> {
  // Locked before the first request, so a scan starting meanwhile can't fetch
  // the same pages or write the same run.
  return withLatestRun(runId, (run) => retryLocked(run, options));
}

async function retryLocked(
  run: StoredRun,
  options: { now?: Date; fetchImpl?: typeof globalThis.fetch },
): Promise<RetryResult> {
  const runId = run.id;
  const now = options.now ?? new Date();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const failedKeys = await ingestRepo.getFailedProviderKeys(runId);
  const refetched: string[] = [];
  const stillFailing: string[] = [];

  for (const key of failedKeys) {
    const provider = getProvider(key);
    if (!provider) {
      stillFailing.push(key);
      continue;
    }
    const startedAt = new Date();
    const ctx: FetchContext = {
      scanRunId: runId,
      // Neither the stored ETag nor the stored hash: the previous attempt
      // produced no body, so an "unchanged" answer would leave the run with the
      // same hole it started with while looking like a success.
      etag: null,
      contentHash: null,
      fetch: fetchImpl,
      now,
    };

    try {
      const payload = await provider.fetch(ctx);
      if (payload.status === "NOT_MODIFIED" || (payload.status === "OK" && payload.body.length === 0)) {
        throw new Error("the retry was answered with no content");
      }
      await ingestRepo.saveRawPayload({ ...payload, scanRunId: runId });
      await ingestRepo.recordProviderRun({
        scanRunId: runId,
        providerKey: provider.key,
        status: payload.status,
        etag: payload.etag,
        error: payload.error,
        startedAt,
        finishedAt: new Date(),
      });
      if (payload.status === "FAILED") stillFailing.push(key);
      else refetched.push(key);
    } catch (error) {
      stillFailing.push(key);
      await ingestRepo.recordProviderRun({
        scanRunId: runId,
        providerKey: provider.key,
        status: "FAILED",
        error: error instanceof Error ? error.message : String(error),
        startedAt,
        finishedAt: new Date(),
      });
    }
  }

  const replayed = await replayLocked(run, { now });

  // A run marked FAILED because no provider worked is one no longer.
  if (run.status === "FAILED" && refetched.length > 0 && !(await everyProviderFailed(runId))) {
    await ingestRepo.finalizeIngestRun(runId, {
      status: "SUCCEEDED",
      totals: replayed.totals as unknown as Prisma.InputJsonValue,
    });
  }

  // Provenance row: what was repaired, and from which run.
  await ingestRepo.createIngestRun({
    scopeType: run.scopeType,
    scopeId: run.scopeId ?? undefined,
    trigger: "MANUAL",
    retryOfRunId: runId,
  }).then((retryRow) =>
    ingestRepo.finalizeIngestRun(retryRow.id, {
      status: stillFailing.length === 0 ? "SUCCEEDED" : "FAILED",
      totals: { refetched, stillFailing } as unknown as Prisma.InputJsonValue,
    }),
  );

  logEvent({
    action: "ingest.retryRun",
    scanRunId: runId,
    refetched: refetched.join(",") || "none",
    stillFailing: stillFailing.join(",") || "none",
    outcome: stillFailing.length === 0 ? "success" : "partial",
  });

  return { ...replayed, refetched, stillFailing };
}
