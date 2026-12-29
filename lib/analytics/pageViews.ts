import { createHash, createHmac } from "node:crypto";
import { prisma } from "@/lib/prisma";

export const PAGE_VIEW_RETENTION_DAYS = 90;
const REPORT_TIMEZONE = "America/Los_Angeles";
const MAX_PATH_LENGTH = 200;
const DAY_MS = 24 * 60 * 60 * 1000;

// en-CA formats as YYYY-MM-DD.
const DAY_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: REPORT_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function dayKey(date: Date): string {
  return DAY_FORMATTER.format(date);
}

const BOT_PATTERN =
  /bot|crawl|spider|slurp|preview|fetch|monitor|headless|lighthouse|curl|wget|python|node|go-http|java\/|axios|facebookexternalhit|embedly|uptime/i;

export function isBot(userAgent: string | null): boolean {
  return !userAgent || BOT_PATTERN.test(userAgent);
}

export function deviceClass(userAgent: string): "mobile" | "tablet" | "desktop" {
  if (/ipad|tablet/i.test(userAgent)) return "tablet";
  if (/mobi|android|iphone|ipod/i.test(userAgent)) return "mobile";
  return "desktop";
}

/** Query string and fragment dropped; only same-site, non-admin, non-API paths are recorded. */
export function normalizePath(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.startsWith("/") || raw.startsWith("//")) return null;
  const stripped = raw.split(/[?#]/)[0].slice(0, MAX_PATH_LENGTH).replace(/\/+$/, "");
  const path = stripped || "/";
  if (path.startsWith("/admin") || path.startsWith("/api")) return null;
  return path;
}

/** Hostname only (never the full referrer URL); null for direct visits and the site itself. */
export function referrerHost(raw: unknown, siteHost: string): string | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const host = new URL(raw).hostname.replace(/^www\./, "");
    return host === siteHost.replace(/^www\./, "") ? null : host.slice(0, 100);
  } catch {
    return null;
  }
}

/**
 * Salted with a key derived from the day, so the same visitor hashes
 * differently tomorrow and the table cannot be used to follow anyone over time.
 */
export function visitorHash(day: string, ip: string, userAgent: string): string {
  const secret = process.env.NEXTAUTH_SECRET;
  // A public fallback salt would make the hashes reversible by brute force (the IPv4 space is small),
  // so in production a missing secret means "don't record", not "record weakly".
  if (!secret && process.env.NODE_ENV === "production") throw new Error("NEXTAUTH_SECRET is not set");
  const salt = createHmac("sha256", secret ?? "dev-secret").update(day).digest();
  return createHash("sha256").update(salt).update(`${ip}|${userAgent}`).digest("hex").slice(0, 32);
}

export async function recordPageView(input: {
  path: string;
  referrerHost: string | null;
  ip: string;
  userAgent: string;
  signedIn: boolean;
}) {
  const now = new Date();
  const day = dayKey(now);
  await prisma.pageView.create({
    data: {
      createdAt: now,
      day,
      path: input.path,
      referrerHost: input.referrerHost,
      visitorHash: visitorHash(day, input.ip, input.userAgent),
      device: deviceClass(input.userAgent),
      signedIn: input.signedIn,
    },
  });
}

export async function prunePageViews(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - PAGE_VIEW_RETENTION_DAYS * DAY_MS);
  const { count } = await prisma.pageView.deleteMany({ where: { createdAt: { lt: cutoff } } });
  return count;
}

export type TrafficReport = {
  days: number;
  totals: { views: number; visitorDays: number; signedInShare: number };
  daily: { day: string; views: number; visitors: number }[];
  topPages: { path: string; views: number }[];
  topReferrers: { host: string; views: number }[];
  devices: { device: string; views: number }[];
};

export async function getTrafficReport(days: number, now = new Date()): Promise<TrafficReport> {
  const since = dayKey(new Date(now.getTime() - (days - 1) * DAY_MS));

  const [dailyRows, topPages, topReferrers, devices, signedIn] = await Promise.all([
    prisma.$queryRaw<{ day: string; views: bigint; visitors: bigint }[]>`
      SELECT day, COUNT(*) AS views, COUNT(DISTINCT visitorHash) AS visitors
      FROM PageView WHERE day >= ${since} GROUP BY day ORDER BY day`,
    prisma.pageView.groupBy({
      by: ["path"],
      where: { day: { gte: since } },
      _count: { _all: true },
      orderBy: { _count: { path: "desc" } },
      take: 15,
    }),
    prisma.pageView.groupBy({
      by: ["referrerHost"],
      where: { day: { gte: since }, referrerHost: { not: null } },
      _count: { _all: true },
      orderBy: { _count: { referrerHost: "desc" } },
      take: 10,
    }),
    prisma.pageView.groupBy({
      by: ["device"],
      where: { day: { gte: since } },
      _count: { _all: true },
      orderBy: { _count: { device: "desc" } },
    }),
    prisma.pageView.count({ where: { day: { gte: since }, signedIn: true } }),
  ]);

  // Fill days with no traffic so the chart's x-axis is continuous.
  const byDay = new Map(dailyRows.map((r) => [r.day, { views: Number(r.views), visitors: Number(r.visitors) }]));
  const daily = Array.from({ length: days }, (_, i) => {
    const day = dayKey(new Date(now.getTime() - (days - 1 - i) * DAY_MS));
    return { day, ...(byDay.get(day) ?? { views: 0, visitors: 0 }) };
  });

  const views = daily.reduce((sum, d) => sum + d.views, 0);
  return {
    days,
    totals: {
      views,
      // Hashes rotate daily, so this is distinct visitors per day, summed -- not distinct people.
      visitorDays: daily.reduce((sum, d) => sum + d.visitors, 0),
      signedInShare: views === 0 ? 0 : signedIn / views,
    },
    daily,
    topPages: topPages.map((r) => ({ path: r.path, views: r._count._all })),
    topReferrers: topReferrers.map((r) => ({ host: r.referrerHost as string, views: r._count._all })),
    devices: devices.map((r) => ({ device: r.device, views: r._count._all })),
  };
}
