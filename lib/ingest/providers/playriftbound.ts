import * as cheerio from "cheerio";
import { z } from "zod";
import { decodeValidators, encodeValidators, fetchConditional } from "../fetch";
import { isPlaceholderName } from "../identity";
import { decodePayloadBody } from "../normalize";
import type { Candidate, CandidateDate, RawPayloadRecord } from "../types";
import {
  failedPayload,
  isRecentEnough,
  notModifiedPayload,
  okPayload,
  parseCandidateDateText,
  parseDaySpanText,
  parseErrorFor,
} from "./shared";
import type { FetchContext, Provider } from "./types";

/**
 * Riftbound's own news site -- its first OFFICIAL-tier origin.
 *
 * Until now Riftbound had tcgcsv (RETAILER) and wikipedia (COMMUNITY), so its
 * dates could only ever publish through gate rule G2. Neither of those origins
 * carries a "Pre-Rift" date at all -- Riftbound's own term for the week-early
 * local-store event that precedes a set's worldwide release -- and nothing else
 * in the registry does either, per registry.ts's note that Riot's site was
 * originally skipped as "news and a get-started page". That was true of the
 * page originally evaluated; it is not true of this one.
 *
 * `/en-us/news/announcements/` turns out to publish exactly the missing data,
 * in a genuinely consistent shape: every set announcement carries an `<h2>Set
 * N: Name</h2>` heading followed by a plain-language info list --
 * `3-Letter Code`, `Pre-Rift`, `Release` -- inside prose that is otherwise
 * ordinary marketing copy. A companion fan site (riftbound.gg) has the same
 * information in actual HTML tables, which would parse more cleanly, but its
 * robots.txt disallows `anthropic-ai`/`Claude-Web`/`GPTBot` by name (a Raptive
 * ad-network requirement) -- deliberately not worked around here by presenting
 * as a different user-agent, since that is the site's stated policy, not an
 * accident of technical detection. playriftbound.com's robots.txt is wide open.
 *
 * Two-phase fetch, unlike every other provider in this file: the article URLs
 * are not known ahead of time, so Fetch reads the announcements index first,
 * discovers which articles exist, and then fetches each of those -- all before
 * returning, so Parse is still handed a complete, static snapshot and stays a
 * pure function of it. Most articles are merch-store updates or FAQs with zero
 * set sections; that is normal, not drift, so unlike the Bandai and MediaWiki
 * providers there is no assertion that every fetch must yield a row. The one
 * failure this can still detect is the index itself losing every recognisable
 * article link, which means the site was redesigned out from under the
 * selector -- see the drift check in `parsePlayriftbound`.
 */

const PROVIDER_KEY = "playriftbound";
const GAME = "riftbound";
const ORIGIN = "riot-official";
const BASE_URL = "https://playriftbound.com";
const INDEX_URL = `${BASE_URL}/en-us/news/announcements/`;

// ---------------------------------------------------------------------------
// Fetch
// ---------------------------------------------------------------------------

/** An announcement article link on the index page: "/en-us/news/announcements/<slug>", with or without a trailing slash. */
/**
 * Articles fetched on every run whether or not the index links them.
 *
 * The announcements index lists only Riot's latest dozen posts, and the one
 * article that carries set dates ("Products and Sets into 2027") is an
 * evergreen roadmap, not news -- so each new merch update or FAQ pushes it
 * further down until it falls off the page. That happened on 2026-09-17: the
 * provider went from 6 candidates to 0 overnight and has yielded none since, with
 * no error, because "most posts have no set section" is the normal case and
 * nothing asserts otherwise. Riftbound's only OFFICIAL claims (every Pre-Rift
 * date, and the G1 publication of each release date) silently stopped arriving.
 *
 * A pinned slug that Riot removes fails the fetch loudly, which is the right way
 * round: a missing roadmap should page someone, not look like a quiet week. When
 * Riot publishes next year's roadmap, add its slug here.
 */
export const PINNED_ARTICLE_SLUGS: readonly string[] = ["products-and-sets-into-2027"];

const ARTICLE_PATH =/^\/en-us\/news\/announcements\/([a-z0-9-]+)\/?$/;

/**
 * Every announcement slug linked from the index page.
 *
 * Resolved against INDEX_URL before matching, so both a relative href
 * ("/en-us/news/announcements/foo") and an absolute one (the page's own
 * language-switcher links) reduce to a pathname the same regex can judge --
 * and so a language-switcher link to "/de-de/..." is naturally excluded rather
 * than needing its own carve-out.
 */
function discoverArticleSlugs(indexHtml: string): string[] {
  const $ = cheerio.load(indexHtml);
  const slugs = new Set<string>();

  $("a[href]").each((_, element) => {
    const href = $(element).attr("href");
    if (!href) return;
    let pathname: string;
    try {
      pathname = new URL(href, INDEX_URL).pathname;
    } catch {
      return;
    }
    const match = ARTICLE_PATH.exec(pathname);
    if (match) slugs.add(match[1]);
  });

  return [...slugs];
}

/** What this provider stores: the index page plus every article page it linked to, one payload per run. */
const storedPayloadSchema = z.object({
  index: z.string(),
  articles: z.record(z.string(), z.string()),
});

/**
 * Fetches the announcements index, then every article it links to, and stores
 * both as one payload.
 *
 * Assembled into a single blob for the same reason the multi-page providers
 * in publisherHtml.ts and mediawiki.ts are: a 304 on one piece would leave a
 * hole the FetchContext cannot fill, since it carries last run's *hash* and
 * not last run's body. The whole assembled payload is compared by content
 * hash instead, which still skips parsing and everything downstream on a
 * quiet week -- most weeks, for a page that changes when Riot posts news.
 */
export async function fetchPlayriftbound(ctx: FetchContext): Promise<RawPayloadRecord> {
  try {
    const indexResult = await fetchConditional({
      url: INDEX_URL,
      fetch: ctx.fetch,
      signal: ctx.signal,
      accept: "text/html,application/xhtml+xml",
      validators: decodeValidators(ctx.etag),
    });
    if (indexResult.kind === "not-modified") {
      throw new Error("unexpected 304 for the announcements index");
    }

    const articles: Record<string, string> = {};
    for (const slug of new Set([...discoverArticleSlugs(indexResult.body), ...PINNED_ARTICLE_SLUGS])) {
      const result = await fetchConditional({
        url: `${INDEX_URL}${slug}/`,
        fetch: ctx.fetch,
        signal: ctx.signal,
        accept: "text/html,application/xhtml+xml",
        validators: decodeValidators(ctx.etag),
      });
      if (result.kind === "not-modified") continue;
      articles[slug] = result.body;
    }

    const payload = okPayload({
      scanRunId: ctx.scanRunId,
      providerKey: PROVIDER_KEY,
      value: { index: indexResult.body, articles },
      fetchedAt: ctx.now,
      etag: encodeValidators({}),
    });

    if (ctx.contentHash && ctx.contentHash === payload.contentHash) {
      return notModifiedPayload({
        scanRunId: ctx.scanRunId,
        providerKey: PROVIDER_KEY,
        contentHash: payload.contentHash,
        fetchedAt: ctx.now,
      });
    }

    return payload;
  } catch (error) {
    return failedPayload({ scanRunId: ctx.scanRunId, providerKey: PROVIDER_KEY, fetchedAt: ctx.now, error });
  }
}

// ---------------------------------------------------------------------------
// Parse
// ---------------------------------------------------------------------------

/** "Set 6: Legacy" -> "Legacy". "Set 8" (no colon -- Riot's own marker for a set with no name locked yet) does not match, same reasoning as identity.ts's isPlaceholderName. */
const SET_HEADING = /^Set\s+\d+\s*:\s*(.+)$/i;

const CODE_LINE = /^3-Letter Code:\s*(.+)$/i;
const PRERELEASE_LINE = /^Pre-Rift:\s*(.+)$/i;
const RELEASE_LINE = /^Release:\s*(.+)$/i;

/** "The Reckoning" -> "the-reckoning", for an external id that reads sensibly next to the article slug. */
function slugifyName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

type SectionProduct = {
  name: string;
  code: string | null;
  release: CandidateDate | null;
  prerelease: CandidateDate | null;
};

/**
 * The products in one set's section, which runs to the next <h2>: the set
 * itself, then any <h3> product with an info list of its own.
 *
 * "Set 6: Legacy" is followed by an h3 "Proving Grounds, 2nd Edition" with its
 * own "3-Letter Code: PG2" and "Release: February 19, 2027". Reading those as
 * the set's once made Legacy release on 2027-02-19. So the set's own facts come
 * first in its section, the first value of each wins, and a *different* code
 * line means the section has moved on to another product, named by the h3 above
 * it. Most h3s are commentary and state no code, so they yield nothing.
 */
function readSection($: cheerio.CheerioAPI, heading: Parameters<cheerio.CheerioAPI>[0], setName: string): SectionProduct[] {
  let current: SectionProduct = { name: setName, code: null, release: null, prerelease: null };
  const products = [current];
  let subheading: string | null = null;

  for (const sibling of $(heading).nextUntil("h2").get()) {
    const nodes = $(sibling).is("h3") ? [sibling] : $(sibling).find("h3, li").get();
    for (const node of nodes) {
      const text = $(node).text().replace(/\s+/g, " ").trim();
      if (node.tagName === "h3") {
        subheading = text;
        continue;
      }

      const code = CODE_LINE.exec(text)?.[1].trim();
      if (code) {
        if (current.code !== null && code !== current.code) {
          // Without a heading there is no name to give it. Its facts are still
          // not the previous product's, so they are read and then dropped.
          current = { name: subheading ?? "", code, release: null, prerelease: null };
          products.push(current);
        }
        current.code = code;
        continue;
      }

      const prerelease = PRERELEASE_LINE.exec(text)?.[1];
      if (prerelease) {
        current.prerelease ??= parseDaySpanText(prerelease);
        continue;
      }

      const release = RELEASE_LINE.exec(text)?.[1];
      if (release) current.release ??= parseCandidateDateText(release.replace(/\s*\([^)]*\)\s*$/, ""));
    }
  }

  return products.filter((product) => !isPlaceholderName(product.name));
}

function parseArticle(args: { slug: string; html: string; url: string; fetchedAt: Date }): Candidate[] {
  const { slug, html, url, fetchedAt } = args;
  const $ = cheerio.load(html);
  const candidates: Candidate[] = [];

  $("h2").each((_, heading) => {
    const headingText = $(heading).text().replace(/\s+/g, " ").trim();
    const match = SET_HEADING.exec(headingText);
    if (!match) return;

    const name = match[1].trim();
    // A row whose name is a placeholder is a reserved slot, not a product --
    // same rule mediawiki.ts applies to a wiki's own "TBA" rows, and the same
    // reason: refusing it here is what stops it becoming an identity key.
    if (isPlaceholderName(name)) return;

    for (const product of readSection($, heading, name)) {
      const externalIds = { [ORIGIN]: `${slug}:${slugifyName(product.name)}` };
      const base = { origin: ORIGIN, game: GAME, name: product.name, code: product.code, region: "GLOBAL" as const, url };
      const { release, prerelease } = product;

      if (release && release.kind !== "TBD" && isRecentEnough(release, fetchedAt)) {
        candidates.push({ ...base, externalIds: { ...externalIds }, date: release, type: "SHELF" });
      }
      // Unlike the shelf date, a dateless Pre-Rift is not worth an event: "this
      // set will have a Pre-Rift at some point" is not news, and every other
      // origin already covers "announced but undated" for the shelf date.
      if (prerelease && prerelease.kind !== "TBD" && isRecentEnough(prerelease, fetchedAt)) {
        candidates.push({ ...base, externalIds: { ...externalIds }, date: prerelease, type: "PRERELEASE" });
      }
    }
  });

  return candidates;
}

function decodePlayriftboundPayload(payload: RawPayloadRecord): { index: string; articles: Record<string, string> } {
  const decoded = storedPayloadSchema.safeParse(decodePayloadBody(payload));
  if (!decoded.success) {
    const issue = decoded.error.issues[0];
    throw parseErrorFor(PROVIDER_KEY, issue.path.map(String).join(".") || "body", issue.message, decoded.error);
  }
  return decoded.data;
}

/**
 * Most announcements are merch-store updates, FAQs and roadmap posts with no
 * set section at all -- that is the normal case, not drift, so there is no
 * assertion that every run must yield a candidate the way there is for the
 * Bandai and MediaWiki providers. The one thing that *is* drift is the index
 * page itself losing every article link it should have: that means the site's
 * markup changed under the selector, not that there was no news this week.
 */
function parsePlayriftbound(payload: RawPayloadRecord): Candidate[] {
  const { index, articles } = decodePlayriftboundPayload(payload);

  if (discoverArticleSlugs(index).length === 0) {
    throw parseErrorFor(PROVIDER_KEY, "index", "no announcement article links matched on the index page");
  }

  const candidates: Candidate[] = [];
  for (const [slug, html] of Object.entries(articles)) {
    candidates.push(
      ...parseArticle({ slug, html, url: `${INDEX_URL}${slug}/`, fetchedAt: payload.fetchedAt }),
    );
  }
  return candidates;
}

export const playriftboundProvider: Provider = {
  key: PROVIDER_KEY,
  origin: ORIGIN,
  tier: "OFFICIAL",
  games: [GAME],
  parserVersion: 2,
  listsFullRange: true,
  fetch: fetchPlayriftbound,
  parse: parsePlayriftbound,
};
