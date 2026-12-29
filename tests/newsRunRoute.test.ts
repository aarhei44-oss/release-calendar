import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * app/api/news/run/route.ts: auth, and the run guard in lib/news/fetchFeeds.ts
 * as the route exposes it. The guard is the real one -- only its edges are
 * mocked: the news repo (no DB) and global fetch (no network). That way "a
 * second trigger doesn't start a second pass" is checked against what the
 * pass actually does (list sources, fetch them), not against a stand-in.
 *
 * The guard is process-wide state, so every test must let its pass finish
 * (backgroundSettled) and each starts with the clock moved past the cooldown.
 * Only Date is faked: vi.waitFor needs real timers.
 */

vi.mock("next-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next-auth")>();
  return { ...actual, getServerSession: vi.fn() };
});

const repo = vi.hoisted(() => ({
  listEnabledSources: vi.fn(),
  recordFetchOutcome: vi.fn(),
  upsertItems: vi.fn(),
  pruneOldItems: vi.fn(),
}));
vi.mock("@/data/news/newsRepo", () => repo);

const logEvent = vi.hoisted(() => vi.fn());
vi.mock("@/lib/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/logger")>()),
  logEvent,
}));

import { getServerSession } from "next-auth";
import { POST } from "@/app/api/news/run/route";
import { NEWS_RUN_COOLDOWN_MS } from "@/lib/news/fetchFeeds";

const mockGetServerSession = vi.mocked(getServerSession);
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

const SOURCE = { id: "source-1", feedUrl: "https://feed.example/rss", lastEtag: null };

function sessionFor(role: "USER" | "ADMIN") {
  return {
    user: { id: "user-1", role, active: true },
    expires: new Date(Date.now() + 60_000).toISOString(),
  };
}

function request(options: { auth?: string } = {}) {
  const headers: Record<string, string> = {};
  if (options.auth) headers.authorization = options.auth;
  return new Request("http://localhost/api/news/run", { method: "POST", headers });
}

const asCron = () => request({ auth: "Bearer correct-token" });

function backgroundLogs() {
  return logEvent.mock.calls.map(([fields]) => fields).filter((fields) => fields.action === "news.trigger.background");
}

/** Waits until `count` background passes have logged their outcome -- i.e. finished and released the guard. */
async function backgroundSettled(count = 1) {
  await vi.waitFor(() => expect(backgroundLogs()).toHaveLength(count));
}

/**
 * Makes the next source fetch hang until the returned function is called, so a
 * pass stays in flight. Waits for the fetch to actually be issued first.
 */
async function holdNextFetch(): Promise<() => void> {
  let release: (() => void) | undefined;
  fetchMock.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        release = () => resolve(new Response(null, { status: 304 }));
      }),
  );
  return () => {
    if (!release) throw new Error("held fetch was never issued");
    release();
  };
}

async function waitForFetchIssued(times = 1) {
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(times));
}

describe("POST /api/news/run", () => {
  const originalToken = process.env.NEWS_TRIGGER_TOKEN;

  beforeAll(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
  });

  afterAll(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    // Past any cooldown a previous test's pass left behind.
    vi.setSystemTime(Date.now() + NEWS_RUN_COOLDOWN_MS + 60_000);

    repo.listEnabledSources.mockReset().mockResolvedValue([SOURCE]);
    repo.recordFetchOutcome.mockReset().mockResolvedValue({});
    repo.upsertItems.mockReset().mockResolvedValue(undefined);
    repo.pruneOldItems.mockReset().mockResolvedValue({ count: 0 });
    logEvent.mockReset();
    fetchMock.mockReset().mockResolvedValue(new Response(null, { status: 304 }));
    vi.stubGlobal("fetch", fetchMock);
    mockGetServerSession.mockReset();
    mockGetServerSession.mockResolvedValue(null);
    process.env.NEWS_TRIGGER_TOKEN = "correct-token";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalToken === undefined) delete process.env.NEWS_TRIGGER_TOKEN;
    else process.env.NEWS_TRIGGER_TOKEN = originalToken;
  });

  describe("auth", () => {
    it("rejects a request with no bearer token and no session", async () => {
      const response = await POST(request());
      expect(response.status).toBe(401);
      expect(repo.listEnabledSources).not.toHaveBeenCalled();
    });

    it("rejects a request with the wrong bearer token", async () => {
      const response = await POST(request({ auth: "Bearer wrong-token" }));
      expect(response.status).toBe(401);
      expect(repo.listEnabledSources).not.toHaveBeenCalled();
    });

    it("fails closed when NEWS_TRIGGER_TOKEN is unset, even with a bearer token presented", async () => {
      delete process.env.NEWS_TRIGGER_TOKEN;
      const response = await POST(request({ auth: "Bearer anything" }));
      expect(response.status).toBe(401);
      expect(repo.listEnabledSources).not.toHaveBeenCalled();
    });

    it("rejects a signed-in non-admin session with no bearer token", async () => {
      mockGetServerSession.mockResolvedValue(sessionFor("USER"));
      const response = await POST(request());
      expect(response.status).toBe(401);
      expect(repo.listEnabledSources).not.toHaveBeenCalled();
    });

    it("accepts the correct bearer token and runs one pass over the sources", async () => {
      const response = await POST(asCron());
      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({ status: "accepted" });
      await backgroundSettled();
      expect(repo.listEnabledSources).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe(SOURCE.feedUrl);
      expect(backgroundLogs()[0]).toMatchObject({ outcome: "success", via: "token", sourcesFetched: 1 });
    });

    it("accepts an admin session with no bearer token", async () => {
      mockGetServerSession.mockResolvedValue(sessionFor("ADMIN"));
      const response = await POST(request());
      expect(response.status).toBe(202);
      await backgroundSettled();
      expect(repo.listEnabledSources).toHaveBeenCalledTimes(1);
      expect(backgroundLogs()[0]).toMatchObject({ outcome: "success", via: "admin" });
    });
  });

  describe("in-flight guard", () => {
    it("refuses a second token trigger while a pass is running, without starting a second pass", async () => {
      const release = await holdNextFetch();
      expect((await POST(asCron())).status).toBe(202);
      await waitForFetchIssued();

      const second = await POST(asCron());
      expect(second.status).toBe(409);
      expect(await second.json()).toEqual({ status: "already-running" });
      expect(repo.listEnabledSources).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      release();
      await backgroundSettled();
      expect(repo.listEnabledSources).toHaveBeenCalledTimes(1);
    });

    it("shares one guard between the cron token and admin sessions", async () => {
      const release = await holdNextFetch();
      expect((await POST(asCron())).status).toBe(202);
      await waitForFetchIssued();

      mockGetServerSession.mockResolvedValue(sessionFor("ADMIN"));
      expect((await POST(request())).status).toBe(409);
      expect(repo.listEnabledSources).toHaveBeenCalledTimes(1);

      release();
      await backgroundSettled();
    });

    it("refuses many parallel triggers but one", async () => {
      const release = await holdNextFetch();
      const responses = await Promise.all(Array.from({ length: 5 }, () => POST(asCron())));
      expect(responses.map((r) => r.status).sort()).toEqual([202, 409, 409, 409, 409]);
      await waitForFetchIssued();
      expect(repo.listEnabledSources).toHaveBeenCalledTimes(1);

      release();
      await backgroundSettled();
    });

    it("gives an unauthorized caller the same 401 while a pass is in flight", async () => {
      const release = await holdNextFetch();
      expect((await POST(asCron())).status).toBe(202);
      await waitForFetchIssued();

      const denied = await POST(request({ auth: "Bearer wrong-token" }));
      expect(denied.status).toBe(401);
      expect(await denied.json()).toEqual({ error: "Unauthorized" });
      const noSession = await POST(request());
      expect(noSession.status).toBe(401);
      expect(await noSession.json()).toEqual({ error: "Unauthorized" });

      release();
      await backgroundSettled();
    });
  });

  describe("release and cooldown", () => {
    it("refuses a trigger within 15 minutes of a pass finishing, for token and admin alike", async () => {
      expect((await POST(asCron())).status).toBe(202);
      await backgroundSettled();

      const cooling = await POST(asCron());
      expect(cooling.status).toBe(429);
      expect(cooling.headers.get("Retry-After")).toBe(String(NEWS_RUN_COOLDOWN_MS / 1000));
      expect(await cooling.json()).toEqual({ status: "cooling-down", retryAfterSeconds: NEWS_RUN_COOLDOWN_MS / 1000 });

      vi.setSystemTime(Date.now() + NEWS_RUN_COOLDOWN_MS - 60_000);
      mockGetServerSession.mockResolvedValue(sessionFor("ADMIN"));
      const adminCooling = await POST(request());
      expect(adminCooling.status).toBe(429);
      expect(adminCooling.headers.get("Retry-After")).toBe("60");

      expect(repo.listEnabledSources).toHaveBeenCalledTimes(1);
    });

    it("releases the guard after a successful pass: accepted again once the cooldown has passed", async () => {
      expect((await POST(asCron())).status).toBe(202);
      await backgroundSettled();

      vi.setSystemTime(Date.now() + NEWS_RUN_COOLDOWN_MS);
      expect((await POST(asCron())).status).toBe(202);
      await backgroundSettled(2);
      expect(repo.listEnabledSources).toHaveBeenCalledTimes(2);
    });

    it("releases the guard after a failed pass, still logging the failure, and applies the cooldown", async () => {
      repo.listEnabledSources.mockRejectedValueOnce(new Error("database is locked"));

      expect((await POST(asCron())).status).toBe(202);
      await backgroundSettled();
      expect(backgroundLogs()[0]).toMatchObject({ outcome: "error", error: "database is locked" });

      // Released (not 409), but a failed pass still hit hosts, so it cools down.
      expect((await POST(asCron())).status).toBe(429);

      vi.setSystemTime(Date.now() + NEWS_RUN_COOLDOWN_MS);
      expect((await POST(asCron())).status).toBe(202);
      await backgroundSettled(2);
      expect(backgroundLogs()[1]).toMatchObject({ outcome: "success" });
    });

    it("releases the guard when the pass throws synchronously before its first await", async () => {
      repo.listEnabledSources.mockImplementationOnce(() => {
        throw new Error("thrown synchronously");
      });

      const response = await POST(asCron());
      expect(response.status).toBe(202);
      await backgroundSettled();
      expect(backgroundLogs()[0]).toMatchObject({ outcome: "error", error: "thrown synchronously" });

      vi.setSystemTime(Date.now() + NEWS_RUN_COOLDOWN_MS);
      expect((await POST(asCron())).status).toBe(202);
      await backgroundSettled(2);
    });

    it("does not let a failure in the background pass reject the request", async () => {
      repo.pruneOldItems.mockRejectedValueOnce(new Error("feed blew up"));

      const response = await POST(asCron());
      expect(response.status).toBe(202);
      await backgroundSettled();
      expect(backgroundLogs()[0]).toMatchObject({ outcome: "error", error: "feed blew up" });
    });
  });
});
