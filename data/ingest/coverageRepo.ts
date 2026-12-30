import { Prisma } from "@/app/generated/prisma/client";
import type { CoverageCheck } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import type { ProductCounts } from "@/lib/ingest/coverage";
import type { Origin } from "@/lib/ingest/types";

/** Database access for the checks that look for gaps. What counts as one is decided in lib/ingest/coverage.ts. */

/** Products per game in each of a provider's latest readings before this run, newest first. */
export async function getEarlierProductCounts(params: {
  providerKey: string;
  scanRunId: string;
  limit: number;
}): Promise<ProductCounts[]> {
  const rows = await prisma.providerRun.findMany({
    where: {
      providerKey: params.providerKey,
      scanRunId: { not: params.scanRunId },
      productCounts: { not: Prisma.DbNull },
    },
    orderBy: { startedAt: "desc" },
    take: params.limit,
    select: { productCounts: true },
  });
  return rows.map((row) => row.productCounts as ProductCounts);
}

const EVENT_DATE_COLUMNS = {
  dateType: true,
  dateExact: true,
  dateStart: true,
  dateEnd: true,
  windowGranularity: true,
  windowStart: true,
  windowEnd: true,
} as const;

/** Game slug to the name people know it by. */
export async function getGameNames(): Promise<Map<string, string>> {
  const packages = await prisma.tcgProfilePackage.findMany({ select: { slug: true, name: true } });
  return new Map(packages.map(({ slug, name }) => [slug, name]));
}

/** The dates of every event a visitor can see for one game, cancelled ones aside. */
export async function listShownDates(tcgProfileInstallId: string) {
  return prisma.releaseEvent.findMany({
    where: { archivedAt: null, status: { not: "CANCELLED" }, productSet: { tcgProfileInstallId } },
    select: EVENT_DATE_COLUMNS,
  });
}

/**
 * Every product of one game that `origin` listed on shelves when it was last
 * read, with the dates it gave then, when it first listed the product, and
 * whether an official source ever did.
 */
export async function listProductsFrom(params: { tcgProfileInstallId: string; origin: Origin; providerKey: string }) {
  const { tcgProfileInstallId, origin, providerKey } = params;
  const read = await prisma.providerRead.findUnique({
    where: { providerKey_tcgProfileInstallId: { providerKey, tcgProfileInstallId } },
    select: { scanRunId: true },
  });
  if (!read) return [];

  const sets = await prisma.productSet.findMany({
    where: {
      tcgProfileInstallId,
      releaseEvents: {
        some: { archivedAt: null, type: "SHELF", sourceClaims: { some: { origin, scanRunId: read.scanRunId } } },
      },
    },
    select: {
      id: true,
      name: true,
      code: true,
      releaseEvents: {
        select: {
          type: true,
          sourceClaims: {
            where: { OR: [{ origin }, { tier: "OFFICIAL" }] },
            select: {
              origin: true,
              tier: true,
              scanRunId: true,
              dateExact: true,
              dateEnd: true,
              heldSince: true,
              lastVerifiedAt: true,
              createdAt: true,
            },
          },
        },
      },
    },
  });

  return sets.map((set) => {
    const claims = set.releaseEvents.flatMap((event) => event.sourceClaims.map((claim) => ({ ...claim, type: event.type })));
    const listings = claims.filter((claim) => claim.origin === origin);
    const seen = listings.map((claim) => (claim.heldSince ?? claim.lastVerifiedAt ?? claim.createdAt).getTime());
    return {
      productSetId: set.id,
      name: set.name ?? set.code,
      code: set.code,
      /** The last day of each shelf date in its latest listing. */
      lastDays: listings
        .filter((claim) => claim.type === "SHELF" && claim.scanRunId === read.scanRunId)
        .flatMap((claim) => claim.dateExact ?? claim.dateEnd ?? []),
      firstListedAt: new Date(Math.min(...seen)),
      everOfficial: claims.some((claim) => claim.tier === "OFFICIAL"),
    };
  });
}

// ---------------------------------------------------------------------------
// The record of each gap
// ---------------------------------------------------------------------------

export async function listOpenGaps() {
  return prisma.coverageGap.findMany({ where: { closedAt: null }, orderBy: { openedAt: "asc" } });
}

export async function openGap(params: {
  check: CoverageCheck;
  subject: string;
  tcgProfileInstallId: string | null;
  summary: string;
  openedAt: Date;
}) {
  return prisma.coverageGap.create({ data: params });
}

export async function updateGapSummary(id: string, summary: string) {
  return prisma.coverageGap.update({ where: { id }, data: { summary } });
}

export async function closeGap(id: string, closedNote: string, closedAt: Date) {
  return prisma.coverageGap.update({ where: { id }, data: { closedNote, closedAt } });
}

/** Gaps whose start or end admins have not been told about yet, oldest first. */
export async function getUnannouncedGaps() {
  return prisma.coverageGap.findMany({
    where: { OR: [{ startNotifiedAt: null }, { closedAt: { not: null }, endNotifiedAt: null }] },
    orderBy: { openedAt: "asc" },
    select: { id: true, check: true, summary: true, closedAt: true, closedNote: true },
  });
}

export async function markGapsAnnounced(gaps: { id: string; closedAt: Date | null }[], now: Date) {
  const closed = gaps.filter((gap) => gap.closedAt !== null).map((gap) => gap.id);
  const open = gaps.filter((gap) => gap.closedAt === null).map((gap) => gap.id);
  // A gap that closed is fully announced by its ending, even if its start never was.
  await prisma.coverageGap.updateMany({ where: { id: { in: closed }, startNotifiedAt: null }, data: { startNotifiedAt: now } });
  await prisma.coverageGap.updateMany({ where: { id: { in: closed } }, data: { endNotifiedAt: now } });
  await prisma.coverageGap.updateMany({ where: { id: { in: open } }, data: { startNotifiedAt: now } });
}
