-- AlterTable
ALTER TABLE "NewsFeedSource" ADD COLUMN "includeCategories" JSONB;

-- Production doesn't run prisma/seed.ts on boot, so the feed changes made there
-- are repeated here. On a new database both statements match nothing and the
-- seed does the work.

-- Feeds that refuse the production server.
UPDATE "NewsFeedSource" SET "enabled" = false WHERE "feedUrl" IN (
    'https://www.pokebeach.com/forums/forum/front-page-news.18/index.rss',
    'https://lorcanaplayer.com/feed/',
    'https://withthewill.net/forums/announcements-and-news.10/index.rss'
);

INSERT INTO "NewsFeedSource" ("id", "label", "feedUrl", "tier", "tcgProfileInstallId", "enabled", "includeCategories", "createdAt")
SELECT lower(hex(randomblob(12))), feed."label", feed."feedUrl", 'COMMUNITY', install."id", true, feed."includeCategories",
       strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now')
FROM (
    SELECT 'gundam-card-game' AS "slug", 'GundamCard.gg' AS "label", 'https://gundamcard.gg/feed/' AS "feedUrl", NULL AS "includeCategories"
    UNION ALL SELECT 'union-arena-tcg', 'UnionArena.gg', 'https://unionarena.gg/feed/', NULL
    UNION ALL SELECT 'flesh-and-blood', 'FaBTCG.gg', 'https://fabtcg.gg/feed/', NULL
    UNION ALL SELECT 'flesh-and-blood', 'Star City Games — Flesh and Blood', 'https://articles.starcitygames.com/flesh-and-blood/feed/', NULL
    UNION ALL SELECT 'riftbound', 'Star City Games — Riftbound', 'https://articles.starcitygames.com/riftbound/feed/', NULL
    UNION ALL SELECT 'one-piece-tcg', 'OnePiece.gg', 'https://onepiece.gg/feed/', '["News","Products"]'
) AS feed
JOIN "TcgProfilePackage" AS package ON package."slug" = feed."slug"
JOIN "TcgProfileInstall" AS install ON install."packageId" = package."id"
WHERE install."id" = (SELECT MIN("id") FROM "TcgProfileInstall" WHERE "packageId" = package."id")
ON CONFLICT ("feedUrl") DO NOTHING;
