import * as cheerio from "cheerio";
import type { Candidate, RawPayloadRecord } from "../types";
import {
  assertPageYield,
  decodePublisherPayload,
  fetchPublisherPages,
  type PageYield,
  type PublisherPageSpec,
} from "./publisherHtml";
import { isRecentEnough, parseCandidateDateText } from "./shared";
import type { FetchContext, Provider } from "./types";

/**
 * PHD Games, a US distributor, which posts an article for each Flesh and Blood
 * release with an item code and a date for every product in it.
 *
 * Flesh and Blood's own site refuses automated requests, so most of its products
 * had TCGplayer alone. A distributor is a second, separate line to the publisher.
 *
 * Read for Flesh and Blood only. Its dates are the ones first solicited and are
 * not always updated: in December 2026 it still gave 16 April for a Yu-Gi-Oh!
 * set that Konami listed for 30 April.
 */

const PROVIDER_KEY = "phd-games";
const GAME = "flesh-and-blood";
const ORIGIN = "phd-games";

/** The site's search feed: its newest ten matches, more than a year of posts, with their full text. */
export const PHD_PAGES: readonly PublisherPageSpec[] = [
  { key: "phd-flesh-and-blood", url: "https://www.phdgames.com/?s=flesh+and+blood&feed=rss2" },
];

const GAME_PREFIX = /^Flesh (?:and|&) Blood(?:\s+TCG)?\s*:\s*/i;
const ITEM_CODE = /\bItem Code:\s*(FAB\w+)/i;
const RELEASES = /\bReleases?\s+([A-Z][a-z]+ \d{1,2}, \d{4})/;
const PACKAGING = /\s+(?:(?:Booster|Deck)\s+)?Display$/i;
const ARMORY_DECK = /^(.+?)\s+Armory Deck$/i;

/**
 * A wholesale listing's name as the product's own: "Mortimer Armory Deck
 * [Limitations Apply]" is "Armory Deck: Mortimer", "Outbreak Booster Display"
 * is "Outbreak".
 */
function productName(listing: string): string {
  return listing
    .replace(GAME_PREFIX, "")
    .replace(/\s*\[[^\]]*\]/g, "")
    .trim()
    .replace(PACKAGING, "")
    .replace(ARMORY_DECK, "Armory Deck: $1")
    .replace(/^Silver Age (?!Chapter)/i, "Silver Age: ")
    .trim();
}

function parsePhdGames(payload: RawPayloadRecord): Candidate[] {
  const pages = decodePublisherPayload(PROVIDER_KEY, payload);
  const candidates: Candidate[] = [];
  const totals: PageYield = { rows: 0, dated: 0 };
  const seen = new Set<string>();

  for (const spec of PHD_PAGES) {
    const xml = pages[spec.key];
    if (xml === undefined) continue;

    const $feed = cheerio.load(xml, { xml: true });
    $feed("item").each((_, item) => {
      const url = $feed(item).children("link").first().text().trim() || spec.url;
      const $ = cheerio.load($feed(item).children("content\\:encoded").first().text());
      $("br").replaceWith(" ");

      $("p").each((__, element) => {
        const text = $(element).text().replace(/\s+/g, " ").trim();
        // The search also matches sleeves and other games' posts; those don't name the game.
        if (!GAME_PREFIX.test(text)) return;
        const itemCode = ITEM_CODE.exec(text)?.[1].toUpperCase();
        if (!itemCode) return;
        totals.rows += 1;

        const dateText = RELEASES.exec(text)?.[1];
        if (!dateText) return;
        const date = parseCandidateDateText(dateText);
        if (date.kind !== "EXACT") return;
        totals.dated += 1;

        // Newest post first, so a later correction of the same product wins.
        if (seen.has(itemCode)) return;
        seen.add(itemCode);

        const name = productName(text.split(/\s*Publisher:/i)[0]);
        if (!name || !isRecentEnough(date, payload.fetchedAt)) return;
        candidates.push({
          origin: ORIGIN,
          game: GAME,
          externalIds: { [ORIGIN]: itemCode },
          name,
          // The item code is the distributor's own, not the game's set code.
          code: null,
          date,
          region: "GLOBAL",
          type: "SHELF",
          url,
        });
      });
    });
  }

  assertPageYield(PROVIDER_KEY, totals);
  return candidates;
}

export const phdGamesProvider: Provider = {
  key: PROVIDER_KEY,
  origin: ORIGIN,
  tier: "RETAILER",
  games: [GAME],
  parserVersion: 1,
  fetch: (ctx: FetchContext) => fetchPublisherPages(PROVIDER_KEY, PHD_PAGES, ctx),
  parse: parsePhdGames,
};
