import { getServerSession } from "next-auth";
import { authOptions } from "@/app/auth";
import { SITE_URL } from "@/lib/siteUrl";
import { isBot, normalizePath, recordPageView, referrerHost } from "@/lib/analytics/pageViews";
import { getClientIp, ipBucket } from "@/lib/clientIp";
import { createRateLimiter, RateLimitError } from "@/lib/rateLimit";
import { logEvent } from "@/lib/logger";

/** Its own key store: a flood of per-IP keys here must never evict the site's other rate limits. */
const checkTrackLimit = createRateLimiter();

/** A real beacon is ~100 bytes; anything near this is not one. */
const MAX_BODY_BYTES = 2048;
/** Per visitor. SPA navigation is a few views a minute; this only ever bites a script. */
const PER_IP_LIMIT = { max: 60, windowMs: 60_000 };
/**
 * Across all visitors, well above any traffic this site sees. It exists so a
 * flood spread over many addresses still cannot turn the beacon into an
 * unbounded write load on the one SQLite file everything else shares. Analytics
 * is best-effort, so shedding it under attack is the right trade.
 */
const GLOBAL_LIMIT = { max: 1200, windowMs: 60_000 };

/**
 * First-party page-view beacon (components/PageViewBeacon.tsx). Answers 204 for
 * anything it declines to count, so a rejected or failed beacon is never something
 * the visitor sees; 413/429 are returned only for abuse, which sendBeacon ignores.
 * Admin sessions and bots are not counted.
 */
export async function POST(request: Request) {
  try {
    // Throttle before doing any work: the session lookup and DB write are what a flood would cost us.
    const ip = getClientIp(request.headers);
    try {
      checkTrackLimit("global", GLOBAL_LIMIT);
      checkTrackLimit(`ip:${ipBucket(ip)}`, PER_IP_LIMIT);
    } catch (error) {
      if (error instanceof RateLimitError) return new Response(null, { status: 429 });
      throw error;
    }

    const userAgent = request.headers.get("user-agent");
    if (!userAgent || isBot(userAgent)) return new Response(null, { status: 204 });

    const declaredLength = Number(request.headers.get("content-length") ?? 0);
    if (declaredLength > MAX_BODY_BYTES) return new Response(null, { status: 413 });
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) return new Response(null, { status: 413 });

    let body: { path?: unknown; referrer?: unknown } | null = null;
    try {
      body = JSON.parse(text);
    } catch {
      return new Response(null, { status: 204 });
    }
    const path = normalizePath(body?.path);
    if (!path) return new Response(null, { status: 204 });

    const session = await getServerSession(authOptions);
    if (session?.user?.role === "ADMIN") return new Response(null, { status: 204 });

    await recordPageView({
      path,
      referrerHost: referrerHost(body?.referrer, new URL(SITE_URL).hostname),
      ip,
      userAgent,
      signedIn: Boolean(session?.user),
    });
  } catch (error) {
    logEvent({
      action: "track.record",
      outcome: "error",
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return new Response(null, { status: 204 });
}
