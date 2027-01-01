import { prisma } from "../lib/prisma";

// sourceConfigs is empty on every package below: it was v1 crawler config
// (lib/crawler/adapters/*, retired at the v1 cutover), and the v2 ingest
// pipeline's providers (lib/ingest/providers/*) are registered in code, not
// read from this column -- see ingest-v2-plan.md.
//
// This seed creates games and news sources only, never product sets or release
// events: it can run on every boot (SEED_ON_BOOT), and placeholder
// releases seeded there ended up as fake rows in front of real users. Sets and
// events come from the ingest pipeline alone. The sample rows the Playwright
// suite needs live in prisma/seed-e2e.ts, which only playwright.config.ts runs.
const LAUNCH_PACKAGES = [
  {
    slug: "pokemon-tcg",
    name: "Pokémon Trading Card Game",
    version: "1.0.0",
    description: "Booster sets, prereleases, and promos for the Pokémon TCG.",
    discoveryConfig: { defaultStrategy: "html-table" },
    sourceConfigs: [],
    installedVersion: "1.0.0",
  },
  {
    slug: "magic-the-gathering",
    name: "Magic: The Gathering",
    version: "1.0.0",
    description: "Set releases and prereleases for Magic: The Gathering.",
    discoveryConfig: { defaultStrategy: "html-table" },
    sourceConfigs: [],
    installedVersion: "1.0.0",
  },
  {
    slug: "one-piece-tcg",
    name: "One Piece Card Game",
    version: "1.0.0",
    description: "Booster and starter deck releases for the One Piece Card Game.",
    discoveryConfig: { defaultStrategy: "html-table" },
    sourceConfigs: [],
    installedVersion: "1.0.0",
  },
  {
    slug: "disney-lorcana",
    name: "Disney Lorcana",
    version: "1.0.0",
    description: "Set releases for Disney Lorcana.",
    discoveryConfig: { defaultStrategy: "html-table" },
    sourceConfigs: [],
    installedVersion: "1.0.0",
  },
  {
    slug: "gundam-card-game",
    name: "Gundam Card Game",
    version: "1.0.0",
    description: "Booster and starter deck releases for the Gundam Card Game.",
    discoveryConfig: { defaultStrategy: "html-table" },
    sourceConfigs: [],
    installedVersion: "1.0.0",
  },
  {
    slug: "riftbound",
    name: "Riftbound",
    version: "1.0.0",
    description: "Set releases for Riftbound: League of Legends Trading Card Game.",
    discoveryConfig: { defaultStrategy: "html-table" },
    sourceConfigs: [],
    installedVersion: "1.0.0",
  },
  {
    slug: "yugioh-tcg",
    name: "Yu-Gi-Oh! Trading Card Game",
    version: "1.0.0",
    description: "Core booster sets, structure decks, and special releases for the Yu-Gi-Oh! Trading Card Game.",
    discoveryConfig: { defaultStrategy: "html-table" },
    sourceConfigs: [],
    installedVersion: "1.0.0",
  },
  {
    slug: "union-arena-tcg",
    name: "Union Arena",
    version: "1.0.0",
    description: "Booster and starter deck releases for the Union Arena Trading Card Game.",
    discoveryConfig: { defaultStrategy: "html-table" },
    sourceConfigs: [],
    installedVersion: "1.0.0",
  },
  {
    slug: "flesh-and-blood",
    name: "Flesh and Blood",
    version: "1.0.0",
    description: "Booster sets, Armory Decks, and Mastery Packs for the Flesh and Blood TCG.",
    discoveryConfig: { defaultStrategy: "html-table" },
    sourceConfigs: [],
    installedVersion: "1.0.0",
  },
  {
    slug: "digimon-card-game",
    name: "Digimon Card Game",
    version: "1.0.0",
    description: "Booster and starter deck releases for the Digimon Card Game.",
    discoveryConfig: { defaultStrategy: "html-table" },
    sourceConfigs: [],
    installedVersion: "1.0.0",
  },
] as const;

// Confirmed working, fetched and parsed by hand during the news-feed feature
// scoping pass (2026-09-17) -- see the published scoping doc for the full
// verification notes. Deliberately excludes gundam-card-game (no candidate
// found). Riftbound.gg was added in a follow-up pass (2026-09-18) once its
// feed and its relationship to the game's actual publishers were checked --
// its own footer discloses "Riftbound.gg is not affiliated with Riot Games
// and UVS Games", the same kind of unofficial-but-legitimate fan site as
// PokeBeach/YGOrganization/Lorcana Player above, so it's COMMUNITY tier too.
// Still excluded: Serebii (publicly confirmed to run no RSS feed at all --
// its own operator has said as much, to avoid cannibalizing site visits),
// the official en.onepiece-cardgame.com (no feed at any of the usual
// WordPress/Jekyll paths, and no <link rel="alternate"> autodiscovery tag
// on its /news/ page), and ICv2 (its https://icv2.com/rss is a real,
// working RSS 2.0 feed -- but it's whole-industry "geek culture" coverage,
// not per-game, and this repo's per-source model has no keyword-filter step
// to bucket it by game yet -- see the scoping doc's deferred cross-game-press
// decision. Seeding it today would dump comics/board-game/merch noise into
// every game's unfiltered feed; revisit once that filtering step exists).
//
// Second follow-up pass (2026-09-18), prompted by PokeBeach and Lorcana
// Player both 403ing from the production droplet's IP specifically (not a
// code/header issue -- confirmed the same URLs 200 from an unrelated
// machine, and still 403 from the droplet with a normal browser UA; reads
// as datacenter-IP blocking on their end). Added Lorcana.gg and PokeJungle's
// TCG-only category feed as extra per-game coverage, each verified 200 from
// the droplet itself before landing here. Lorcana.gg is a second full
// community-news source for Lorcana Player to lean on. PokeJungle's feed is
// scoped to its "tcg" category specifically (its site-wide feed is broader
// Pokemon-franchise coverage -- games, GO, anime -- with TCG as one category
// among many, same cross-game-noise shape as ICv2 above); it posts far less
// often than PokeBeach did (tied to official announcements, not daily
// community chatter), so treat it as a supplement, not PokeBeach's
// replacement. Gundam and Union Arena were re-checked and still have no
// working dedicated feed -- Union Arena's English release is barely a year
// old and hasn't grown dedicated fan press yet; Gundam's one candidate with
// a real feed (TCG Top Decks HQ) mixes in Naruto TCG and others sitewide
// with no per-category feed that actually filters (category feed URLs all
// redirect to its homepage), so it has the same cross-game problem as ICv2
// on top of being low-volume (last post over a month old at check time).
//
// Third pass (2026-09-19), adding flesh-and-blood and digimon-card-game.
// Digimon: With the Will's "Announcements and News" forum feed -- a
// dedicated Digimon fan site (200 from the droplet), but franchise-wide, so
// roughly a third of it is card game news (sets, box toppers, previews) and
// the rest anime/merch; it is the only live Digimon source reachable, and is
// worth dropping if the noise proves too much. Flesh and Blood has NONE, and
// the reasons are worth keeping: the official https://fabtcg.com/feed/ is the
// obvious source (live, per-game) but answers 403 from the droplet with any
// User-Agent -- the same datacenter-IP blocking as PokeBeach -- so it would
// only ever show as a failing source. The other candidates are dead
// (Total Cards' FAB and Digimon atoms stopped in 2024-25; Bleeding Cool's FAB
// tag stopped in 2024) or the wrong content (Bleeding Cool's Digimon tag is
// video game/anime news, not the card game).
//
// Fourth pass (2026-12-31). With the Will began answering 403 in November, so
// the three blocked feeds moved to RETIRED_FEED_URLS; Digimon
// has no feed, so its official home page is read instead, once a day
// (lib/news/digimonTopics.ts). Gundam, Union Arena and Flesh and Blood got their first feeds:
// the .gg ones are fan sites (same network as Riftbound.gg) that mostly repost
// the publisher's own news. OnePiece.gg files gambling advertorials under
// "Overview", so only its News and Products categories are taken. Lorcana's feed
// and Flesh and Blood's Bluesky account (Bluesky serves RSS for every profile,
// and its robots.txt allows it) are the publishers' own.
//
// Production doesn't run this seed on boot: a change here also needs a migration
// (see 20261231040000_add_official_news_sources).
const NEWS_FEED_SOURCES: Array<{
  packageSlug: string;
  label: string;
  feedUrl: string;
  tier: "OFFICIAL" | "COMMUNITY" | "RETAILER";
  includeCategories?: string[];
}> = [
  {
    packageSlug: "magic-the-gathering",
    label: "MTGGoldfish",
    feedUrl: "https://www.mtggoldfish.com/feed",
    tier: "COMMUNITY",
  },
  {
    packageSlug: "yugioh-tcg",
    label: "YGOrganization",
    feedUrl: "https://ygorganization.com/feed/",
    tier: "COMMUNITY",
  },
  {
    packageSlug: "yugioh-tcg",
    label: "Bleeding Cool — Yu-Gi-Oh!",
    feedUrl: "https://bleedingcool.com/games/tabletop/card-games/yu-gi-oh/feed/",
    tier: "COMMUNITY",
  },
  {
    packageSlug: "one-piece-tcg",
    label: "Total Cards — One Piece",
    feedUrl: "https://totalcards.net/blogs/one-piece.atom",
    tier: "RETAILER",
  },
  {
    packageSlug: "riftbound",
    label: "Riftbound.gg",
    feedUrl: "https://riftbound.gg/feed/",
    tier: "COMMUNITY",
  },
  {
    packageSlug: "disney-lorcana",
    label: "Lorcana.gg",
    feedUrl: "https://lorcana.gg/feed/",
    tier: "COMMUNITY",
  },
  {
    packageSlug: "pokemon-tcg",
    label: "PokeJungle — Pokemon TCG",
    feedUrl: "https://pokejungle.net/category/tcg/feed/",
    tier: "COMMUNITY",
  },
  {
    packageSlug: "gundam-card-game",
    label: "GundamCard.gg",
    feedUrl: "https://gundamcard.gg/feed/",
    tier: "COMMUNITY",
  },
  {
    packageSlug: "union-arena-tcg",
    label: "UnionArena.gg",
    feedUrl: "https://unionarena.gg/feed/",
    tier: "COMMUNITY",
  },
  {
    packageSlug: "flesh-and-blood",
    label: "FaBTCG.gg",
    feedUrl: "https://fabtcg.gg/feed/",
    tier: "COMMUNITY",
  },
  {
    packageSlug: "flesh-and-blood",
    label: "Star City Games — Flesh and Blood",
    feedUrl: "https://articles.starcitygames.com/flesh-and-blood/feed/",
    tier: "COMMUNITY",
  },
  {
    packageSlug: "riftbound",
    label: "Star City Games — Riftbound",
    feedUrl: "https://articles.starcitygames.com/riftbound/feed/",
    tier: "COMMUNITY",
  },
  {
    packageSlug: "one-piece-tcg",
    label: "OnePiece.gg",
    feedUrl: "https://onepiece.gg/feed/",
    tier: "COMMUNITY",
    includeCategories: ["News", "Products"],
  },
  {
    packageSlug: "disney-lorcana",
    label: "Disney Lorcana",
    feedUrl: "https://disneylorcana.com/en/feed/",
    tier: "OFFICIAL",
  },
  {
    packageSlug: "flesh-and-blood",
    label: "Flesh and Blood on Bluesky",
    feedUrl: "https://bsky.app/profile/fabtcg.com/rss",
    tier: "OFFICIAL",
  },
  {
    packageSlug: "digimon-card-game",
    label: "Digimon Card Game",
    feedUrl: "https://world.digimoncard.com/",
    tier: "OFFICIAL",
  },
];

/**
 * Feeds that answer 403 from the production server. Listed so that a database
 * seeded before they were dropped stops fetching them.
 */
const RETIRED_FEED_URLS = [
  "https://www.pokebeach.com/forums/forum/front-page-news.18/index.rss",
  "https://lorcanaplayer.com/feed/",
  "https://withthewill.net/forums/announcements-and-news.10/index.rss",
];

async function main() {
  for (const pkg of LAUNCH_PACKAGES) {
    const profilePackage = await prisma.tcgProfilePackage.upsert({
      where: { slug: pkg.slug },
      update: {
        name: pkg.name,
        version: pkg.version,
        description: pkg.description,
        discoveryConfig: pkg.discoveryConfig,
        sourceConfigs: pkg.sourceConfigs,
      },
      create: {
        slug: pkg.slug,
        name: pkg.name,
        version: pkg.version,
        description: pkg.description,
        discoveryConfig: pkg.discoveryConfig,
        sourceConfigs: pkg.sourceConfigs,
      },
    });

    const existingInstall = await prisma.tcgProfileInstall.findFirst({
      where: { packageId: profilePackage.id },
    });

    if (!existingInstall) {
      await prisma.tcgProfileInstall.create({
        data: {
          packageId: profilePackage.id,
          installedVersion: pkg.installedVersion,
          enabled: true,
        },
      });
    }
  }

  for (const source of NEWS_FEED_SOURCES) {
    const profilePackage = await prisma.tcgProfilePackage.findUnique({
      where: { slug: source.packageSlug },
    });
    if (!profilePackage) continue;

    const install = await prisma.tcgProfileInstall.findFirst({
      where: { packageId: profilePackage.id },
    });
    if (!install) continue;

    await prisma.newsFeedSource.upsert({
      where: { feedUrl: source.feedUrl },
      update: {
        label: source.label,
        tier: source.tier,
        tcgProfileInstallId: install.id,
        includeCategories: source.includeCategories,
      },
      create: {
        label: source.label,
        feedUrl: source.feedUrl,
        tier: source.tier,
        tcgProfileInstallId: install.id,
        includeCategories: source.includeCategories,
      },
    });
  }

  await prisma.newsFeedSource.updateMany({
    where: { feedUrl: { in: RETIRED_FEED_URLS } },
    data: { enabled: false },
  });

  console.log("Seed complete.");
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
