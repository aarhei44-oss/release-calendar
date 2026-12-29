import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next-auth")>();
  return { ...actual, getServerSession: vi.fn() };
});

import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import {
  deviceClass,
  getTrafficReport,
  isBot,
  normalizePath,
  prunePageViews,
  referrerHost,
  visitorHash,
} from "@/lib/analytics/pageViews";
import { POST } from "@/app/api/track/route";
import { getTrafficReport as getTrafficReportAction } from "@/app/admin/actions";

const mockGetServerSession = vi.mocked(getServerSession);
const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36";

function beacon(body: unknown, headers: Record<string, string> = {}) {
  return POST(
    new Request("http://localhost/api/track", {
      method: "POST",
      headers: { "user-agent": CHROME, "x-forwarded-for": "203.0.113.7, 10.0.0.1", ...headers },
      body: JSON.stringify(body),
    }),
  );
}

describe("page view helpers", () => {
  it("normalizes paths and rejects admin, api, and off-site paths", () => {
    expect(normalizePath("/calendar/mtg/?month=2026-12#top")).toBe("/calendar/mtg");
    expect(normalizePath("/")).toBe("/");
    expect(normalizePath("/admin")).toBeNull();
    expect(normalizePath("/api/health")).toBeNull();
    expect(normalizePath("//evil.example")).toBeNull();
    expect(normalizePath("https://evil.example")).toBeNull();
    expect(normalizePath(42)).toBeNull();
  });

  it("keeps only the referrer hostname and drops self-referrals", () => {
    expect(referrerHost("https://www.google.com/search?q=tcg", "releasewatcher.com")).toBe("google.com");
    expect(referrerHost("https://releasewatcher.com/about", "releasewatcher.com")).toBeNull();
    expect(referrerHost("", "releasewatcher.com")).toBeNull();
    expect(referrerHost("not a url", "releasewatcher.com")).toBeNull();
  });

  it("detects bots and device classes", () => {
    expect(isBot("Mozilla/5.0 (compatible; Googlebot/2.1)")).toBe(true);
    expect(isBot(null)).toBe(true);
    expect(isBot(CHROME)).toBe(false);
    expect(deviceClass("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Mobile/15E148")).toBe("mobile");
    expect(deviceClass("Mozilla/5.0 (iPad; CPU OS 17_0)")).toBe("tablet");
    expect(deviceClass(CHROME)).toBe("desktop");
  });

  it("hashes the same visitor differently on different days", () => {
    expect(visitorHash("2026-11-18", "1.2.3.4", CHROME)).toBe(visitorHash("2026-11-18", "1.2.3.4", CHROME));
    expect(visitorHash("2026-11-18", "1.2.3.4", CHROME)).not.toBe(visitorHash("2026-11-19", "1.2.3.4", CHROME));
    expect(visitorHash("2026-11-18", "1.2.3.4", CHROME)).not.toBe(visitorHash("2026-11-18", "1.2.3.5", CHROME));
  });
});

describe("tracking beacon and report", () => {
  beforeEach(async () => {
    mockGetServerSession.mockResolvedValue(null);
    await prisma.pageView.deleteMany();
  });
  afterEach(async () => {
    await prisma.pageView.deleteMany();
  });

  it("records a view without storing the IP or user agent", async () => {
    const res = await beacon({ path: "/calendar?x=1", referrer: "https://www.google.com/" });
    expect(res.status).toBe(204);
    const rows = await prisma.pageView.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ path: "/calendar", referrerHost: "google.com", device: "desktop", signedIn: false });
    expect(JSON.stringify(rows[0])).not.toContain("203.0.113.7");
  });

  it("ignores bots, admin sessions, and excluded paths", async () => {
    await beacon({ path: "/" }, { "user-agent": "Googlebot/2.1" });
    await beacon({ path: "/admin" });
    mockGetServerSession.mockResolvedValue({ user: { id: "a", role: "ADMIN", active: true } } as never);
    await beacon({ path: "/" });
    expect(await prisma.pageView.count()).toBe(0);
  });

  it("builds a zero-filled daily report with unique visitors", async () => {
    await beacon({ path: "/" });
    await beacon({ path: "/" });
    await beacon({ path: "/about" }, { "x-forwarded-for": "198.51.100.9" });

    const report = await getTrafficReport(7);
    expect(report.daily).toHaveLength(7);
    expect(report.totals.views).toBe(3);
    expect(report.totals.visitorDays).toBe(2);
    expect(report.daily[6]).toMatchObject({ views: 3, visitors: 2 });
    expect(report.daily[0].views).toBe(0);
    expect(report.topPages[0]).toEqual({ path: "/", views: 2 });
  });

  it("prunes rows past the retention window", async () => {
    await prisma.pageView.create({
      data: { createdAt: new Date("2020-01-01"), day: "2020-01-01", path: "/", visitorHash: "x", device: "desktop" },
    });
    await beacon({ path: "/" });
    expect(await prunePageViews()).toBe(1);
    expect(await prisma.pageView.count()).toBe(1);
  });

  it("rate limits one visitor, whatever X-Forwarded-For they forge", async () => {
    // The proxy appends the real peer (203.0.113.77) after anything the client sent, so rotating the
    // forged first entry must not buy a fresh bucket.
    let limited = 0;
    for (let i = 0; i < 80; i++) {
      const res = await beacon({ path: "/" }, { "x-forwarded-for": `10.9.${i}.1, 203.0.113.77` });
      if (res.status === 429) limited += 1;
    }
    expect(limited).toBe(20);
    expect(await prisma.pageView.count()).toBe(60);

    // A different real peer is unaffected.
    expect((await beacon({ path: "/" }, { "x-real-ip": "198.51.100.200" })).status).toBe(204);
    expect(await prisma.pageView.count()).toBe(61);
  });

  it("never fails the request when recording breaks", async () => {
    const spy = vi.spyOn(prisma.pageView, "create").mockRejectedValueOnce(new Error("database is locked"));
    const res = await beacon({ path: "/" }, { "x-real-ip": "198.51.100.203" });
    spy.mockRestore();
    expect(res.status).toBe(204);
    expect(await prisma.pageView.count()).toBe(0);
  });

  it("never fails the request when the session lookup breaks", async () => {
    mockGetServerSession.mockRejectedValueOnce(new Error("session store down"));
    const res = await beacon({ path: "/" }, { "x-real-ip": "198.51.100.204" });
    expect(res.status).toBe(204);
  });

  it("refuses an oversized body before parsing it", async () => {
    const res = await beacon({ path: "/", referrer: "x".repeat(5000) }, { "x-real-ip": "198.51.100.201" });
    expect(res.status).toBe(413);
    expect(await prisma.pageView.count()).toBe(0);
  });

  it("answers 204 and records nothing for malformed JSON", async () => {
    const res = await POST(
      new Request("http://localhost/api/track", {
        method: "POST",
        headers: { "user-agent": CHROME, "x-real-ip": "198.51.100.202" },
        body: "{not json",
      }),
    );
    expect(res.status).toBe(204);
    expect(await prisma.pageView.count()).toBe(0);
  });

  it("restricts the admin report to admins", async () => {
    await expect(getTrafficReportAction(7)).rejects.toThrow();
    mockGetServerSession.mockResolvedValue({ user: { id: "u", role: "USER", active: true } } as never);
    await expect(getTrafficReportAction(7)).rejects.toThrow();
    mockGetServerSession.mockResolvedValue({ user: { id: "a", role: "ADMIN", active: true } } as never);
    await expect(getTrafficReportAction(7)).resolves.toMatchObject({ days: 7 });
    await expect(getTrafficReportAction(0)).rejects.toThrow();
  });
});
