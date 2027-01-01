-- Production doesn't run prisma/seed.ts on boot, so the sources added there are
-- repeated here. On a new database this matches nothing and the seed does the work.
INSERT INTO "NewsFeedSource" ("id", "label", "feedUrl", "tier", "tcgProfileInstallId", "enabled", "createdAt")
SELECT lower(hex(randomblob(12))), feed."label", feed."feedUrl", 'OFFICIAL', install."id", true,
       strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now')
FROM (
    SELECT 'disney-lorcana' AS "slug", 'Disney Lorcana' AS "label", 'https://disneylorcana.com/en/feed/' AS "feedUrl"
    UNION ALL SELECT 'flesh-and-blood', 'Flesh and Blood on Bluesky', 'https://bsky.app/profile/fabtcg.com/rss'
    UNION ALL SELECT 'digimon-card-game', 'Digimon Card Game', 'https://world.digimoncard.com/'
) AS feed
JOIN "TcgProfilePackage" AS package ON package."slug" = feed."slug"
JOIN "TcgProfileInstall" AS install ON install."packageId" = package."id"
WHERE install."id" = (SELECT MIN("id") FROM "TcgProfileInstall" WHERE "packageId" = package."id")
ON CONFLICT ("feedUrl") DO NOTHING;
