import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { DIGIMON_TOPICS_URL, parseDigimonTopics } from "@/lib/news/digimonTopics";
import {
  runNewsFetch,
  startNewsFetch,
  NEWS_PAGE_INTERVAL_MS,
  NEWS_RETENTION_DAYS,
  NEWS_RUN_COOLDOWN_MS,
} from "@/lib/news/fetchFeeds";
import { decodeValidators, USER_AGENT } from "@/lib/ingest/fetch";

/**
 * lib/news/fetchFeeds.ts's policy: conditional requests, per-source fault
 * isolation, and dedup-by-url. Every test injects fetch -- same seam
 * tests/ingestFetch.test.ts uses for lib/ingest/fetch.ts, not a test-only
 * back door (production passes globalThis.fetch, the default).
 */

function rssFeed(items: { title: string; link: string; pubDate: string }[]): string {
  const body = items
    .map((item) => `<item><title>${item.title}</title><link>${item.link}</link><pubDate>${item.pubDate}</pubDate><description>Summary of ${item.title}</description></item>`)
    .join("");
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>Test Feed</title>${body}</channel></rss>`;
}

function response(status: number, body = "", headers: Record<string, string> = {}): Response {
  return new Response(status === 304 ? null : body, { status, headers });
}

/** A mock fetch typed like the real one, so a recorded call's url/init is readable. */
type FetchMock = (url: string, init?: RequestInit) => Promise<Response>;

async function createSource(overrides: Partial<{ feedUrl: string; enabled: boolean; lastEtag: string | null }> = {}) {
  return prisma.newsFeedSource.create({
    data: {
      label: "Test Source",
      feedUrl: overrides.feedUrl ?? `https://news-fetch.example/${crypto.randomUUID()}`,
      tier: "COMMUNITY",
      enabled: overrides.enabled ?? true,
      lastEtag: overrides.lastEtag ?? null,
    },
  });
}

// Each test's source(s) are cleaned up immediately after, not just once at
// the end of the file -- runNewsFetch fetches every enabled source in the
// database, so a leftover source from an earlier test would otherwise also
// receive whatever body the current test's mock returns and could win
// ownership of that test's item via the upsert-by-url dedup.
//
// runNewsFetch goes through the process-wide run guard (one pass at a time,
// then NEWS_RUN_COOLDOWN_MS), so each test -- and each repeat pass within a
// test -- first moves the clock past the cooldown. Only Date is faked.
function pastCooldown() {
  vi.setSystemTime(Date.now() + NEWS_RUN_COOLDOWN_MS + 1);
}

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterAll(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  pastCooldown();
});

afterEach(async () => {
  await prisma.newsItem.deleteMany({ where: { source: { feedUrl: { contains: "news-fetch.example" } } } });
  await prisma.newsFeedSource.deleteMany({ where: { feedUrl: { contains: "news-fetch.example" } } });
});

describe("runNewsFetch: fetching and storing", () => {
  it("stores items from a fresh 200 response and records the etag", async () => {
    const source = await createSource();
    const fetchImpl = vi.fn(async () =>
      response(
        200,
        rssFeed([
          { title: "First headline", link: `${source.feedUrl}/first`, pubDate: "Thu, 17 Sep 2026 12:00:00 GMT" },
          { title: "Second headline", link: `${source.feedUrl}/second`, pubDate: "Thu, 17 Sep 2026 10:00:00 GMT" },
        ]),
        { etag: '"v1"' },
      ),
    );

    const result = await runNewsFetch({ fetch: fetchImpl as unknown as typeof globalThis.fetch });
    expect(result.skipped).toBe(false);
    if (!result.skipped) expect(result.sourcesFetched).toBeGreaterThanOrEqual(1);

    const items = await prisma.newsItem.findMany({ where: { sourceId: source.id }, orderBy: { publishedAt: "desc" } });
    expect(items).toHaveLength(2);
    expect(items[0].title).toBe("First headline");
    expect(items[0].summary).toBe("Summary of First headline");

    const updated = await prisma.newsFeedSource.findUniqueOrThrow({ where: { id: source.id } });
    expect(updated.lastEtag).toBe('"v1"');
    expect(updated.lastError).toBeNull();
    expect(updated.lastFetchedAt).not.toBeNull();
  });

  it("stores only the chosen categories of a source that names some", async () => {
    const source = await createSource();
    await prisma.newsFeedSource.update({ where: { id: source.id }, data: { includeCategories: ["News", "Products"] } });
    const item = (title: string, categories: string) =>
      `<item><title>${title}</title><link>${source.feedUrl}/${title}</link><pubDate>Thu, 17 Sep 2026 12:00:00 GMT</pubDate>${categories}</item>`;
    const body =
      `<?xml version="1.0"?><rss version="2.0"><channel><title>Mixed</title>` +
      item("errata", "<category><![CDATA[News]]></category>") +
      item("sleeves", `<category domain="x">products</category><category>Overview</category>`) +
      item("betting", "<category>Overview</category>") +
      item("unfiled", "") +
      `</channel></rss>`;

    await runNewsFetch({ fetch: vi.fn(async () => response(200, body)) as unknown as typeof globalThis.fetch });

    const stored = await prisma.newsItem.findMany({ where: { sourceId: source.id }, orderBy: { title: "asc" } });
    expect(stored.map(({ title }) => title)).toEqual(["errata", "sleeves"]);
  });

  it("titles a post that has no title with its first line", async () => {
    const source = await createSource();
    const post = (id: string, text: string) =>
      `<item><link>${source.feedUrl}/${id}</link><description>${text}</description><pubDate>31 Dec 2026 23:07 +0000</pubDate></item>`;
    const long = "word ".repeat(40).trim();
    const body =
      `<?xml version="1.0"?><rss version="2.0"><channel><title>Posts</title>` +
      post("1", "Out now!&#xA;&#xA;Find it in stores.") +
      post("2", "One line") +
      post("3", long) +
      post("4", "") +
      `</channel></rss>`;

    await runNewsFetch({ fetch: vi.fn(async () => response(200, body)) as unknown as typeof globalThis.fetch });

    const stored = await prisma.newsItem.findMany({ where: { sourceId: source.id }, orderBy: { url: "asc" } });
    expect(stored.map(({ title, summary }) => ({ title, summary }))).toEqual([
      { title: "Out now!", summary: "Find it in stores." },
      { title: "One line", summary: null },
      { title: `${"word ".repeat(24).trim()}…`, summary: long },
    ]);
    expect(stored[0].publishedAt.toISOString()).toBe("2026-12-31T23:07:00.000Z");
  });

  it("dedups by url on a repeat fetch of the same items", async () => {
    const source = await createSource();
    const body = rssFeed([{ title: "Repeated", link: `${source.feedUrl}/repeated`, pubDate: "Thu, 17 Sep 2026 12:00:00 GMT" }]);
    const fetchImpl = vi.fn(async () => response(200, body));

    await runNewsFetch({ fetch: fetchImpl as unknown as typeof globalThis.fetch });
    pastCooldown();
    expect((await runNewsFetch({ fetch: fetchImpl as unknown as typeof globalThis.fetch })).skipped).toBe(false);

    const items = await prisma.newsItem.findMany({ where: { sourceId: source.id } });
    expect(items).toHaveLength(1);
  });

  it("sends the stored etag as If-None-Match and preserves it on a 304 without erroring", async () => {
    const source = await createSource({ lastEtag: '"cached"' });
    const fetchImpl = vi.fn<FetchMock>(async () => response(304));

    await runNewsFetch({ fetch: fetchImpl as unknown as typeof globalThis.fetch });

    const headers = fetchImpl.mock.calls.find((call) => call[0] === source.feedUrl)?.[1]?.headers as
      | Record<string, string>
      | undefined;
    expect(headers?.["If-None-Match"]).toBe('"cached"');

    const updated = await prisma.newsFeedSource.findUniqueOrThrow({ where: { id: source.id } });
    expect(updated.lastEtag).toBe('"cached"');
    expect(updated.lastError).toBeNull();
  });

  it("identifies itself with the shared User-Agent and asks for a feed", async () => {
    const source = await createSource();
    const fetchImpl = vi.fn<FetchMock>(async () => response(304));

    await runNewsFetch({ fetch: fetchImpl as unknown as typeof globalThis.fetch });

    const headers = fetchImpl.mock.calls.find((call) => call[0] === source.feedUrl)?.[1]?.headers as Record<string, string>;
    expect(headers["User-Agent"]).toBe(USER_AGENT);
    expect(headers.Accept).toContain("application/rss+xml");
    // First fetch: nothing stored, so no conditional headers.
    expect(headers["If-None-Match"]).toBeUndefined();
    expect(headers["If-Modified-Since"]).toBeUndefined();
  });

  it("stores Last-Modified from a feed that sends no ETag, and sends it back as If-Modified-Since", async () => {
    const source = await createSource();
    const lastModified = "Thu, 17 Sep 2026 12:00:00 GMT";
    const body = rssFeed([{ title: "Forum post", link: `${source.feedUrl}/post`, pubDate: lastModified }]);
    const fetchImpl = vi.fn<FetchMock>(async (_url, init) => {
      const sent = init?.headers as Record<string, string>;
      return sent["If-Modified-Since"] === lastModified ? response(304) : response(200, body, { "last-modified": lastModified });
    });

    await runNewsFetch({ fetch: fetchImpl as unknown as typeof globalThis.fetch });
    const stored = (await prisma.newsFeedSource.findUniqueOrThrow({ where: { id: source.id } })).lastEtag;
    expect(decodeValidators(stored)).toEqual({ etag: null, lastModified });

    pastCooldown();
    await runNewsFetch({ fetch: fetchImpl as unknown as typeof globalThis.fetch });
    const calls = fetchImpl.mock.calls.filter((call) => call[0] === source.feedUrl);
    expect(calls).toHaveLength(2);
    const second = calls[1][1]?.headers as Record<string, string>;
    expect(second["If-Modified-Since"]).toBe(lastModified);
    expect(second["If-None-Match"]).toBeUndefined();

    // The 304 kept both the stored validators and the items.
    const after = await prisma.newsFeedSource.findUniqueOrThrow({ where: { id: source.id } });
    expect(after.lastEtag).toBe(stored);
    expect(after.lastError).toBeNull();
    expect(await prisma.newsItem.count({ where: { sourceId: source.id } })).toBe(1);
  });

  it("sends both validators when a feed sent both", async () => {
    const source = await createSource();
    const fetchImpl = vi.fn<FetchMock>(async () =>
      response(200, rssFeed([]), { etag: '"v9"', "last-modified": "Thu, 17 Sep 2026 12:00:00 GMT" }),
    );
    await runNewsFetch({ fetch: fetchImpl as unknown as typeof globalThis.fetch });

    pastCooldown();
    fetchImpl.mockClear();
    await runNewsFetch({ fetch: fetchImpl as unknown as typeof globalThis.fetch });
    const headers = fetchImpl.mock.calls.find((call) => call[0] === source.feedUrl)?.[1]?.headers as Record<string, string>;
    expect(headers["If-None-Match"]).toBe('"v9"');
    expect(headers["If-Modified-Since"]).toBe("Thu, 17 Sep 2026 12:00:00 GMT");
  });

  it("clears stored validators when a 200 comes back with neither header", async () => {
    const source = await createSource({ lastEtag: '"stale"' });
    const fetchImpl = vi.fn<FetchMock>(async () => response(200, rssFeed([])));
    await runNewsFetch({ fetch: fetchImpl as unknown as typeof globalThis.fetch });
    expect((await prisma.newsFeedSource.findUniqueOrThrow({ where: { id: source.id } })).lastEtag).toBeNull();
  });

  it("isolates one source's failure from another's success", async () => {
    const failing = await createSource();
    const succeeding = await createSource();
    const fetchImpl = vi.fn<FetchMock>(async (url) => {
      if (url === failing.feedUrl) throw new Error("feed unreachable");
      return response(200, rssFeed([{ title: "Still works", link: `${succeeding.feedUrl}/ok`, pubDate: "Thu, 17 Sep 2026 12:00:00 GMT" }]));
    });

    await runNewsFetch({ fetch: fetchImpl as unknown as typeof globalThis.fetch });

    const failedSource = await prisma.newsFeedSource.findUniqueOrThrow({ where: { id: failing.id } });
    expect(failedSource.lastError).toContain("feed unreachable");

    const succeededItems = await prisma.newsItem.findMany({ where: { sourceId: succeeding.id } });
    expect(succeededItems).toHaveLength(1);
  });

  it("never fetches a disabled source", async () => {
    const disabled = await createSource({ enabled: false });
    const fetchImpl = vi.fn<FetchMock>(async () => response(200, rssFeed([])));

    await runNewsFetch({ fetch: fetchImpl as unknown as typeof globalThis.fetch });

    expect(fetchImpl.mock.calls.some((call) => call[0] === disabled.feedUrl)).toBe(false);
  });
});

describe("runNewsFetch: per-source timeout", () => {
  /** A fetch that never answers on its own, only when its signal aborts -- like a host that accepts and then stalls. */
  const hangingFetch: FetchMock = (_url, init) =>
    new Promise((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    });

  it("gives up on a stalled source, records the timeout, and still fetches the rest", async () => {
    const stalled = await createSource();
    const healthy = await createSource();
    const fetchImpl = vi.fn<FetchMock>(async (url, init) => {
      if (url === stalled.feedUrl) return hangingFetch(url, init);
      return response(200, rssFeed([{ title: "Arrived", link: `${healthy.feedUrl}/ok`, pubDate: "Thu, 17 Sep 2026 12:00:00 GMT" }]));
    });

    const result = await runNewsFetch({ fetch: fetchImpl as unknown as typeof globalThis.fetch, sourceTimeoutMs: 20 });
    expect(result.skipped).toBe(false);

    const stalledRow = await prisma.newsFeedSource.findUniqueOrThrow({ where: { id: stalled.id } });
    expect(stalledRow.lastError).toMatch(/^Timed out after/);
    expect(await prisma.newsItem.count({ where: { sourceId: healthy.id } })).toBe(1);
  });

  it("passes every request an abort signal", async () => {
    const source = await createSource();
    const fetchImpl = vi.fn<FetchMock>(async () => response(304));

    await runNewsFetch({ fetch: fetchImpl as unknown as typeof globalThis.fetch });

    const init = fetchImpl.mock.calls.find((call) => call[0] === source.feedUrl)?.[1];
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("run guard", () => {
  it("refuses a second pass while one is in flight, then cools down after it finishes", async () => {
    const source = await createSource();
    // Only the first fetch of this source is held; later passes answer at once.
    const gate: { release?: () => void } = {};
    const fetchImpl = vi.fn<FetchMock>(
      (url) =>
        new Promise((resolve) => {
          if (url === source.feedUrl && !gate.release) {
            gate.release = () => resolve(response(304));
          } else {
            resolve(response(304));
          }
        }),
    );
    const options = { fetch: fetchImpl as unknown as typeof globalThis.fetch };

    const first = startNewsFetch(options);
    expect(first.started).toBe(true);
    expect(startNewsFetch(options)).toEqual({ started: false, reason: "already-running" });
    expect(await runNewsFetch(options)).toEqual({ skipped: true, reason: "already-running" });

    await vi.waitFor(() => expect(gate.release).toBeDefined());
    gate.release?.();
    if (first.started) await first.completed;
    expect(fetchImpl.mock.calls.filter((call) => call[0] === source.feedUrl)).toHaveLength(1);

    // Freshly finished: the full cooldown remains (the clock is frozen between the two lines).
    expect(startNewsFetch(options)).toEqual({ started: false, reason: "cooling-down", retryAfterMs: NEWS_RUN_COOLDOWN_MS });

    pastCooldown();
    expect((await runNewsFetch(options)).skipped).toBe(false);
  });
});

function topic(type: string, href: string, title: string, date: string): string {
  return `<li class="${type}"><a href="${href}"><dl><dt></dt><dd><p>${title}</p><span>${date}</span></dd></dl></a></li>`;
}

function topicsPage(...topics: string[]): string {
  return `<div class="topicsCol"><div class="topicsCol_box"><ul class="infoCol topics">${topics.join("")}</ul></div></div>`;
}

describe("the Digimon home page", () => {
  it("reads the site's own topics, keeping the newest entry for each address", () => {
    const items = parseDigimonTopics(
      topicsPage(
        topic("cardlist", "cards/index.php?search=true", "ABYSS OF X [BT-28]", "Dec. 18, 2026"),
        topic("products", "products/deck/st-27/", "Diaboromon [ST-27]", "Dec. 11, 2026"),
        topic("products", "https://join.carddass.com/en/survey/products/detail/742", "Questionnaire", "Dec. 4, 2026"),
        topic("rule", "/rule/", "Rule (Q&amp;A) updated", "Dec. 4, 2026"),
        topic("rule", "/rule/", "Rules Manual updated", "Nov. 20, 2026"),
        topic("news", "/news/letter.php", "Undated", ""),
      ),
    );

    expect(items).toEqual([
      {
        title: "Diaboromon [ST-27]",
        url: "https://world.digimoncard.com/products/deck/st-27/",
        summary: null,
        publishedAt: new Date("2026-12-11T00:00:00Z"),
      },
      {
        title: "Rule (Q&A) updated",
        url: "https://world.digimoncard.com/rule/",
        summary: null,
        publishedAt: new Date("2026-12-04T00:00:00Z"),
      },
    ]);
  });

  it("reports a page with no topics as an error", () => {
    expect(() => parseDigimonTopics("<html></html>")).toThrow(/No topics/);
  });

  it("is fetched at most once a day", async () => {
    // The test database may already hold the seeded source.
    const existing = await prisma.newsFeedSource.findUnique({ where: { feedUrl: DIGIMON_TOPICS_URL } });
    await prisma.newsFeedSource.upsert({
      where: { feedUrl: DIGIMON_TOPICS_URL },
      update: { enabled: true, lastFetchedAt: null },
      create: { label: "Digimon", feedUrl: DIGIMON_TOPICS_URL, tier: "OFFICIAL" },
    });
    const fetchImpl = vi.fn<FetchMock>(async (url) =>
      url === DIGIMON_TOPICS_URL ? response(200, topicsPage(topic("news", "/news/test-only", "Test", "Dec. 18, 2026"))) : response(304),
    );
    const options = { fetch: fetchImpl as unknown as typeof globalThis.fetch };
    const reads = () => fetchImpl.mock.calls.filter((call) => call[0] === DIGIMON_TOPICS_URL).length;

    try {
      await runNewsFetch(options);
      expect(reads()).toBe(1);
      expect(await prisma.newsItem.count({ where: { url: `${DIGIMON_TOPICS_URL}news/test-only` } })).toBe(1);

      pastCooldown();
      await runNewsFetch(options);
      expect(reads()).toBe(1);

      vi.setSystemTime(Date.now() + NEWS_PAGE_INTERVAL_MS);
      await runNewsFetch(options);
      expect(reads()).toBe(2);
    } finally {
      await prisma.newsItem.deleteMany({ where: { url: `${DIGIMON_TOPICS_URL}news/test-only` } });
      if (!existing) await prisma.newsFeedSource.delete({ where: { feedUrl: DIGIMON_TOPICS_URL } });
    }
  });
});

describe("runNewsFetch: retention", () => {
  it("brings back an archived item that is published again", async () => {
    const source = await createSource();
    const url = `${source.feedUrl}/rules`;
    await prisma.newsItem.create({
      data: { sourceId: source.id, title: "Rules", url, publishedAt: new Date("2020-01-01"), archivedAt: new Date() },
    });
    const body = rssFeed([{ title: "Rules updated", link: url, pubDate: new Date().toUTCString() }]);

    await runNewsFetch({ fetch: vi.fn(async () => response(200, body)) as unknown as typeof globalThis.fetch });

    expect((await prisma.newsItem.findUniqueOrThrow({ where: { url } })).archivedAt).toBeNull();
  });

  it("archives items older than the retention window instead of deleting them", async () => {
    const source = await createSource();
    const old = await prisma.newsItem.create({
      data: {
        sourceId: source.id,
        title: "Old item",
        url: `${source.feedUrl}/old`,
        publishedAt: new Date(Date.now() - (NEWS_RETENTION_DAYS + 5) * 24 * 60 * 60 * 1000),
      },
    });
    const fetchImpl = vi.fn(async () => response(200, rssFeed([])));

    await runNewsFetch({ fetch: fetchImpl as unknown as typeof globalThis.fetch });

    const archived = await prisma.newsItem.findUniqueOrThrow({ where: { id: old.id } });
    expect(archived.archivedAt).not.toBeNull();
  });
});
