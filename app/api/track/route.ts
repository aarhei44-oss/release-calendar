import { getServerSession } from "next-auth";
import { authOptions } from "@/app/auth";
import { SITE_URL } from "@/lib/siteUrl";
import { isBot, normalizePath, recordPageView, referrerHost } from "@/lib/analytics/pageViews";
import { logEvent } from "@/lib/logger";

/**
 * First-party page-view beacon (components/PageViewBeacon.tsx). Always answers
 * 204 -- a rejected or failed beacon is not something the visitor should see.
 * Admin sessions and bots are not counted.
 */
export async function POST(request: Request) {
  try {
    const userAgent = request.headers.get("user-agent");
    if (!userAgent || isBot(userAgent)) return new Response(null, { status: 204 });

    const body = await request.json().catch(() => null);
    const path = normalizePath(body?.path);
    if (!path) return new Response(null, { status: 204 });

    const session = await getServerSession(authOptions);
    if (session?.user?.role === "ADMIN") return new Response(null, { status: 204 });

    // nginx sets X-Forwarded-For; the client IP is the first entry. Used only to derive the daily hash.
    const ip =
      request.headers.get("x-forwarded-for")?.split(",")[0].trim() || request.headers.get("x-real-ip") || "unknown";

    await recordPageView({
      path,
      referrerHost: referrerHost(body?.referrer, new URL(SITE_URL).hostname),
      ip,
      userAgent,
      signedIn: Boolean(session?.user),
    });
  } catch (error) {
    logEvent({ event: "track.error", error: error instanceof Error ? error.message : String(error) });
  }
  return new Response(null, { status: 204 });
}
