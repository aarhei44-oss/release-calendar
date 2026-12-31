import { randomUUID } from "node:crypto";
import type {
  Prisma,
  ProductImageKind,
  ReleaseStatus,
  ScanScopeType,
  ScanTrigger,
} from "@/app/generated/prisma/client";
import * as cleanupRepo from "@/data/ingest/cleanupRepo";
import * as ingestRepo from "@/data/ingest/ingestRepo";
import { listFollowedDates, type FollowedDate } from "@/data/notifications/dateNoticesRepo";
import { logEvent } from "@/lib/logger";
import { recordDateMoves } from "@/lib/notifications/dateMoves";
import { dispatchScanChangeNotifications } from "@/lib/notifications/dispatch";
import type { PersonalChange, ScanChange } from "@/lib/notifications/types";
import { runAdminAlertPass } from "./alerts";
import { applyVerdicts, type ApplyItem, type OpenReviewItem } from "./apply";
import { buildStandingClaims, type OriginReads } from "./claims";
import { findReturning, runMonthlyCleanup } from "./cleanup";
import { isRecentEnough } from "./cutoff";
import { countProducts, runCoverageChecks } from "./coverage";
import { derivePrereleaseEvents, replaceHiddenPrereleases } from "./derivePrereleases";
import { evaluateGate } from "./gate";
import { collectAmbiguousCodes, collectListedIds, normalizeSetCode, resolveSetIdentity } from "./identity";
import { mergeDuplicateProducts } from "./merge";
import { chooseNaming } from "./naming";
import { normalizePayload, normalizeRun, type NormalizeResult } from "./normalize";
import { runReleaseLifecycle, type ReleasedEvent } from "./releaseLifecycle";
import { toScanChanges } from "./notifications";
import { expectedPrereleaseDates, type PrereleaseProduct } from "./prerelease";
import { getProvider, providersForGames } from "./providers/registry";
import type { FetchContext, Provider } from "./providers/types";
import {
  ORIGINS,
  type Candidate,
  deserializeDate,
  type CandidateDate,
  type Origin,
  type PendingMove,
  type RawPayloadRecord,
  type ResolvedCandidate,
  type RunDiffChange,
} from "./types";

/**
 * Wires the six stages: Fetch -> Normalize -> Identity -> Gate -> Apply -> Diff.
 *
 * Only the Fetch loop below touches the network, and it does nothing with what
 * it fetches except hash it, gzip it and write it down. Everything after
 * `runStagesFromPayloads` is a pure-ish function of stored bytes plus the
 * database's current state, which is what lets lib/ingest/replay.ts re-run the
 * back five stages over an old run with the network unplugged.
 */

export const LOCK_TTL_MS = 10 * 60 * 1000;

/**
 * Every run, retry and replay takes this one lock, whatever its scope. A
 * one-game run and a full one touch the same providers and events, so letting
 * them overlap would let each judge a half-written version of the other.
 */
export const LOCK_SCOPE_KEY = "global";

/**
 * Historically the *same* job name the now-retired v1 crawler used, so the
 * two pipelines contended for one lock per scope and could never run against
 * the same install at once while both existed -- they wrote overlapping rows
 * (ProductSet, ReleaseEvent, SourceClaim), and a concurrent v1 scan
 * recomputing confidence from a half-written v2 claim set would have produced
 * a state neither pipeline's rules describe. Kept as "crawler" rather than
 * renamed post-cutover: it's just a string key into JobLock, and renaming it
 * would only risk a stale lock row under the old name outliving a deploy.
 */
export const JOB_NAME = "crawler";

const FETCH_CONCURRENCY = 4;

/**
 * Invents a code for a ProductSet whose only candidate so far has none, so
 * `create` can satisfy the NOT NULL/unique column. Not a guess at the
 * product's real code -- codeIsSynthetic marks it so identity.ts's code tier
 * never treats it as one -- so a random suffix is fine; readability would
 * buy nothing since no source is ever expected to agree with it.
 */
function synthesizeProductSetCode(name: string): string {
  const slug = name
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "")
    .slice(0, 24);
  return `SYN-${slug || "SET"}-${randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`;
}

export type IngestTotals = {
  providersFetched: number;
  providersFailed: number;
  candidates: number;
  parseErrors: number;
  eventsPublished: number;
  eventsHeld: number;
  eventsFlagged: number;
  eventsStale: number;
  claimsWritten: number;
  reviewItemsOpened: number;
  productSetsCreated: number;
  /** Duplicate products merged into another one (lib/ingest/merge.ts). */
  productSetsMerged: number;
  /**
   * Sets whose image/description was filled in this run (see enrichProductSet).
   * Expected to spike once on the first run after a new origin starts supplying
   * one and sit at zero afterwards -- a number that stays high run after run
   * means something is overwriting rather than filling.
   */
  productSetsEnriched: number;
  /**
   * Prerelease events written from a game's schedule rather than a source
   * (lib/ingest/derivePrereleases.ts), and events retracted because their
   * anchor shelf date stopped being confirmed. Unlike productSetsEnriched
   * these are *restated* every run, so `prereleasesDerived` sits at roughly the
   * number of confirmed upcoming sets in scheduled games rather than falling to
   * zero -- it is a level, not a delta. `prereleasesRetracted` is the one to
   * watch: a spike means shelf dates lost their CONFIRMED status en masse,
   * which is far more likely to be an ingest problem than a wave of delays.
   */
  prereleasesDerived: number;
  prereleasesRetracted: number;
  /**
   * Events moved to RELEASED this run because their date passed
   * (lib/ingest/releaseLifecycle.ts). Roughly the number of sets that shipped
   * since the last run -- one nightly, a handful on a busy Friday -- except on the
   * first run after the pass shipped, which backfills all of history at once.
   */
  eventsReleased: number;
  errors: number;
};

export type IngestResult =
  | { skipped: true; reason: string }
  | { skipped: false; scanRunId: string; totals: IngestTotals };

export function emptyTotals(): IngestTotals {
  return {
    providersFetched: 0,
    providersFailed: 0,
    candidates: 0,
    parseErrors: 0,
    eventsPublished: 0,
    eventsHeld: 0,
    eventsFlagged: 0,
    eventsStale: 0,
    claimsWritten: 0,
    reviewItemsOpened: 0,
    productSetsCreated: 0,
    productSetsMerged: 0,
    productSetsEnriched: 0,
    prereleasesDerived: 0,
    prereleasesRetracted: 0,
    eventsReleased: 0,
    errors: 0,
  };
}

export type RunIngestParams = {
  scope: { scopeType: ScanScopeType; scopeId?: string };
  trigger: ScanTrigger;
  /** Injected for determinism and testability; nothing downstream reads the clock itself. */
  now?: Date;
  /** Injected so the Fetch stage's network access is a parameter rather than an ambient capability. */
  fetchImpl?: typeof globalThis.fetch;
};

/**
 * What `startIngest` hands back: either the run refused to start (the lock is
 * held) or it has started, and the caller may either await `completed` or walk
 * away with the id.
 *
 * The split exists for the cron trigger in app/api/ingest/run/route.ts. A full
 * run takes tens of seconds, which is longer than a cron client (or a reverse
 * proxy) is willing to hold a connection open, so the handler needs the
 * ScanRun id *before* the pipeline finishes -- and the id only exists after the
 * lock has been taken and the row written. Splitting there, rather than
 * polling for the row the way tests have to, keeps "did it start" and "is
 * something else already running" exact answers instead of guesses.
 */
export type StartIngestResult =
  | { started: false; reason: string }
  | { started: true; scanRunId: string; completed: Promise<IngestResult> };

/**
 * Takes the lock, writes the ScanRun row, and returns as soon as both are
 * done -- the remaining stages run on the returned promise.
 *
 * The caller owns that promise: nothing here attaches a handler to it, so a
 * fire-and-forget caller must `.catch()` it or Node will report an unhandled
 * rejection. `runIngest` below awaits it, which is why its behaviour is
 * unchanged.
 */
export async function startIngest(params: RunIngestParams): Promise<StartIngestResult> {
  const start = Date.now();
  const { scopeType, scopeId } = params.scope;

  const lock = await ingestRepo.acquireJobLock(JOB_NAME, LOCK_SCOPE_KEY, LOCK_TTL_MS);
  if (!lock) {
    logEvent({
      action: "ingest.runIngest",
      scopeType,
      scopeId,
      trigger: params.trigger,
      durationMs: Date.now() - start,
      outcome: "skipped",
    });
    return { started: false, reason: "a scan is already running" };
  }

  const scanRun = await ingestRepo.createIngestRun({ scopeType, scopeId, trigger: params.trigger });
  return {
    started: true,
    scanRunId: scanRun.id,
    completed: executeIngest(params, scanRun.id, lock.ownerId, start),
  };
}

export async function runIngest(params: RunIngestParams): Promise<IngestResult> {
  const started = await startIngest(params);
  if (!started.started) return { skipped: true, reason: started.reason };
  return started.completed;
}

/** Stages 1-6 for a run whose lock is already held and whose ScanRun row already exists. Always releases the lock. */
async function executeIngest(
  params: RunIngestParams,
  scanRunId: string,
  lockOwnerId: string,
  start: number,
): Promise<IngestResult> {
  const now = params.now ?? new Date();
  const { scopeType, scopeId } = params.scope;
  const totals = emptyTotals();
  /** What followers were shown until now. Null once compared with what this run leaves. */
  let followed: FollowedDate[] | null = null;

  try {
    // ---- The month's cleanup, if no run has done it yet. ----
    // Before anything is fetched, and for every game whatever this run's scope.
    await runMonthlyCleanup({ now });

    const installs = await ingestRepo.getInstallsForScan(scopeType, scopeId);
    const installIds = installs.map((install) => install.id);
    totals.errors += await replaceHiddenPrereleases({ installIds, now, scanRunId }).catch((error) => {
      logFailure("ingest.replaceHiddenPrereleases", scanRunId, error);
      return 1;
    });

    // After those, before anything can move a date.
    followed = await listFollowedDates().catch((error) => {
      logFailure("ingest.listFollowedDates", scanRunId, error);
      return null;
    });

    const games = installs.map((install) => install.package.slug);
    const providers = providersForGames(games);

    // ---- Stage 1: Fetch. The only network I/O in the pipeline. ----
    await mapWithConcurrency(providers, FETCH_CONCURRENCY, async (provider) => {
      const outcome = await fetchProvider(provider, scanRunId, now, params.fetchImpl ?? globalThis.fetch);
      if (outcome === "failed") totals.providersFailed += 1;
      else totals.providersFetched += 1;
    });

    // ---- Stages 2-6, from what Fetch wrote down. ----
    const { diffChanges, releasedEvents, repairedEventIds, ...stageTotals } = await runStagesFromPayloads({ scanRunId, now, installs });
    Object.assign(totals, stageTotals, {
      providersFetched: totals.providersFetched,
      providersFailed: totals.providersFailed,
      errors: totals.errors + stageTotals.errors,
    });
    const dateMoves = await noticeDateMoves(scanRunId, followed, now, repairedEventIds);
    followed = null;

    // A run where some providers failed is a *partial*, not a failure: the
    // successes have already been applied, and marking the whole run FAILED
    // would both discard that fact and invite an operator to re-run the
    // providers that worked. retryRun exists precisely to repair the rest.
    // A run where *every* provider failed learned nothing, so it is a failure,
    // and must not move the public "last checked" time.
    await ingestRepo.finalizeIngestRun(scanRunId, {
      status: (await everyProviderFailed(scanRunId)) ? "FAILED" : "SUCCEEDED",
      totals: totals as unknown as Prisma.InputJsonValue,
    });

    // ---- Admin alerts: at most one message per run. ----
    // Runs after finalize, and swallows its own errors, because it is
    // observability rather than pipeline work: a notification transport failing
    // must never turn a run that produced good data into a FAILED one.
    await runAdminAlertPass({ now, changes: diffChanges }).catch((error) =>
      logFailure("ingest.adminAlertPass", scanRunId, error),
    );

    // ---- Subscriber/follower notifications: at most one message each per run. ----
    // Same placement and reasoning as the admin alerts above. Deliberately *not*
    // inside runStagesFromPayloads (shared with replay.ts's replayRun/retryRun)
    // -- replaying a past run must never re-fire "new release" emails for
    // something that already happened.
    await notifyOfChanges(scanRunId, diffChanges, releasedEvents, dateMoves);

    logEvent({
      action: "ingest.runIngest",
      scanRunId,
      scopeType,
      scopeId,
      trigger: params.trigger,
      durationMs: Date.now() - start,
      outcome: "success",
      ...totals,
    });
    return { skipped: false, scanRunId, totals };
  } catch (error) {
    // A run can move dates and then fail. The next one would find nothing left to
    // compare them with, so followers are told now.
    if (followed) await notifyOfChanges(scanRunId, [], [], await noticeDateMoves(scanRunId, followed, now));
    await ingestRepo.finalizeIngestRun(scanRunId, {
      status: "FAILED",
      totals: totals as unknown as Prisma.InputJsonValue,
    });
    logEvent({
      action: "ingest.runIngest",
      scanRunId,
      scopeType,
      scopeId,
      trigger: params.trigger,
      durationMs: Date.now() - start,
      outcome: "error",
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  } finally {
    await ingestRepo.releaseJobLock(JOB_NAME, LOCK_SCOPE_KEY, lockOwnerId);
  }
}

function logFailure(action: string, scanRunId: string, error: unknown): void {
  logEvent({ action, scanRunId, outcome: "error", error: error instanceof Error ? error.message : String(error) });
}

/** Stores a notice for each follower whose event moved. Never throws, for the same reason the alert passes don't. */
async function noticeDateMoves(
  scanRunId: string,
  before: FollowedDate[] | null,
  now: Date,
  repairedEventIds?: ReadonlySet<string>,
): Promise<PersonalChange[]> {
  if (!before || before.length === 0) return [];
  return recordDateMoves(before, now, repairedEventIds).catch((error) => {
    logFailure("ingest.recordDateMoves", scanRunId, error);
    return [];
  });
}

/** Whether no provider in this run produced anything usable: each one either failed to fetch or would not parse. */
export async function everyProviderFailed(scanRunId: string): Promise<boolean> {
  const runs = await ingestRepo.getProviderRuns(scanRunId);
  return runs.length > 0 && runs.every((run) => run.status === "FAILED" || run.status === "DEGRADED");
}

// ---------------------------------------------------------------------------
// Stage 1: Fetch
// ---------------------------------------------------------------------------

/**
 * Fetches one provider and writes its payload and ProviderRun row *before*
 * anything tries to interpret the bytes. That ordering is the replay
 * substrate's entire contract: a response that crashes the parser is still on
 * disk afterwards, which is the difference between "fix the parser and replay"
 * and "wait a day and hope the site sends the same thing".
 */
async function fetchProvider(
  provider: Provider,
  scanRunId: string,
  now: Date,
  fetchImpl: typeof globalThis.fetch,
): Promise<"ok" | "failed"> {
  const startedAt = new Date();
  const stored = await ingestRepo.getProviderEtag(provider.key);
  const ctx: FetchContext = {
    scanRunId,
    etag: stored?.etag ?? null,
    contentHash: stored?.contentHash ?? null,
    fetch: fetchImpl,
    now,
  };

  try {
    const payload = await provider.fetch(ctx);
    await ingestRepo.saveRawPayload(payload);
    await ingestRepo.recordProviderRun({
      scanRunId,
      providerKey: provider.key,
      status: payload.status,
      etag: payload.etag,
      error: payload.error,
      startedAt,
      finishedAt: new Date(),
    });
    // Only advance the conditional-GET state on a fetch that actually
    // produced something. Storing an ETag for a failed request would make the
    // next run send If-None-Match for a body we never received and treat the
    // resulting 304 as "nothing changed".
    if (payload.status === "OK" || payload.status === "DEGRADED") {
      await ingestRepo.upsertProviderEtag({
        providerKey: provider.key,
        etag: payload.etag ?? null,
        contentHash: payload.contentHash,
        lastFetchedAt: payload.fetchedAt,
      });
    }
    return payload.status === "FAILED" ? "failed" : "ok";
  } catch (error) {
    await ingestRepo.recordProviderRun({
      scanRunId,
      providerKey: provider.key,
      status: "FAILED",
      error: error instanceof Error ? error.message : String(error),
      startedAt,
      finishedAt: new Date(),
    });
    logEvent({
      action: "ingest.fetchProvider",
      scanRunId,
      providerKey: provider.key,
      outcome: "error",
      error: error instanceof Error ? error.message : String(error),
    });
    return "failed";
  }
}

/**
 * Re-exported from lib/ingest/fetch.ts, where it now lives beside the rest of
 * the Fetch stage's framing. Kept exported here because it was part of this
 * module's surface first, and because a provider importing it from the
 * orchestrator would close an import cycle (orchestrate -> registry ->
 * provider -> orchestrate).
 */
export { packPayloadBody } from "./fetch";

// ---------------------------------------------------------------------------
// Stages 2-6
// ---------------------------------------------------------------------------

type InstallForScan = { id: string; package: { slug: string } };

export type StageTotals = Omit<IngestTotals, "providersFetched" | "providersFailed">;

/**
 * Runs Normalize -> Identity -> Gate -> Apply -> Diff over a run's stored
 * payloads.
 *
 * Shared verbatim between a live run and a replay, which is the point: if the
 * replay path were a separate implementation, "replaying a run reproduces it"
 * would be a claim about two code paths staying in sync rather than a fact
 * about one.
 */
export async function runStagesFromPayloads(params: {
  scanRunId: string;
  now: Date;
  installs: InstallForScan[];
  /** Narrows which providers' payloads are read (replayRun's `providers` option). */
  providerKeys?: string[];
}): Promise<StageTotals & { diffChanges: RunDiffChange[]; releasedEvents: ReleasedEvent[]; repairedEventIds: ReadonlySet<string> }> {
  const { scanRunId, now, installs } = params;
  const totals: StageTotals = {
    candidates: 0,
    parseErrors: 0,
    eventsPublished: 0,
    eventsHeld: 0,
    eventsFlagged: 0,
    eventsStale: 0,
    claimsWritten: 0,
    reviewItemsOpened: 0,
    productSetsCreated: 0,
    productSetsMerged: 0,
    productSetsEnriched: 0,
    prereleasesDerived: 0,
    prereleasesRetracted: 0,
    eventsReleased: 0,
    errors: 0,
  };

  const stored = await ingestRepo.getRawPayloads(scanRunId, params.providerKeys);
  const payloads: RawPayloadRecord[] = stored.map((row) => ({
    scanRunId: row.scanRunId,
    providerKey: row.providerKey,
    contentHash: row.contentHash,
    body: row.body,
    fetchedAt: row.fetchedAt,
    // Payload rows are only written for fetches that produced a body; the
    // ProviderRun row carries the real status, and Normalize only needs to
    // know "there is something here to parse".
    status: "OK",
  }));

  // Payloads stored on an earlier run that some install has yet to read with
  // today's parser. Read now, exactly as if they had just arrived.
  const reads = await ingestRepo.getProviderReads(installs.map((install) => install.id));
  let unread = await loadUnreadPayloads({ installs, reads, fetched: payloads, providerKeys: params.providerKeys });

  // ---- Stage 2: Normalize ----
  const { candidates, errors, problems, candidatesByProvider } = normalizeRun(payloads, getProvider);
  const fetchedNow = new Set(candidatesByProvider.keys());
  const productCounts = countProducts({ providerKeys: fetchedNow, candidates, problems });
  for (const { payload, installs: readers } of unread) {
    const reread = normalizeRun([payload], getProvider);
    const games = new Set(readers.map((install) => install.package.slug));
    candidates.push(...reread.candidates.filter((candidate) => games.has(candidate.game)));
    errors.push(...reread.errors);
    problems.push(...reread.problems);
    for (const key of reread.candidatesByProvider.keys()) candidatesByProvider.set(key, reread.candidates.length);
  }
  // Providers whose current page was read, whichever run stored it. The fallbacks
  // below stand in for a page that can't be, so they say nothing about it.
  const currentlyRead = new Set(candidatesByProvider.keys());
  const fallbacks = await loadLastReadablePayloads({
    installs,
    reads,
    parsed: new Set(candidatesByProvider.keys()),
    providerKeys: params.providerKeys,
  });
  for (const { entry, candidates: found } of fallbacks) {
    // In place of the page that wouldn't parse, which must stay unread.
    unread = [...unread.filter((other) => other.provider.key !== entry.provider.key), entry];
    candidates.push(...found);
    candidatesByProvider.set(entry.provider.key, found.length);
  }
  totals.candidates = candidates.length;
  totals.parseErrors = errors.length;
  const alreadyFailed = new Set(await ingestRepo.getFailedProviderKeys(scanRunId));
  for (const error of errors) {
    logEvent({ action: "ingest.normalize", scanRunId, providerKey: error.providerKey, path: error.path, outcome: "error", error: error.message });
    // A provider whose payload would not parse is degraded, not failed: its
    // bytes are on disk, so a fixed parser can replay them. If tonight's fetch
    // failed as well, FAILED stays on record so a retry still fetches it.
    if (alreadyFailed.has(error.providerKey)) continue;
    await ingestRepo
      .recordProviderRun({
        scanRunId,
        providerKey: error.providerKey,
        status: "DEGRADED",
        error: error.message,
        startedAt: now,
        finishedAt: now,
      })
      .catch(() => {
        totals.errors += 1;
      });
  }
  // The Fetch stage's recordProviderRun necessarily wrote 0 -- parsing hadn't
  // happened yet -- so backfill the real count for every provider that
  // actually parsed this run. A provider absent here was NOT_MODIFIED, sent an
  // empty body, or errored (handled above via DEGRADED's own 0), so its row is
  // correctly left alone rather than overwritten with a stale zero.
  for (const [providerKey, count] of candidatesByProvider) {
    if (!fetchedNow.has(providerKey)) continue; // re-read from an earlier run's payload
    await ingestRepo
      .updateProviderRunCandidateCount({
        scanRunId,
        providerKey,
        candidates: count,
        productCounts: productCounts.get(providerKey),
      })
      .catch(() => {
        totals.errors += 1;
      });
  }

  // ---- Stage 2b: presentational backfill from providers that didn't change. ----
  // Deliberately before Identity, and deliberately not part of it: this fills
  // image/description columns only, from providers this run had nothing new
  // from. See enrichFromUnchangedProviders for why that is a stage at all.
  await enrichFromUnchangedProviders({
    installs,
    parsed: new Set(candidatesByProvider.keys()),
    totals,
  });

  const items: ApplyItem[] = [];
  const installIds = installs.map((install) => install.id);

  // ---- Stage 3, per install: Identity ----
  const work: GateWork[] = [];
  const readsByInstall = new Map<string, InstallReads>();
  const unreadableRows = new Map<string, Set<Origin>>();
  const returning = findReturning(candidates, await cleanupRepo.listDeletedReleases(), now);
  for (const install of installs) {
    const forInstall = candidates.filter((candidate) => candidate.game === install.package.slug);
    readsByInstall.set(
      install.id,
      summarizeReads({
        install,
        reads,
        payloads,
        unread,
        parsed: new Set(candidatesByProvider.keys()),
        originsWithCandidates: new Set(forInstall.map((candidate) => candidate.origin)),
      }),
    );

    // Providers drop old rows as of the day their page was fetched. A page read
    // from storage may be older than the last cleanup, so the cutoff is applied
    // again as of this run. After the reads above, because a page that lists
    // only old products has still been read.
    const current = forInstall.filter(
      (candidate) => isRecentEnough(candidate.date, now) && !returning.has(candidate),
    );
    // Before matching, so tonight's listings land on the merged product. Its
    // events are then judged on both products' standing claims.
    const merges = await mergeDuplicateProducts({
      installId: install.id,
      candidates: current,
      loadContext: () => ingestRepo.getIdentityContext(install.id),
      now,
    });
    totals.productSetsMerged += merges.merged;
    totals.errors += merges.errors;
    await collectUnreadableRows(install.id, problems, unreadableRows);
    if (current.length === 0) continue;

    const { resolved, newlyPinned } = await resolveInstallCandidates(install.id, current, totals);
    // Checked again, because a merge or a match can show a listing to be another
    // id of a product whose release was deleted for its age.
    await cleanupRepo.rememberForNewPins(newlyPinned, now);
    const returningToo = findReturning(resolved, await cleanupRepo.listDeletedReleases(), now);
    const accepted = resolved.filter((candidate) => !returningToo.has(candidate));
    for (const group of groupResolvedCandidates(accepted).values()) work.push({ install, group });
  }

  // Shelf dates as they stand going into the gate, so rule G8 has an anchor even
  // for a product whose shelf date nothing reported this time. Overlaid below
  // with this run's own shelf verdicts, which is why the groups are gated
  // shelf-first.
  const shelfAnchors = await loadShelfAnchors(installIds);

  // Every other live event is judged too, on the claims that still stand. That
  // is what keeps an official date in place on a night its page didn't change,
  // and lets a big move be applied once it has stood long enough.
  const installById = new Map(installs.map((install) => [install.id, install]));
  const mentioned = new Set(
    work.map(({ group }) => eventGroupKey(group.productSetId, group.type, group.region)),
  );
  for (const event of await ingestRepo.getIngestTrackedEvents(installIds)) {
    const install = installById.get(event.productSet.tcgProfileInstallId);
    if (!install) continue;
    const { productSetId, type, region } = event;
    // A mentioned key is judged through findOrCreateReleaseEvent, which picks
    // its oldest event. Any second event on the same key is judged by its id.
    const covered = mentioned.has(eventGroupKey(productSetId, type, region));
    work.push({ install, group: { productSetId, type, region, entries: [] }, eventId: event.id, onlyIfUnseen: covered });
  }

  // ---- Stage 4: Gate ----
  const openItems = new Map<string, OpenReviewItem[]>();
  for (const item of await ingestRepo.getOpenReviewItems(installIds)) {
    openItems.set(item.releaseEventId, [...(openItems.get(item.releaseEventId) ?? []), item]);
  }

  const failedInstallIds = new Set<string>();
  const seenEventIds = new Set<string>();
  const failedKeys = new Set<string>();
  for (const { install, group, eventId, onlyIfUnseen } of orderShelfFirst(work)) {
    const key = eventGroupKey(group.productSetId, group.type, group.region);
    // An event whose own group failed is left as it is, not judged without its claims.
    if (onlyIfUnseen && eventId && (seenEventIds.has(eventId) || failedKeys.has(key))) continue;
    try {
      // Only PRERELEASE groups get expected dates, and only where the game
      // publishes a schedule; everywhere else this is empty and G8 is inert.
      const expectedDates =
        group.type === "PRERELEASE"
          ? expectedDatesForAnchor(install.package.slug, shelfAnchors.get(anchorKey(group.productSetId, group.region)))
          : [];

      const item = await gateGroup({
        group,
        eventId,
        now,
        expectedDates,
        reads: readsByInstall.get(install.id)?.byOrigin ?? new Map(),
        unreadable: unreadableRows.get(group.productSetId),
        openItems,
      });
      seenEventIds.add(item.releaseEventId);
      items.push(item);

      // A shelf verdict reached this run supersedes the stored anchor for any
      // prerelease group still to come. Without this, a set whose street date
      // is confirmed for the first time today would not get its prerelease
      // until tomorrow's run, purely because the two were read in the wrong
      // order.
      if (group.type === "SHELF") {
        const stored = shelfAnchors.get(anchorKey(group.productSetId, group.region));
        shelfAnchors.set(anchorKey(group.productSetId, group.region), {
          status: item.verdict.status,
          date: item.verdict.date,
          // The verdict changes a date, never what kind of product this is. A set
          // created in this very run has no stored anchor, so ask the database.
          product: stored?.product ?? (await ingestRepo.getPrereleaseProduct(group.productSetId)) ?? { code: null, name: null },
        });
      }
    } catch (error) {
      totals.errors += 1;
      failedInstallIds.add(install.id);
      failedKeys.add(key);
      logEvent({
        action: "ingest.gateGroup",
        scanRunId,
        productSetId: group.productSetId,
        outcome: "error",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // ---- Stages 5 & 6: Apply and Diff ----
  const applied = await applyVerdicts({ scanRunId, now, items });
  totals.eventsPublished = applied.published;
  totals.eventsHeld = applied.held;
  totals.eventsFlagged = applied.flagged;
  totals.eventsStale = applied.stale;
  totals.claimsWritten = applied.claimsWritten;
  totals.reviewItemsOpened = applied.reviewItemsOpened;
  totals.errors += applied.errors;

  // ---- Record what was read. ----
  // Last, and only for installs where everything was written: from here on this
  // run's claims are the standing ones and the earlier ones are superseded. An
  // install with an error keeps its old standing claims, and reads the same
  // payload again next run.
  for (const install of installs) {
    if (failedInstallIds.has(install.id) || applied.errors > 0) continue;
    const { readNow, byOrigin } = readsByInstall.get(install.id)!;
    if (readNow.length === 0) continue;
    await ingestRepo.deleteUnrestatedClaims({
      scanRunId,
      tcgProfileInstallId: install.id,
      origins: [...byOrigin].filter(([, origin]) => origin.readNow).map(([origin]) => origin),
      restated: new Set(
        items.flatMap((item) =>
          item.claims.map((claim) => `${claim.origin}\0${item.releaseEventId}\0${claim.entry ?? 0}`),
        ),
      ),
    });
    for (const { provider, payloadRunId } of readNow) {
      await ingestRepo.recordProviderRead({
        providerKey: provider.key,
        tcgProfileInstallId: install.id,
        scanRunId,
        payloadRunId,
        parserVersion: parserVersionOf(provider),
        readAt: now,
      });
    }
  }

  // ---- Stage 5b: derived prereleases. ----
  // After Apply, deliberately: it restates dates the gate has just settled, so
  // it has to read them settled. See lib/ingest/derivePrereleases.ts.
  //
  // Its changes stay out of `diffChanges`, which is what drives subscriber
  // email (notifyOfChanges). A derived prerelease is arithmetic on a shelf date
  // the subscriber was already told about, so mailing it as separate news would
  // double every announcement. Whoever follows the prerelease itself is told
  // when it moves (lib/notifications/dateMoves.ts).
  const derived = await derivePrereleaseEvents({ installIds, now, scanRunId });
  totals.prereleasesDerived = derived.written;
  totals.prereleasesRetracted = derived.retracted;
  totals.errors += derived.errors;

  // ---- Stage 5c: the release lifecycle. ----
  // After the derive pass so it sees derived rows written this run, and after
  // Apply so a date the gate just moved is judged at its new value. Like the
  // derive pass its changes stay out of `diffChanges`: those drive
  // "status changed" alerts, and a set shipping is announced by its own
  // "released" alert (toReleaseChanges), sent for recent releases only.
  const lifecycle = await runReleaseLifecycle({ installIds, now });
  totals.eventsReleased = lifecycle.released.length;
  totals.errors += lifecycle.errors;

  // ---- Stage 5d: is anything missing? ----
  // Last, so it sees the calendar as this run leaves it. It only records what it
  // finds, for the alert at the end of a live run, so a failure here is logged
  // and costs the run nothing.
  await runCoverageChecks({ now, scanRunId, installs, currentlyRead, productCounts, problems }).catch((error) => {
    logEvent({
      action: "ingest.coverageChecks",
      scanRunId,
      outcome: "error",
      error: error instanceof Error ? error.message : String(error),
    });
  });

  // Repairing a wrong cancellation is not news, and neither is the repaired
  // event then turning out to have shipped.
  const repaired = new Set(
    applied.diff.changes.filter((change) => change.statusBefore === "CANCELLED").map((change) => change.releaseEventId),
  );
  return {
    ...totals,
    diffChanges: applied.diff.changes,
    releasedEvents: lifecycle.released.filter((event) => !repaired.has(event.id)),
    repairedEventIds: repaired,
  };
}

// ---------------------------------------------------------------------------
// What was read, and whose claims stand
// ---------------------------------------------------------------------------

type ProviderReadRow = Awaited<ReturnType<typeof ingestRepo.getProviderReads>>[number];
type UnreadPayload = { provider: Provider; payload: RawPayloadRecord; installs: InstallForScan[] };

export function parserVersionOf(provider: Provider): number {
  return provider.parserVersion ?? 1;
}

/**
 * Finds stored payloads that some install has not read with the current parser,
 * for providers that returned nothing new this run.
 *
 * R1 says an unchanged page is not reprocessed, and it isn't: a payload is read
 * once per install and parser version. This covers what that leaves out -- a
 * parser fix, a game enabled since, a one-game run that fetched a page all
 * games share, and a run that died between storing a payload and using it.
 */
async function loadUnreadPayloads(params: {
  installs: InstallForScan[];
  reads: ProviderReadRow[];
  fetched: RawPayloadRecord[];
  providerKeys?: string[];
}): Promise<UnreadPayload[]> {
  const { installs, reads, providerKeys } = params;
  if (installs.length === 0) return [];
  const fetched = new Set(params.fetched.filter((row) => row.body.length > 0).map((row) => row.providerKey));
  const unread: UnreadPayload[] = [];

  for (const provider of providersForGames(installs.map((install) => install.package.slug))) {
    if (fetched.has(provider.key)) continue;
    if (providerKeys && providerKeys.length > 0 && !providerKeys.includes(provider.key)) continue;
    const ref = await ingestRepo.getLatestStoredPayloadRef(provider.key);
    if (!ref) continue;
    const readers = installs.filter((install) => {
      if (!provider.games.includes(install.package.slug)) return false;
      const read = reads.find((row) => row.providerKey === provider.key && row.tcgProfileInstallId === install.id);
      return !read || read.payloadRunId !== ref.scanRunId || read.parserVersion !== parserVersionOf(provider);
    });
    if (readers.length === 0) continue;
    const row = await ingestRepo.getLatestStoredPayload(provider.key);
    if (row) unread.push({ provider, payload: { ...row, status: "OK" }, installs: readers });
  }
  return unread;
}

/** How many stored payloads to try before accepting that a provider has no readable last word. */
const READABLE_PAYLOAD_LOOKBACK = 10;

/**
 * For a provider that has never been recorded as read for some install and
 * whose current page can't be parsed: its newest stored payload that can be.
 *
 * What a page said before it broke still stands, and normally the claims of the
 * last read carry that. Without a read on record there is nothing to carry it,
 * so a page that broke just before reads were first recorded would lose its
 * official dates. The page still counts as unreadable: its error is reported,
 * and it is tried again every run.
 */
async function loadLastReadablePayloads(params: {
  installs: InstallForScan[];
  reads: ProviderReadRow[];
  parsed: Set<string>;
  providerKeys?: string[];
}): Promise<{ entry: UnreadPayload; candidates: Candidate[] }[]> {
  const { installs, reads, parsed, providerKeys } = params;
  const found: { entry: UnreadPayload; candidates: Candidate[] }[] = [];

  for (const provider of providersForGames(installs.map((install) => install.package.slug))) {
    if (parsed.has(provider.key)) continue;
    if (providerKeys && providerKeys.length > 0 && !providerKeys.includes(provider.key)) continue;
    const readers = installs.filter(
      (install) =>
        provider.games.includes(install.package.slug) &&
        !reads.some((row) => row.providerKey === provider.key && row.tcgProfileInstallId === install.id),
    );
    if (readers.length === 0) continue;

    const games = new Set(readers.map((install) => install.package.slug));
    for (const { id } of await ingestRepo.listStoredPayloadRefs(provider.key, READABLE_PAYLOAD_LOOKBACK)) {
      const row = await ingestRepo.getStoredPayload(id);
      if (!row) continue;
      const payload: RawPayloadRecord = { ...row, status: "OK" };
      const candidates = normalizeRun([payload], getProvider).candidates.filter((c) => games.has(c.game));
      if (candidates.length === 0) continue;
      found.push({ entry: { provider, payload, installs: readers }, candidates });
      break;
    }
  }
  return found;
}

type InstallReads = {
  /** Providers successfully read for this install in this pass, and the run whose payload each came from. */
  readNow: { provider: Provider; payloadRunId: string }[];
  byOrigin: Map<Origin, OriginReads>;
};

function summarizeReads(params: {
  install: InstallForScan;
  reads: ProviderReadRow[];
  payloads: RawPayloadRecord[];
  unread: UnreadPayload[];
  parsed: Set<string>;
  originsWithCandidates: Set<Origin>;
}): InstallReads {
  const { install, reads, payloads, unread, parsed, originsWithCandidates } = params;
  const result: InstallReads = { readNow: [], byOrigin: new Map() };

  for (const provider of providersForGames([install.package.slug])) {
    const last = reads.find((row) => row.providerKey === provider.key && row.tcgProfileInstallId === install.id);
    const fresh = payloads.find((row) => row.providerKey === provider.key && row.body.length > 0);
    const stored = unread.find((entry) => entry.provider.key === provider.key && entry.installs.includes(install));
    // Both exist only when tonight's page wouldn't parse and an older one stood in.
    const payloadRunId = stored?.payload.scanRunId ?? fresh?.scanRunId;
    // A page that parses but yields nothing at all for this game is a page that
    // changed shape, not a publisher dropping its whole line-up. Treated as not
    // read, so its earlier claims stand and it is tried again next run.
    const readNow =
      payloadRunId !== undefined && parsed.has(provider.key) && originsWithCandidates.has(provider.origin);
    if (readNow) result.readNow.push({ provider, payloadRunId });
    if (!readNow && !last) continue;

    const origin = result.byOrigin.get(provider.origin) ?? { readNow: false, standingRunIds: [], previousRunIds: [] };
    if (readNow) origin.readNow = true;
    else if (last) origin.standingRunIds.push(last.scanRunId);
    if (last) origin.previousRunIds.push(last.scanRunId);
    result.byOrigin.set(provider.origin, origin);
  }
  return result;
}

/**
 * Adds the products whose own row an origin couldn't be read for, by the ids the
 * parser could still make out. A row that never matched a product has no earlier
 * claim to keep, so an unknown id is simply not found.
 */
async function collectUnreadableRows(
  installId: string,
  problems: NormalizeResult["problems"],
  unreadable: Map<string, Set<Origin>>,
): Promise<void> {
  const ids = new Set(
    problems.flatMap(({ providerKey, externalIds }) =>
      (externalIds ?? []).map((externalId) => `${getProvider(providerKey)?.origin}\0${externalId}`),
    ),
  );
  if (ids.size === 0) return;
  for (const { origin, externalId, productSetId } of (await ingestRepo.getIdentityContext(installId)).identities) {
    if (!ids.has(`${origin}\0${externalId}`)) continue;
    unreadable.set(productSetId, (unreadable.get(productSetId) ?? new Set()).add(origin));
  }
}

// ---------------------------------------------------------------------------
// Shelf anchors, for gate rule G8
// ---------------------------------------------------------------------------

/** What a prerelease group needs to know about its product's shelf date. */
type ShelfAnchor = { status: ReleaseStatus; date: CandidateDate | null; product: PrereleaseProduct };

/** Same (productSet, region) scoping the event key uses -- a JP shelf date must not anchor a global prerelease. */
function anchorKey(productSetId: string, region: Candidate["region"]): string {
  return `${productSetId}\0${region}`;
}

async function loadShelfAnchors(installIds: string[]): Promise<Map<string, ShelfAnchor>> {
  const anchors = new Map<string, ShelfAnchor>();
  for (const anchor of await ingestRepo.getShelfAnchors(installIds)) {
    anchors.set(anchorKey(anchor.productSetId, anchor.region), {
      status: anchor.status,
      date: anchor.date,
      product: anchor.product,
    });
  }
  return anchors;
}

/**
 * The dates the game's schedule predicts, or none.
 *
 * The CONFIRMED bar is the same one the derivation pass uses: a schedule
 * computed from a date still under argument is not a check on anything, it just
 * launders the argument into a second event.
 */
function expectedDatesForAnchor(game: string, anchor: ShelfAnchor | undefined): CandidateDate[] {
  if (!anchor || (anchor.status !== "CONFIRMED" && anchor.status !== "RELEASED")) return [];
  return expectedPrereleaseDates(game, anchor.date, anchor.product);
}

/** One event to judge: candidates read this run, or (with `eventId`) a stored event none of them mentioned. */
type GateWork = {
  install: InstallForScan;
  group: EventGroup;
  eventId?: string;
  /** Skip if a candidate group turned out to be about this very event. */
  onlyIfUnseen?: boolean;
};

/**
 * SHELF first, everything else after, and within each the events this run read
 * about first. Only SHELF against the rest matters for the answer (a prerelease
 * is checked against its product's shelf verdict), so this is a stable partition
 * rather than a sort, which keeps a replay deterministic.
 */
function orderShelfFirst(work: GateWork[]): GateWork[] {
  return [...work.filter(({ group }) => group.type === "SHELF"), ...work.filter(({ group }) => group.type !== "SHELF")];
}

/**
 * Sends subscribers and followers everything this run has to tell them, in one
 * message each: new releases and status changes, sets that shipped, and, to
 * followers only, moved dates. Never throws.
 */
async function notifyOfChanges(
  scanRunId: string,
  diffChanges: RunDiffChange[],
  releasedEvents: ReleasedEvent[],
  dateMoves: PersonalChange[],
): Promise<void> {
  try {
    const context = new Map(
      (
        await ingestRepo.getChangeContextForEvents([
          ...diffChanges.map((change) => change.releaseEventId),
          ...releasedEvents.map((event) => event.id),
        ])
      ).map((c) => [c.eventId, c]),
    );
    await dispatchScanChangeNotifications(
      [...toScanChanges(diffChanges, context), ...toReleaseChanges(releasedEvents, context)],
      dateMoves,
    );
  } catch (error) {
    logFailure("ingest.dispatchNotifications", scanRunId, error);
  }
}

/**
 * The news that a set has shipped, for shelf events that crossed their date
 * recently. Older ones were marked RELEASED silently -- see
 * ReleasedEvent.recent -- and prerelease rows are left out: "Reality Fracture
 * Prerelease is now released" is not a thing anyone wants to be told.
 */
function toReleaseChanges(
  released: ReleasedEvent[],
  context: Map<string, { installId: string; gameName: string; productSetName: string }>,
): ScanChange[] {
  return released.flatMap((event) => {
    const ctx = context.get(event.id);
    if (!ctx || !event.recent || event.type !== "SHELF") return [];
    return [
      {
        installId: ctx.installId,
        eventId: event.id,
        gameName: ctx.gameName,
        productSetName: ctx.productSetName,
        status: "RELEASED" as const,
        kind: "released" as const,
        previousStatus: event.statusBefore,
      },
    ];
  });
}

/**
 * Fills in image/description columns from providers whose payload did not
 * change this run.
 *
 * This exists because enrichment was, until now, a passenger on the claim
 * pipeline, and the two have completely different needs. A conditional GET that
 * comes back NOT_MODIFIED correctly skips Normalize onwards -- its earlier
 * *claims* still stand (lib/ingest/claims.ts), so there is nothing to restate.
 * But a set's
 * artwork is not a claim. Nobody disagrees about it, nothing expires, and
 * "unchanged upstream" says nothing at all about whether our own column is
 * still null.
 *
 * The cost of conflating them was measurable: YGOPRODeck publishes box art for
 * every Yu-Gi-Oh! set we track, and ygoprodeck.ts has emitted it as an ART
 * candidate since the providers shipped -- but its index has not changed since
 * before enrichment was written, so its parse has never once run in a world
 * where enrichment existed. The result was 154 of 165 sets with no image, and
 * not one ART image anywhere in the catalogue, which made the drawer's
 * full-width art slot dead code.
 *
 * Three deliberate limits keep this from becoming a second ingest path:
 *
 *  - it never creates a ProductSet. A candidate that resolves to "new" is
 *    dropped, so a stale payload can neither resurrect a set a sweep archived
 *    nor invent one from data no current run has corroborated;
 *  - it never writes a claim, a date or a verdict. enrichProductSet is the only
 *    thing it calls, and that only ever fills a column that is null;
 *  - a payload that will not parse is skipped in silence rather than degrading
 *    the run. The live path already records that provider's parse failures; a
 *    backfill re-reading an old payload must not raise the same alarm twice.
 */
async function enrichFromUnchangedProviders(params: {
  installs: InstallForScan[];
  /** Providers that already yielded candidates this run -- they enriched inline, via resolveInstallCandidates. */
  parsed: Set<string>;
  totals: StageTotals;
}): Promise<void> {
  const { installs, parsed, totals } = params;
  const games = installs.map((install) => install.package.slug);
  const stale = providersForGames(games).filter((provider) => !parsed.has(provider.key));
  if (stale.length === 0) return;

  const candidatesByGame = new Map<string, Candidate[]>();
  for (const provider of stale) {
    const row = await ingestRepo.getLatestStoredPayload(provider.key);
    if (!row) continue;

    let candidates: Candidate[];
    try {
      candidates = normalizePayload({ ...row, status: "OK" }, provider);
    } catch {
      continue;
    }

    for (const candidate of candidates) {
      if (!candidate.imageUrl && !candidate.description && !candidate.productKind) continue;
      const forGame = candidatesByGame.get(candidate.game) ?? [];
      forGame.push(candidate);
      candidatesByGame.set(candidate.game, forGame);
    }
  }

  for (const install of installs) {
    const forInstall = candidatesByGame.get(install.package.slug);
    if (!forInstall || forInstall.length === 0) continue;

    const context = await ingestRepo.getIdentityContext(install.id);
    for (const candidate of forInstall) {
      const resolution = resolveSetIdentity(candidate, context);
      if (!resolution.productSetId) continue;
      await enrichProductSet(resolution.productSetId, candidate, context, totals);
    }
  }
}

/**
 * Stage 3 for one install: resolve every candidate, creating and pinning sets
 * that are genuinely new, then bring names and invented codes up to date.
 */
async function resolveInstallCandidates(
  installId: string,
  candidates: Candidate[],
  totals: StageTotals,
): Promise<{ resolved: ResolvedCandidate[]; /** Products that gained a source id they didn't have. */ newlyPinned: string[] }> {
  const stored = await ingestRepo.getIdentityContext(installId);
  // Which codes this run must not use as identity keys, computed from the run's
  // own candidates rather than from the database. The distinction matters most
  // on a first run against an empty catalogue: tcgcsv hands the code "POP" to
  // all nine POP Series sets in one payload, and without this the first of them
  // would create a set that the other eight then merged into. The database-side
  // guard in buildCodeIndex only sees duplicates that have already been stored.
  const context = {
    ...stored,
    ambiguousCodes: collectAmbiguousCodes(candidates),
    listedIds: collectListedIds(candidates),
  };
  const resolved: ResolvedCandidate[] = [];
  const pinned = new Set(stored.identities.map(({ origin, externalId }) => `${origin}\0${externalId}`));
  const newlyPinned = new Set<string>();

  for (const candidate of candidates) {
    let resolution = resolveSetIdentity(candidate, context);

    if (!resolution.productSetId) {
      // `code` is NOT NULL: most origins print one, but a code-less origin
      // (a wiki) can be the first to see a brand new product. Rather than
      // block on a real code that hasn't been published anywhere yet, invent
      // one that only has to satisfy the column's uniqueness -- codeIsSynthetic
      // keeps it out of identity.ts's code tier, so it can never masquerade as
      // a fact a source actually printed.
      //
      // Two more cases need the same fallback, both discovered by tcgcsv's own
      // real "POP" abbreviation (all nine Pokemon POP Series sets) and "PR"
      // (four unrelated promo sets): resolveSetIdentity above refuses to code-
      // match an ambiguousCodes member -- correctly, since matching would fuse
      // nine different products into one -- so every candidate carrying it
      // resolves "new", and every one of them would otherwise try to write the
      // identical literal string into a column unique on (install, code). The
      // second check is a plain safety net for any collision the ambiguity
      // heuristic doesn't recognize (this batch didn't see the sibling that
      // already claimed the code, say): a create is never allowed to find out
      // about a duplicate by throwing.
      const normalizedCode = candidate.code ? normalizeSetCode(candidate.code) : null;
      const codeIsAmbiguous = normalizedCode !== null && context.ambiguousCodes.has(normalizedCode);
      const codeAlreadyTaken = candidate.code !== null && context.takenCodes.has(candidate.code);
      const codeIsSynthetic = candidate.code == null || codeIsAmbiguous || codeAlreadyTaken;
      const code = codeIsSynthetic ? synthesizeProductSetCode(candidate.name) : candidate.code!;
      const created = await ingestRepo.createProductSet({
        tcgProfileInstallId: installId,
        code,
        codeIsSynthetic,
        name: candidate.name,
        description: candidate.description,
        imageUrl: candidate.imageUrl,
        imageKind: candidate.imageKind,
      });
      totals.productSetsCreated += 1;
      context.takenCodes.add(created.code);
      // Extend the in-memory context so a second candidate for the same new
      // product, later in this same batch, matches the set we just made
      // instead of creating a twin.
      // The code goes in too, so the very next candidate can resolve by code
      // rather than falling back to the name heuristics -- unless it's
      // synthetic, in which case buildCodeIndex ignores it for the same
      // reason the database copy will on the next run.
      context.sets.push({
        id: created.id,
        name: created.name,
        nameOrigin: created.nameOrigin,
        archivedAt: null,
        code: created.code,
        codeIsSynthetic: created.codeIsSynthetic,
        imageUrl: created.imageUrl,
        imageKind: created.imageKind,
        description: created.description,
        kind: null,
      });
      resolution = { productSetId: created.id, matchedBy: "new" };
    }

    // Non-null past this point: either identity resolved it or the branch
    // above just created the set.
    const productSetId = resolution.productSetId as string;

    await enrichProductSet(productSetId, candidate, context, totals);

    // Pin every id this candidate carries, so the next run resolves by id
    // rather than re-running the name heuristics -- including ids matched by
    // name this time, which is how a fuzzy match becomes a permanent fact.
    for (const [origin, externalId] of Object.entries(candidate.externalIds)) {
      if (pinned.has(`${origin}\0${externalId}`)) continue;
      pinned.add(`${origin}\0${externalId}`);
      await ingestRepo.recordSetIdentity({ productSetId, origin, externalId });
      context.identities.push({ origin, externalId, productSetId });
      newlyPinned.add(productSetId);
    }

    resolved.push({ ...candidate, resolution, tier: tierFor(candidate.origin) });
  }

  // Once every listing is in, so the best source names a product whatever order
  // they came in.
  const listings = new Map<string, ResolvedCandidate[]>();
  for (const candidate of resolved) {
    const id = candidate.resolution.productSetId as string;
    listings.set(id, [...(listings.get(id) ?? []), candidate]);
  }
  for (const set of context.sets) {
    const change = chooseNaming({ set, listings: listings.get(set.id) ?? [], ...context });
    if (!change) continue;
    await ingestRepo.updateProductSetNaming(set.id, change);
    if (change.code) context.takenCodes.add(change.code);
  }

  return { resolved, newlyPinned: [...newlyPinned] };
}

/**
 * Fills in a set's presentational fields from a candidate that happens to
 * carry them.
 *
 * One rule: write only what the stored row is missing. Nothing here goes
 * through the gate, because none of it is a claim about a release -- there is
 * nothing for two origins to *disagree* about, only one to be first.
 * Refreshing on every run instead would make the stored value depend on
 * provider ordering within the run, and would rewrite all 86 image-bearing
 * rows nightly to no effect.
 *
 * The reason this is a separate step rather than an argument to
 * createProductSet: creation only ever reaches sets discovered after the
 * change. `description` was wired into createProductSet when it shipped and
 * has been null on every row ever since, because every set in the catalogue
 * predates any origin that could supply one. A create-time-only field in a
 * pipeline that resolves far more often than it creates is a field that never
 * gets populated.
 *
 * `imageKind` is the one field that can be written to an already-populated
 * row, and only from null. It was added after `imageUrl`, so a row can carry
 * a URL classified by nothing; the migration backfilled every such row it
 * could see, and this covers whatever it could not (a set enriched between
 * the migration and this deploy). The URL has to still match for that, or a
 * second origin's kind could end up describing the first origin's image.
 */
async function enrichProductSet(
  productSetId: string,
  candidate: Candidate,
  context: {
    sets: {
      id: string;
      imageUrl?: string | null;
      imageKind?: ProductImageKind | null;
      description?: string | null;
      kind?: string | null;
    }[];
  },
  totals: StageTotals,
): Promise<void> {
  const stored = context.sets.find((set) => set.id === productSetId);
  if (!stored) return;

  const fields: { imageUrl?: string; imageKind?: ProductImageKind; description?: string; kind?: string } = {};
  if (candidate.imageUrl && !stored.imageUrl) {
    fields.imageUrl = candidate.imageUrl;
    fields.imageKind = candidate.imageKind;
  } else if (candidate.imageKind && !stored.imageKind && candidate.imageUrl === stored.imageUrl) {
    fields.imageKind = candidate.imageKind;
  }
  if (candidate.description && !stored.description) fields.description = candidate.description;
  // Unlike the presentational fields, a kind is a classification the publisher of
  // the data can revise, so it follows the provider rather than the first writer.
  if (candidate.productKind && candidate.productKind !== stored.kind) fields.kind = candidate.productKind;
  if (
    fields.imageUrl === undefined &&
    fields.imageKind === undefined &&
    fields.description === undefined &&
    fields.kind === undefined
  ) {
    return;
  }

  await ingestRepo.updateProductSetEnrichment(productSetId, fields);
  totals.productSetsEnriched += 1;

  // Keep the in-memory context in step with the row just written, so a second
  // candidate naming the same set later in this run reads it as populated
  // instead of issuing an identical update.
  if (fields.imageUrl !== undefined) stored.imageUrl = fields.imageUrl;
  if (fields.imageKind !== undefined) stored.imageKind = fields.imageKind;
  if (fields.description !== undefined) stored.description = fields.description;
  if (fields.kind !== undefined) stored.kind = fields.kind;
}

/** One release event's worth of this run's candidates, as the gate wants to see them. */
export type EventGroup = {
  productSetId: string;
  type: Candidate["type"];
  region: Candidate["region"];
  entries: ResolvedCandidate[];
};

/**
 * The key that says which candidates are talking about the same release event.
 *
 * NUL-separated so no component can forge a collision by containing the
 * separator, the same reasoning as identity.ts's identityKey.
 */
export function eventGroupKey(productSetId: string, type: Candidate["type"], region: Candidate["region"]): string {
  return `${productSetId}\0${type}\0${region}`;
}

/**
 * Groups this run's resolved candidates into one bucket per release event.
 *
 * (productSet, type, region) -- and the third component is the whole of phase 4.
 * Grouping on (productSet, type) alone made a Japanese street date and a global
 * one for the same expansion two claims about a single event, three months
 * apart, which the gate reads (correctly, given what it was told) as a G5
 * conflict. That is not a gate bug: the gate was handed a question with no right
 * answer. Two dates for two regions are two facts, and they belong on two
 * events, so the split happens here -- before the gate ever sees them -- and the
 * gate's conflict rule goes on meaning exactly what it always meant, within one
 * region.
 *
 * Exported so the property that matters ("claims from different regions never
 * meet") is testable without a database; lib/ingest/gate.ts stays pure and
 * region-agnostic.
 */
export function groupResolvedCandidates(resolved: ResolvedCandidate[]): Map<string, EventGroup> {
  const groups = new Map<string, EventGroup>();
  for (const entry of resolved) {
    const productSetId = entry.resolution.productSetId;
    if (!productSetId) continue;
    const key = eventGroupKey(productSetId, entry.type, entry.region);
    const group = groups.get(key) ?? { productSetId, type: entry.type, region: entry.region, entries: [] };
    group.entries.push(entry);
    groups.set(key, group);
  }
  return groups;
}

/**
 * Stage 4 for one event: work out what every source currently says about it,
 * run the gate, package the result for Apply.
 *
 * `expectedDates` is the schedule check gate rule G8 weighs (empty for
 * everything but a prerelease group in a game that has one).
 */
async function gateGroup(params: {
  group: EventGroup;
  /** The event itself, when no candidate mentioned it. */
  eventId?: string;
  now: Date;
  expectedDates: CandidateDate[];
  reads: Map<Origin, OriginReads>;
  /** Origins that were read, but not this product's row (see collectUnreadableRows). */
  unreadable?: ReadonlySet<Origin>;
  openItems: Map<string, OpenReviewItem[]>;
}): Promise<ApplyItem> {
  const { group, now, expectedDates, reads } = params;
  let releaseEventId = params.eventId;
  let created = false;
  if (!releaseEventId) {
    const found = await ingestRepo.findOrCreateReleaseEvent({
      productSetId: group.productSetId,
      type: group.type,
      region: group.region,
    });
    releaseEventId = found.event.id;
    created = found.created;
  }

  // A row created moments ago has published nothing, so it must reach the gate
  // as `null` rather than as its own freshly written state. Reading it back
  // instead is what let a single unqualified claim publish a date on sight:
  // the row was seeded from that claim, getPublishedState handed the seed back
  // as "what this event already shows", and a HOLD dutifully restated it.
  const before = created ? null : await ingestRepo.getPublishedState(releaseEventId);
  const history = created ? [] : await ingestRepo.getClaimHistoryForEvent(releaseEventId);

  const { claims, observed, removedFrom } = buildStandingClaims({
    history,
    observed: group.entries.map((entry) => ({
      origin: entry.origin,
      tier: entry.tier,
      date: entry.date,
      url: entry.url ?? "",
    })),
    reads,
    unreadable: params.unreadable,
    showing: before?.date ?? null,
    now,
  });
  const openItems = params.openItems.get(releaseEventId) ?? [];
  const verdict = evaluateGate({
    now,
    claims,
    published: before,
    expectedDates,
    pendingMove: pendingMoveFrom(openItems),
    removedFrom,
  });

  return {
    releaseEventId,
    productSetId: group.productSetId,
    before,
    verdict,
    openItems,
    claims: observed.map(({ origin, tier, date, url, heldSince, entry }) => ({
      origin,
      tier,
      date,
      url: url ?? "",
      heldSince,
      entry,
    })),
  };
}

/** The big move already waiting on an event, read back from its open decision-log row. */
function pendingMoveFrom(openItems: OpenReviewItem[]): PendingMove | null {
  const item = openItems.find((open) => open.reason === "LARGE_SHIFT");
  if (!item) return null;
  const detail = ingestRepo.reviewDetailOf(item.detail);
  const date = deserializeDate(detail.proposedDate ?? null);
  // Rows from before the wait existed carry no start of their own.
  return date ? { date, since: detail.pendingSince ? new Date(detail.pendingSince) : item.createdAt } : null;
}

function tierFor(origin: Origin) {
  return ORIGINS[origin as keyof typeof ORIGINS]?.tier ?? "COMMUNITY";
}

/** Same bounded-concurrency helper as v1's scan loop: parallel enough to matter, never dozens of open sockets. */
async function mapWithConcurrency<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const item = items[next++];
      await fn(item);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}
