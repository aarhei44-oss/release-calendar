import Parser from "rss-parser";
import * as newsRepo from "@/data/news/newsRepo";
import type { NewsItemInput } from "@/data/news/newsRepo";
import { conditionalHeaders, decodeValidators, encodeValidators } from "@/lib/ingest/fetch";
import { DIGIMON_TOPICS_URL, parseDigimonTopics } from "@/lib/news/digimonTopics";

// RSS/Atom first; some hosts serve feeds as plain XML or text.
const FEED_ACCEPT = "application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.5";

// Longer, looser than ingest's monthly hard-delete of old release events
// (see lib/ingest/cleanup.ts) -- a news archive isn't a wrong ship date, so
// there's no reason to purge it on the same clock.
export const NEWS_RETENTION_DAYS = 90;

// Entry points: startNewsFetch (fire-and-forget, used by app/api/news/run) and
// runNewsFetch (awaiting). Both go through the run guard at the bottom of this
// file.

/**
 * How long one source gets, headers and body together. Without a deadline a
 * host that accepts the connection and then trickles bytes holds the run open
 * indefinitely (undici's own timeouts are per-phase and reset on every chunk),
 * and because of the run guard below, a run that never ends is news that never
 * updates again until the process restarts. 30s is far beyond what any healthy
 * feed takes, and bounds a whole run at roughly sources x 30s.
 */
export const NEWS_SOURCE_TIMEOUT_MS = 30_000;

/**
 * Minimum gap between the end of one run and the start of the next, for every
 * caller (cron token and admin session alike).
 *
 * The in-flight guard alone only serializes runs: a caller stuck in a loop
 * (a mistyped crontab, a retrying script, a leaked token) would still get
 * back-to-back passes, each hitting every source's host. Conditional GET does
 * not soften that everywhere -- only sources that hand out an ETag or a
 * Last-Modified can answer 304, and not every feed host does -- so without this, one
 * misbehaving trusted caller could get the droplet's IP rate-limited or
 * blocked by feed hosts that took real effort to find. Cron runs every 6h, so
 * this never touches normal operation. The host cron calls 127.0.0.1:3000
 * directly, so nginx's per-IP limits never see it; this is the only brake on
 * that path.
 *
 * Measured from when a run *finishes*, success or failure: a failed run still
 * hit every host it reached.
 */
export const NEWS_RUN_COOLDOWN_MS = 15 * 60 * 1000;

/**
 * Sources that are a web page rather than a feed, by address. A page is read at
 * most once a day, however often the news run fires.
 */
const PAGE_SOURCES: Partial<Record<string, (html: string) => NewsItemInput[]>> = {
  [DIGIMON_TOPICS_URL]: parseDigimonTopics,
};

/** A little under a day, so a run that starts slightly early doesn't push the read to the next run. */
export const NEWS_PAGE_INTERVAL_MS = 23 * 60 * 60 * 1000;

const PAGE_ACCEPT = "text/html";

const MAX_DERIVED_TITLE_LENGTH = 120;

const parser = new Parser();

type EnabledSource = Awaited<ReturnType<typeof newsRepo.listEnabledSources>>[number];

type FetchOptions = {
  fetch?: typeof globalThis.fetch;
  /** Overrides NEWS_SOURCE_TIMEOUT_MS -- the same seam as `fetch`, so a timeout is testable without waiting 30s. */
  sourceTimeoutMs?: number;
};

/** A source's category allowlist, lower-cased, or null when it takes everything. */
function allowedCategories(source: EnabledSource): Set<string> | null {
  const names = source.includeCategories;
  if (!Array.isArray(names)) return null;
  return new Set(names.filter((name): name is string => typeof name === "string").map((name) => name.toLowerCase()));
}

/** rss-parser types a category as a string, but returns an object for one that has attributes. */
function isAllowed(allowed: Set<string>, category: unknown): boolean {
  const name = typeof category === "string" ? category : (category as { _?: unknown } | null)?._;
  return typeof name === "string" && allowed.has(name.trim().toLowerCase());
}

/**
 * An item's title and summary. Social posts (Bluesky's RSS) have no title, so
 * the post's first line becomes the title and the rest the summary. Null when
 * there is no text at all.
 */
function headline(item: Parser.Item): { title: string; summary: string | null } | null {
  const text = item.contentSnippet?.trim() || item.summary?.trim() || "";
  const title = item.title?.trim();
  if (title) return { title, summary: text || null };
  if (!text) return null;

  const [firstLine, ...rest] = text.split("\n");
  if (firstLine.length <= MAX_DERIVED_TITLE_LENGTH) {
    return { title: firstLine.trim(), summary: rest.join("\n").trim() || null };
  }
  const cut = firstLine.slice(0, MAX_DERIVED_TITLE_LENGTH);
  return { title: `${cut.replace(/\s+\S*$/, "")}…`, summary: text };
}

async function parseFeed(source: EnabledSource, body: string): Promise<NewsItemInput[]> {
  const feed = await parser.parseString(body);
  const allowed = allowedCategories(source);
  return (feed.items ?? [])
    .filter((item) => !allowed || (item.categories ?? []).some((name) => isAllowed(allowed, name)))
    .flatMap((item) => {
      const text = headline(item);
      if (!item.link || !text) return [];
      return {
        ...text,
        url: item.link,
        publishedAt: item.isoDate
          ? new Date(item.isoDate)
          : item.pubDate
            ? new Date(item.pubDate)
            : new Date(),
      };
    });
}

/** One source's fetch, isolated so a single feed failing (dead URL, malformed
 * XML, a timeout) never stops the rest of the run -- same principle
 * lib/ingest/orchestrate.ts applies per-candidate during a scan.
 *
 * `fetchImpl` is injected rather than read off the global, the same seam
 * lib/ingest/fetch.ts's fetchConditional uses -- production passes
 * globalThis.fetch (the default), tests pass a canned one. Not a test-only
 * back door. */
async function fetchOneSource(
  source: EnabledSource,
  fetchImpl: typeof globalThis.fetch,
  timeoutMs: number,
): Promise<void> {
  const parsePage = PAGE_SOURCES[source.feedUrl];
  if (parsePage && source.lastFetchedAt) {
    const elapsed = Date.now() - source.lastFetchedAt.getTime();
    if (elapsed >= 0 && elapsed < NEWS_PAGE_INTERVAL_MS) return;
  }

  try {
    // UA + If-None-Match / If-Modified-Since, built by the same helper ingest
    // uses. lastEtag holds encodeValidators() output, which decodes a bare
    // ETag written before Last-Modified was stored, too.
    const headers = { ...conditionalHeaders(decodeValidators(source.lastEtag)), Accept: parsePage ? PAGE_ACCEPT : FEED_ACCEPT };

    // One signal for the request *and* the body read below: aborting it
    // aborts response.text() too, so a slow-trickling body is covered.
    const signal = AbortSignal.timeout(timeoutMs);
    const response = await fetchImpl(source.feedUrl, { headers, signal });

    if (response.status === 304) {
      await newsRepo.recordFetchOutcome(source.id, {});
      return;
    }

    if (!response.ok) {
      await newsRepo.recordFetchOutcome(source.id, { error: `HTTP ${response.status}` });
      return;
    }

    const body = await response.text();
    const items = parsePage ? parsePage(body) : await parseFeed(source, body);

    await newsRepo.upsertItems(source.id, items);
    // Both validators: forum RSS (XenForo) typically sends Last-Modified but no
    // ETag, and without it every pass re-downloads the whole feed.
    await newsRepo.recordFetchOutcome(source.id, {
      validators: encodeValidators({
        etag: response.headers.get("etag"),
        lastModified: response.headers.get("last-modified"),
      }),
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    await newsRepo.recordFetchOutcome(source.id, {
      error: timedOut
        ? `Timed out after ${Math.round(timeoutMs / 1000)}s`
        : error instanceof Error
          ? error.message
          : "Unknown fetch error",
    });
  }
}

/** One full pass. Sources are fetched one at a time, deliberately not
 * concurrently: this is SQLite (single writer), and lib/ingest/orchestrate.ts's
 * own history is exactly this lesson -- concurrent Prisma writes against it
 * race. A handful of feeds on a 6h cadence has no real need for the
 * network-level concurrency ingest's dozens of providers use; the isolation
 * that matters here is per-source error handling, not parallelism, and
 * fetchOneSource already provides that.
 *
 * Not exported: the only ways in are startNewsFetch/runNewsFetch below, so
 * nothing can start a pass without going through the run guard. */
async function fetchAllSources(options: FetchOptions): Promise<NewsFetchResult> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.sourceTimeoutMs ?? NEWS_SOURCE_TIMEOUT_MS;
  const sources = await newsRepo.listEnabledSources();
  for (const source of sources) {
    await fetchOneSource(source, fetchImpl, timeoutMs);
  }
  await newsRepo.pruneOldItems(NEWS_RETENTION_DAYS);
  return { sourcesFetched: sources.length };
}

// ---------------------------------------------------------------------------
// Run guard
//
// At most one pass at a time, and none within NEWS_RUN_COOLDOWN_MS of the last
// one finishing. This used to be deliberately absent ("a second call while one
// is in flight just runs a second pass, each upserting by URL") -- true for the
// data, wrong for everything else: N parallel triggers meant N passes each
// hitting every feed host at once (the fastest way to get the droplet's IP
// blocked), and N sets of concurrent SQLite writes, which the one-at-a-time
// loop above exists to avoid.
//
// In memory rather than a JobLock row (which ingest uses): production is one
// container on one SQLite volume, and a deploy stops the old container before
// starting the new one, so there is never a second process to coordinate with.
// In memory, a crash mid-run clears the guard by itself; a DB lock would need a
// TTL longer than the longest run plus stale-lock recovery. If this ever runs
// as more than one instance, switch to ingestRepo.acquireJobLock under its OWN
// job name (never ingest's "crawler" -- news and ingest must not block each
// other). The cooldown also resets on restart, which is fine: restarts are not
// something a misbehaving caller controls.
//
// Kept on globalThis, like lib/prisma.ts's client, so there is exactly one guard
// even if the bundler or dev-mode hot reload instantiates this module twice.
// ---------------------------------------------------------------------------

export type NewsFetchResult = { sourcesFetched: number };

type GuardState = { running: boolean; lastFinishedAt: number | null };

const globalForNewsGuard = globalThis as unknown as { newsFetchGuard?: GuardState };
const guard: GuardState = (globalForNewsGuard.newsFetchGuard ??= { running: false, lastFinishedAt: null });

export type StartNewsFetchResult =
  | { started: false; reason: "already-running" }
  | { started: false; reason: "cooling-down"; retryAfterMs: number }
  | { started: true; completed: Promise<NewsFetchResult> };

/**
 * Starts a pass if the guard allows one, and returns without waiting for it --
 * the split mirrors lib/ingest/orchestrate.ts's startIngest, for the same
 * reason: the trigger route must answer "did it start" immediately and let the
 * pass run in the background.
 *
 * Deliberately synchronous: the check and the claim happen with no `await`
 * between them, so two requests can never both see the guard free.
 *
 * The caller owns `completed` and must attach a `.catch` (a fire-and-forget
 * caller that drops it turns a failed run into an unhandled rejection). The
 * guard's release is chained into that same promise, so it runs whether the
 * pass resolves or rejects. fetchAllSources is an `async` function, so even an
 * error thrown before its first `await` arrives as a rejection rather than
 * escaping here with the guard still claimed.
 */
export function startNewsFetch(options: FetchOptions = {}): StartNewsFetchResult {
  if (guard.running) return { started: false, reason: "already-running" };

  if (guard.lastFinishedAt !== null) {
    const elapsed = Date.now() - guard.lastFinishedAt;
    // `elapsed >= 0`: a wall clock stepped backwards must not stretch the
    // cooldown into an outage.
    if (elapsed >= 0 && elapsed < NEWS_RUN_COOLDOWN_MS) {
      return { started: false, reason: "cooling-down", retryAfterMs: NEWS_RUN_COOLDOWN_MS - elapsed };
    }
  }

  guard.running = true;
  const completed = fetchAllSources(options).finally(() => {
    guard.running = false;
    guard.lastFinishedAt = Date.now();
  });
  return { started: true, completed };
}

/** Awaiting form of startNewsFetch, for callers that want the result rather than a background run. Same guard. */
export async function runNewsFetch(
  options: FetchOptions = {},
): Promise<{ skipped: true; reason: "already-running" | "cooling-down" } | ({ skipped: false } & NewsFetchResult)> {
  const started = startNewsFetch(options);
  if (!started.started) return { skipped: true, reason: started.reason };
  return { skipped: false, ...(await started.completed) };
}
