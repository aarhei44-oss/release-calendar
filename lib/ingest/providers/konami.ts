import * as cheerio from "cheerio";
import type { Candidate, RawPayloadRecord } from "../types";
import {
  assertPageYield,
  decodePublisherPayload,
  fetchPublisherPages,
  productSlug,
  type PageYield,
  type PublisherPageSpec,
} from "./publisherHtml";
import { isRecentEnough, parseErrorFor, parseIsoDateUtc } from "./shared";
import type { FetchContext, Provider } from "./types";

/**
 * Konami's North American Yu-Gi-Oh! TCG product pages (yugioh-card.com/en), the
 * game's OFFICIAL origin.
 *
 * Each category is one page listing every product it ever had, newest first,
 * with a name, a "Release Date: MM/DD/YYYY" and a link to the product's page.
 *
 * The dates are North America's. Europe and Oceania get most sets a day
 * earlier, which is the date YGOPRODeck states. They are emitted as GLOBAL like
 * every other English-language publisher here, so that they land on the same
 * event as the other sources' claims.
 *
 * Product pages also state an "Official Tournament Store Launch Date", two days
 * before release. It is not read: it is an early sale, not the Sneak Peek event
 * that ../prerelease.ts computes for the Sunday before, and a stated PRERELEASE
 * would replace that one.
 */

const PROVIDER_KEY = "konami";
const GAME = "yugioh-tcg";
const ORIGIN = "konami-official";

/** Every category of card product. "accessories" and "digital" are not card releases. */
const CATEGORIES = [
  "booster-pack",
  "structure-deck",
  "starter-deck",
  "tins",
  "tournament-packs",
  "others",
  "speed-duel",
] as const;

export const KONAMI_PAGES: readonly PublisherPageSpec[] = CATEGORIES.map((category) => ({
  key: `konami-${category}`,
  url: `https://www.yugioh-card.com/en/products/${category}/`,
}));

const US_DATE = /(\d{1,2})\/(\d{1,2})\/(\d{4})/;
const GAME_PREFIX = /^Yu-Gi-Oh!\s+(?:TRADING CARD GAME|TCG)\s+/i;
/** Display pieces sold beside the cards, listed under "Others". */
const NOT_A_RELEASE = /\bstainless steel\b/i;
/**
 * A page address is the set code when it has the shape of one ("/products/mzmc/").
 * Longer ones are not codes: "ots30" is OP30, "2024tin" is MP24.
 */
const CODE_SLUG = /^[a-z][a-z0-9]{3}$/;

function parseUsDate(text: string): Date | null {
  const match = US_DATE.exec(text);
  if (!match) return null;
  const [, month, day, year] = match;
  return parseIsoDateUtc(`${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`);
}

function parseKonami(payload: RawPayloadRecord): Candidate[] {
  const pages = decodePublisherPayload(PROVIDER_KEY, payload);
  const candidates: Candidate[] = [];
  const totals: PageYield = { rows: 0, dated: 0 };

  for (const spec of KONAMI_PAGES) {
    const html = pages[spec.key];
    if (html === undefined) continue;

    const $ = cheerio.load(html);
    $("br").replaceWith(" ");

    $("ul.collection section.detail").each((_, element) => {
      const $item = $(element);
      const name = $item.find("h3").first().text().replace(/\s+/g, " ").trim().replace(GAME_PREFIX, "");
      if (!name) return;
      totals.rows += 1;

      const dateText = $item.find("p.date").first().text().replace(/\s+/g, " ").trim();
      if (!US_DATE.test(dateText)) return;
      const released = parseUsDate(dateText);
      if (!released) throw parseErrorFor(PROVIDER_KEY, `${spec.key}.date`, `unparseable date "${dateText}"`);
      totals.dated += 1;

      if (NOT_A_RELEASE.test(name)) return;
      const date = { kind: "EXACT" as const, date: released };
      if (!isRecentEnough(date, payload.fetchedAt)) return;

      const href = $item.find("a.btn").first().attr("href");
      const slug = productSlug(href, spec.url);
      candidates.push({
        origin: ORIGIN,
        game: GAME,
        externalIds: slug ? { [ORIGIN]: slug } : {},
        name,
        code: slug && CODE_SLUG.test(slug) ? slug.toUpperCase() : null,
        date,
        region: "GLOBAL",
        type: "SHELF",
        url: href ? new URL(href, spec.url).toString() : spec.url,
      });
    });
  }

  assertPageYield(PROVIDER_KEY, totals);
  return candidates;
}

export const konamiProvider: Provider = {
  key: PROVIDER_KEY,
  origin: ORIGIN,
  tier: "OFFICIAL",
  games: [GAME],
  parserVersion: 1,
  listsFullRange: true,
  fetch: (ctx: FetchContext) => fetchPublisherPages(PROVIDER_KEY, KONAMI_PAGES, ctx),
  parse: parseKonami,
};
