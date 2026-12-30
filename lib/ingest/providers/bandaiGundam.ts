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
import { isRecentEnough, parseCandidateDateText } from "./shared";
import type { FetchContext, Provider } from "./types";

/**
 * Bandai's English GUNDAM CARD GAME product index.
 *
 * Gundam's second origin and its first OFFICIAL one, for exactly the reasons
 * set out at the top of bandaiOnePiece.ts: without it the game has tcgcsv alone
 * and every date has to wait out gate rule G3's seven-day hold, where
 * an OFFICIAL claim publishes under G1 on first sight.
 *
 * English site only. That was a modelling limit through phases 2 and 3 -- a
 * Japanese street date beside a global one was a permanent G5 conflict rather
 * than two events -- and since phase 4 made region part of the event key it is
 * a parsing limit instead: the Japanese site states its dates and set codes in
 * formats this parser does not read. bandaiOnePiece.ts sets out exactly what
 * that would take; the two sites are built from the same template and the same
 * list applies here.
 *
 * Reads the full product list, every page of it. Until 2026-12-30 it read the
 * landing page, which shows only what Bandai is promoting: that month it had one
 * upcoming product where the list had six.
 */

const PROVIDER_KEY = "bandai-gundam";
const GAME = "gundam-card-game";
const LIST_URL = "https://www.gundam-gcg.com/en/products/list.php";

/** More pages than the list has (5 in December 2026, 12 products each), so a broken pager can't turn a run into a crawl. */
const MAX_LIST_PAGES = 15;

function listPage(page: number): PublisherPageSpec {
  return { key: `gundam-list-${page}`, url: `${LIST_URL}?page=${page}` };
}

export const GUNDAM_PAGES: readonly PublisherPageSpec[] = [listPage(1)];

/** Every page of the list, from the highest page number its pager links. */
function discoverListPages(html: string): PublisherPageSpec[] {
  const $ = cheerio.load(html);
  let last = 1;
  $('a[href*="page="]').each((_, element) => {
    const page = Number(/[?&]page=(\d+)/.exec($(element).attr("href") ?? "")?.[1]);
    if (page > last) last = page;
  });
  return Array.from({ length: Math.min(last, MAX_LIST_PAGES) }, (_, index) => listPage(index + 1));
}

/** One product on the list. */
const LIST_ROW = ".productsDetail";

/** The key of the assembled list in a stored payload. */
const LIST_KEY = "gundam-list";

/**
 * The rows of every page as one list, in an order of its own.
 *
 * Bandai shuffles products that share a release date on every request. Stored as
 * sent, the list would look changed every night. And across a page boundary the
 * shuffle can show one product on two pages and another on none, which would
 * then look withdrawn: a row found on two pages gives that away, so the list is
 * null and gets fetched again.
 *
 * A page with no rows has changed shape. The pages are then stored as they came,
 * for the parser to fail on.
 */
function assembleList(pages: Record<string, string>): Record<string, string> | null {
  const rowsByPage = Object.values(pages).map((html) => {
    const $ = cheerio.load(html);
    return new Set($(LIST_ROW).get().map((row) => $.html(row)));
  });
  if (rowsByPage.some((rows) => rows.size === 0)) return pages;
  const rows = rowsByPage.flatMap((page) => [...page]);
  if (new Set(rows).size < rows.length) return null;
  return { [LIST_KEY]: rows.sort().join("\n") };
}

/**
 * The list's categories that are not card products a shop sells. The code alone
 * can't tell them apart: Bandai now prints one on sleeves and storage boxes too
 * ("[EVX14]"). Anything else is read, so a new kind of product isn't missed.
 */
const SKIPPED_CATEGORIES = new Set(["ACCESSORIES", "PREMIUMBANDAI"]);

/** The key of the landing page, in payloads stored before 2026-12-30. */
const LANDING_PAGE_KEY = "gundam-products";

/** The landing page's product blocks: the starter-deck carousel, the booster carousel and both product grids. */
const LANDING_BLOCKS = ".mvBox, .boosterMvCol, .detailBox";

/** "Blazing Fist [GD07]" -> "GD07". */
const TRAILING_BRACKETED_CODE = /\[([^\]]{1,16})\]\s*$/;

type ProductRow = { title: string; dateText: string; href: string | undefined; pageUrl: string };

function text(node: { text(): string }): string {
  return node.text().replace(/[\s\u200b]+/g, " ").trim();
}

function readListPage($: cheerio.CheerioAPI, pageUrl: string): (ProductRow & { category: string })[] {
  return $(LIST_ROW)
    .get()
    .map((element) => {
      const $row = $(element);
      const dateLabel = $row.find(".cardInfoTit").filter((_, label) => /^release date$/i.test(text($(label))));
      return {
        category: ($row.attr("data-tags") ?? "").trim().toUpperCase(),
        // A product can be listed before it is named: " [ST16]". Its category and
        // code stand in ("Starter Deck ST16") until the page has a name.
        title: text($row.find(".cardTit").first()).replace(/^\[([^\]]+)\]$/, `${categoryName($row)} $1 [$1]`),
        dateText: text(dateLabel.first().next(".cardInfoTxt")),
        href: $row.find("a").first().attr("href"),
        pageUrl,
      };
    });
}

/** "STARTER DECK" -> "Starter Deck" */
function categoryName($row: ReturnType<cheerio.CheerioAPI>): string {
  return text($row.find(".cardCategory").first())
    .toLowerCase()
    .replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
}

function readLandingPage($: cheerio.CheerioAPI, pageUrl: string): ProductRow[] {
  return $(LANDING_BLOCKS)
    .get()
    .map((element) => {
      const $block = $(element);
      // The carousels keep the code, "[ST14]", in an element of its own.
      const title = text($block.find(".title").first());
      return {
        title: title && `${title} ${text($block.find(".number").first())}`.trim(),
        dateText: text($block.find(".date").first()),
        href: $block.is("a") ? $block.attr("href") : $block.find("a").first().attr("href"),
        pageUrl,
      };
    });
}

function parseGundam(payload: RawPayloadRecord): Candidate[] {
  const pages = decodePublisherPayload(PROVIDER_KEY, payload);
  const candidates: Candidate[] = [];
  const seen = new Set<string>();

  for (const [key, html] of Object.entries(pages)) {
    const $ = cheerio.load(html);
    // Line breaks inside a title ("Premium Card Collection <br>GUNDAM ASSEMBLE
    // Set <br><span>-…-</span>") would otherwise glue two words together.
    $("br").replaceWith(" ");

    const isLanding = key === LANDING_PAGE_KEY;
    const rows: (ProductRow & { category?: string })[] = isLanding
      ? readLandingPage($, new URL("./", LIST_URL).toString())
      : readListPage($, LIST_URL);

    const totals: PageYield = { rows: 0, dated: 0 };
    for (const { title, dateText, href, pageUrl, category } of rows) {
      if (!title) continue;
      totals.rows += 1;
      if (!dateText) continue;
      totals.dated += 1;
      if (category && SKIPPED_CATEGORIES.has(category)) continue;

      // "January 29,2027" appears alongside "January 29, 2027"; normalising the
      // missing space is cheaper than teaching the shared date parser a
      // Bandai-specific quirk. A product with no date yet says "-".
      const date = parseCandidateDateText(dateText.replace(/,(\S)/g, ", $1"));
      if (date.kind === "TBD") continue;
      if (!isRecentEnough(date, payload.fetchedAt)) continue;

      // No code means an accessory. Ingesting those would put merchandise on the
      // calendar immediately, since at OFFICIAL tier rule G1 publishes a lone
      // claim unopposed. It also means every candidate carries the key that
      // pairs it with the retailer's row for the same product.
      const codeMatch = TRAILING_BRACKETED_CODE.exec(title);
      if (!codeMatch) continue;
      const code = codeMatch[1].trim();
      const name = title.slice(0, codeMatch.index).trim() || title;
      const slug = productSlug(href, pageUrl);

      // The landing page repeats a product in its carousels.
      const fingerprint = `${slug ?? ""}|${code}|${name}`;
      if (seen.has(fingerprint)) continue;
      seen.add(fingerprint);

      candidates.push({
        origin: "bandai-official",
        game: GAME,
        externalIds: slug ? { "bandai-official": `gundam:${slug}` } : {},
        name,
        code,
        date,
        region: "GLOBAL",
        type: "SHELF",
        url: href ? new URL(href, pageUrl).toString() : pageUrl,
      });
    }
    assertPageYield(PROVIDER_KEY, totals);
  }

  return candidates;
}

export const bandaiGundamProvider: Provider = {
  key: PROVIDER_KEY,
  origin: "bandai-official",
  tier: "OFFICIAL",
  games: [GAME],
  parserVersion: 2,
  listsFullRange: true,
  fetch: (ctx: FetchContext) => fetchPublisherPages(PROVIDER_KEY, GUNDAM_PAGES, ctx, { discover: discoverListPages, assemble: assembleList }),
  parse: parseGundam,
};
