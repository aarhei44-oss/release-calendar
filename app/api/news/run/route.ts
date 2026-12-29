import { timingSafeEqual } from "node:crypto";
import { requireAdmin } from "@/lib/authGuards";
import { startNewsFetch } from "@/lib/news/fetchFeeds";
import { logEvent } from "@/lib/logger";

/**
 * `POST /api/news/run` -- the production trigger for the news-feed fetch
 * pipeline (lib/news/fetchFeeds.ts).
 *
 * Structural copy of app/api/ingest/run/route.ts's own auth/trigger shape --
 * see that file's doc comment for why an external cron hitting an HTTP
 * endpoint is preferred over an in-process scheduler.
 *
 * This used to have no "already running" case on purpose: a second call while
 * one was in flight just ran a second pass, each upserting by URL. That was
 * reversed in the 2026-12-29 hardening -- N parallel triggers meant N passes
 * each fetching every source (enough to get the droplet's IP rate-limited or
 * blocked by feed hosts) and N sets of concurrent SQLite writes. The guard now
 * lives in fetchFeeds.ts's startNewsFetch (so any future caller gets it too):
 * one pass at a time, then a 15-minute cooldown, for every caller. Refusals
 * are 409 (in flight, same as ingest) and 429 + Retry-After (cooldown).
 *
 * Auth runs before the guard is consulted, so an unauthorized caller always
 * gets the same 401 and can't learn whether a run is in flight.
 *
 * Uses its own NEWS_TRIGGER_TOKEN rather than reusing INGEST_TRIGGER_TOKEN --
 * least-privilege, matching this repo's existing pattern of scoping secrets
 * per purpose (e.g. the Discord webhook's host/path restriction).
 */

// Node runtime, not edge: node:crypto's timingSafeEqual and Prisma are both
// Node-only.
export const runtime = "nodejs";

// Nothing here is cacheable, and a cached POST would be a trigger that
// silently stops triggering.
export const dynamic = "force-dynamic";

/** Constant-time string comparison -- see app/api/ingest/run/route.ts's own tokensMatch for the length-check caveat. */
function tokensMatch(presented: string, configured: string): boolean {
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(configured, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

type AuthOutcome = { ok: true; via: "token" | "admin"; userId?: string } | { ok: false; reason: string };

/**
 * Two accepted callers, checked in that order -- same as /api/ingest/run.
 * Fails closed when NEWS_TRIGGER_TOKEN is unset: an unset secret is a
 * misconfiguration, not a decision to run without auth.
 */
async function authorize(request: Request): Promise<AuthOutcome> {
  const header = request.headers.get("authorization");
  const presented = header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : null;

  if (presented !== null) {
    const configured = process.env.NEWS_TRIGGER_TOKEN;
    if (!configured) return { ok: false, reason: "NEWS_TRIGGER_TOKEN is not configured" };
    if (!tokensMatch(presented, configured)) return { ok: false, reason: "bearer token does not match" };
    return { ok: true, via: "token" };
  }

  try {
    const admin = await requireAdmin();
    return { ok: true, via: "admin", userId: admin.id };
  } catch {
    return { ok: false, reason: "no bearer token and no admin session" };
  }
}

export async function POST(request: Request) {
  const auth = await authorize(request);
  if (!auth.ok) {
    logEvent({ action: "news.trigger", outcome: "denied", reason: auth.reason });
    // One undifferentiated 401, same reasoning as /api/ingest/run: a caller
    // who guessed wrong should not learn why.
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const started = startNewsFetch();

  if (!started.started) {
    logEvent({ action: "news.trigger", outcome: "skipped", via: auth.via, userId: auth.userId, reason: started.reason });
    // Non-2xx on purpose, so ops/trigger-news.sh exits 1 and cron mails: with
    // per-source timeouts a pass can't still be running 6h later, and cron
    // can't land in a cooldown unless something else just ran -- either way,
    // worth a human looking.
    if (started.reason === "already-running") {
      return Response.json({ status: "already-running" }, { status: 409 });
    }
    const retryAfterSeconds = Math.ceil(started.retryAfterMs / 1000);
    return Response.json(
      { status: "cooling-down", retryAfterSeconds },
      { status: 429, headers: { "Retry-After": String(retryAfterSeconds) } },
    );
  }

  // Fire-and-forget, mirroring /api/ingest/run: a fetch pass across every
  // enabled source can outlast a cron client's or reverse proxy's patience.
  // Each source records its own outcome (lastFetchedAt/lastEtag/lastError),
  // which the admin System tab reads -- nothing is lost by not waiting.
  //
  // The catch is not optional: startNewsFetch chains the guard's release into
  // `completed` but attaches no handler, so dropping it here would turn a
  // failed run into an unhandled rejection.
  started.completed
    .then((result) => {
      logEvent({
        action: "news.trigger.background",
        outcome: "success",
        via: auth.via,
        sourcesFetched: result.sourcesFetched,
      });
    })
    .catch((error) => {
      logEvent({
        action: "news.trigger.background",
        outcome: "error",
        via: auth.via,
        error: error instanceof Error ? error.message : String(error),
      });
    });

  logEvent({ action: "news.trigger", outcome: "accepted", via: auth.via, userId: auth.userId });

  return Response.json({ status: "accepted" }, { status: 202 });
}
