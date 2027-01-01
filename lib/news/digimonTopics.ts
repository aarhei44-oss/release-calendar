import * as cheerio from "cheerio";
import type { NewsItemInput } from "@/data/news/newsRepo";

/** The Digimon card game's official English home page. It publishes no feed, so its Topics list is read instead. */
export const DIGIMON_TOPICS_URL = "https://world.digimoncard.com/";

// The site's own topic types. "cardlist" is left out: each new product also
// gets a card-search link, which repeats the product's own entry.
const TOPIC_TYPES = ["news", "products", "event", "rule"];

/** "Dec. 18, 2026" as midnight UTC, or null. */
function parseTopicDate(text: string): Date | null {
  const parsed = new Date(`${text.replace(".", "").trim()} UTC`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * The Topics list as news items, newest first as the page has them.
 *
 * The page lists a topic again each time it changes, at the same address. Only
 * the newest entry is kept: items are stored by address, so an older one
 * written later would put the old date back.
 */
export function parseDigimonTopics(html: string): NewsItemInput[] {
  const $ = cheerio.load(html);
  const entries = $(".topicsCol_box li > a");
  // An empty page means the layout changed, which should show as an error.
  if (entries.length === 0) throw new Error("No topics found on the Digimon home page");

  const site = new URL(DIGIMON_TOPICS_URL);
  const byUrl = new Map<string, NewsItemInput>();
  entries.each((_, element) => {
    const link = $(element);
    if (!TOPIC_TYPES.some((type) => link.parent().hasClass(type))) return;

    const title = link.find("dd p").text().replace(/\s+/g, " ").trim();
    const publishedAt = parseTopicDate(link.find("dd span").text());
    const href = link.attr("href");
    if (!title || !publishedAt || !href || !URL.canParse(href, site)) return;

    const url = new URL(href, site);
    // Links off the site are customer surveys.
    if (url.host !== site.host) return;

    const known = byUrl.get(url.href);
    if (known && known.publishedAt >= publishedAt) return;
    byUrl.set(url.href, { title, url: url.href, summary: null, publishedAt });
  });
  return [...byUrl.values()];
}
