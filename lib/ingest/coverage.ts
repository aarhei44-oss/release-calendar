import type { CoverageCheck } from "@/app/generated/prisma/client";
import * as coverageRepo from "@/data/ingest/coverageRepo";
import * as ingestRepo from "@/data/ingest/ingestRepo";
import { logEvent } from "@/lib/logger";
import { cleanupCutoff } from "./cutoff";
import { evaluateFreshness } from "./freshness";
import type { NormalizeResult } from "./normalize";
import { getProvider, providersForGames } from "./providers/registry";
import type { Provider } from "./providers/types";
import { calendarDaysBetween, fromEventDateColumns, lastDayOf, type Candidate } from "./types";

/**
 * Looks for what the calendar may be missing.
 *
 * A source that fails outright is easy to notice (lib/ingest/freshness.ts). One
 * that answers normally and leaves products out is not: every run succeeds and
 * the calendar just has less on it. Four checks look for that:
 *
 *  - a provider yields under half its usual number of products for a game;
 *  - TCGplayer has listed an upcoming product for a week that the official page lacks;
 *  - a game has nothing upcoming;
 *  - part of a provider can't be read while the rest can.
 *
 * They only record what they find. Admins hear of each gap once when it opens
 * and once when it closes (lib/ingest/alerts.ts), and nothing waits on them. A
 * gap is reconsidered only on a run that learned something about it: a page that
 * didn't change, or couldn't be read, neither opens one nor closes one.
 */

export const COVERAGE_THRESHOLDS = {
  /** A drop is a count under this share of the usual one. */
  dropShare: 0.5,
  /** "Usual" is the median of this many earlier readings, so a lasting change becomes the new usual by itself. */
  usualReadings: 10,
  /** With fewer readings than this there is no usual yet. */
  minReadings: 3,
  /** Days TCGplayer must have listed a product before the official page is expected to. */
  retailerOnlyDays: 7,
} as const;

/**
 * Per game, how many products by the month of their last day ("2026-11", or
 * "undated"). By month because every page is read from a cutoff that moves on
 * the 1st (cutoff.ts): last month's products leave a total overnight, which is
 * no drop. A total therefore only takes the months still read today.
 */
export type ProductCounts = Record<string, Record<string, number>>;

const UNDATED = "undated";

/** Pure: how many of the counted products would still be read today. */
export function totalSince(byMonth: Record<string, number>, now: Date): number {
  const firstMonth = cleanupCutoff(now).toISOString().slice(0, 7);
  return Object.entries(byMonth).reduce((sum, [month, count]) => (month === UNDATED || month >= firstMonth ? sum + count : sum), 0);
}

type Problem = NormalizeResult["problems"][number];

/**
 * Pure: how many distinct products each provider gave for each of its games.
 *
 * A game is left out when it got nothing and part of that provider couldn't be
 * read: that is a failure with its own report, not a count of zero.
 */
export function countProducts(params: {
  providerKeys: Iterable<string>;
  candidates: Candidate[];
  problems: Problem[];
}): Map<string, ProductCounts> {
  const counts = new Map<string, ProductCounts>();
  for (const key of params.providerKeys) {
    const provider = getProvider(key);
    if (!provider) continue;
    const partlyLost = params.problems.some((problem) => problem.providerKey === key && !problem.externalIds);
    const ofGame: ProductCounts = {};
    for (const game of provider.games) {
      const months = new Map<string, string>();
      for (const candidate of params.candidates) {
        if (candidate.origin !== provider.origin || candidate.game !== game) continue;
        const product = candidate.externalIds[provider.origin] ?? candidate.name;
        const month = lastDayOf(candidate.date)?.toISOString().slice(0, 7) ?? UNDATED;
        const known = months.get(product);
        // A product with a prerelease too counts once, by the later of the two.
        if (!known || known === UNDATED || (month !== UNDATED && month > known)) months.set(product, month);
      }
      if (months.size === 0 && partlyLost) continue;
      const byMonth: Record<string, number> = {};
      for (const month of months.values()) byMonth[month] = (byMonth[month] ?? 0) + 1;
      ofGame[game] = byMonth;
    }
    counts.set(key, ofGame);
  }
  return counts;
}

/** Pure: the median of the earlier readings (the lower of two), or null with too few to say. */
export function usualCount(earlier: number[]): number | null {
  if (earlier.length < COVERAGE_THRESHOLDS.minReadings) return null;
  return [...earlier].sort((a, b) => a - b)[Math.floor((earlier.length - 1) / 2)];
}

export function isSuddenDrop(count: number, usual: number | null): boolean {
  return usual !== null && count < usual * COVERAGE_THRESHOLDS.dropShare;
}

type InstallForScan = { id: string; package: { slug: string } };

type FoundGap = { subject: string; installId: string | null; summary: string };

/** One check's answer for this run. */
type CheckResult = {
  check: CoverageCheck;
  found: FoundGap[];
  /** What to say about an open gap that is no longer found, or null when this run can't tell. */
  closingNote: (gap: { subject: string; tcgProfileInstallId: string | null; summary: string }) => string | null;
};

export async function runCoverageChecks(params: {
  now: Date;
  scanRunId: string;
  installs: InstallForScan[];
  /** Providers whose current page was read this run, including one stored earlier and read again. */
  currentlyRead: ReadonlySet<string>;
  /** From countProducts, for the providers that sent something new. */
  productCounts: Map<string, ProductCounts>;
  problems: Problem[];
}): Promise<void> {
  const { now, installs } = params;
  const names = await coverageRepo.getGameNames();
  const nameOf = (game: string) => names.get(game) ?? game;

  const results = [
    await checkForDrops(params, nameOf),
    checkForPartialFailures(params),
    await checkForEmptyGames(installs, now, nameOf),
    await checkAgainstRetailer(installs, now, nameOf),
  ];

  const open = await coverageRepo.listOpenGaps();
  let opened = 0;
  let closed = 0;
  for (const { check, found, closingNote } of results) {
    const standing = open.filter((gap) => gap.check === check);
    for (const { subject, installId, summary } of found) {
      const gap = standing.find((other) => other.subject === subject);
      if (!gap) {
        await coverageRepo.openGap({ check, subject, tcgProfileInstallId: installId, summary, openedAt: now });
        opened += 1;
      } else if (gap.summary !== summary) {
        await coverageRepo.updateGapSummary(gap.id, summary);
      }
    }
    for (const gap of standing) {
      if (found.some((other) => other.subject === gap.subject)) continue;
      const note = closingNote(gap);
      if (note === null) continue;
      await coverageRepo.closeGap(gap.id, note, now);
      closed += 1;
    }
  }
  logEvent({ action: "ingest.coverageChecks", scanRunId: params.scanRunId, outcome: "success", opened, closed });
}

async function checkForDrops(
  params: { now: Date; scanRunId: string; productCounts: Map<string, ProductCounts> },
  nameOf: (game: string) => string,
): Promise<CheckResult> {
  const found: FoundGap[] = [];
  const notes = new Map<string, string>();
  for (const [providerKey, counts] of params.productCounts) {
    const earlier = await coverageRepo.getEarlierProductCounts({
      providerKey,
      scanRunId: params.scanRunId,
      limit: COVERAGE_THRESHOLDS.usualReadings,
    });
    for (const [game, byMonth] of Object.entries(counts)) {
      const count = totalSince(byMonth, params.now);
      const usual = usualCount(earlier.flatMap((reading) => (reading[game] ? totalSince(reading[game], params.now) : [])));
      const subject = `${providerKey}:${game}`;
      const what = `${providerKey}, ${nameOf(game)}: ${count} ${count === 1 ? "product" : "products"}`;
      if (isSuddenDrop(count, usual)) found.push({ subject, installId: null, summary: `${what}, usually ${usual}` });
      else notes.set(subject, `${what}, and its usual number is ${usual ?? "not known yet"}`);
    }
  }
  return { check: "SUDDEN_DROP", found, closingNote: ({ subject }) => notes.get(subject) ?? null };
}

function checkForPartialFailures(params: { currentlyRead: ReadonlySet<string>; problems: Problem[] }): CheckResult {
  const subjectOf = (providerKey: string, part: string) => `${providerKey}:${part}`;
  return {
    check: "PARTIAL_FAILURE",
    found: params.problems.map(({ providerKey, part, message }) => ({
      subject: subjectOf(providerKey, part),
      installId: null,
      summary: `${providerKey}, ${part}: ${message}`,
    })),
    closingNote: ({ subject }) => {
      const provider = [...params.currentlyRead].find((key) => subject.startsWith(subjectOf(key, "")));
      return provider ? `${provider}, ${subject.slice(provider.length + 1)}: no longer a problem` : null;
    },
  };
}

async function checkForEmptyGames(
  installs: InstallForScan[],
  now: Date,
  nameOf: (game: string) => string,
): Promise<CheckResult> {
  const found: FoundGap[] = [];
  for (const install of installs) {
    const dates = await coverageRepo.listShownDates(install.id);
    if (dates.some((event) => isStillAhead(lastDayOf(fromEventDateColumns(event)), now))) continue;
    found.push({ subject: install.id, installId: install.id, summary: `${nameOf(install.package.slug)} has nothing upcoming` });
  }
  return {
    check: "EMPTY_GAME",
    found,
    closingNote: ({ subject }) => {
      const install = installs.find((other) => other.id === subject);
      return install ? `${nameOf(install.package.slug)} has upcoming releases again` : null;
    },
  };
}

const LISTED_SINCE = ": on TCGplayer since ";

async function checkAgainstRetailer(
  installs: InstallForScan[],
  now: Date,
  nameOf: (game: string) => string,
): Promise<CheckResult> {
  const stale = new Set(
    evaluateFreshness(await ingestRepo.getProviderRunTimestamps(), now)
      .filter((provider) => provider.stale)
      .map((provider) => provider.providerKey),
  );
  const found: FoundGap[] = [];
  const notes = new Map<string, (productSetId: string, summary: string) => string>();

  for (const install of installs) {
    const pair = comparableProviders(install.package.slug);
    // With either side silent for days, a difference between them means nothing.
    if (!pair || stale.has(pair.official.key) || stale.has(pair.retailer.key)) continue;

    const products = await coverageRepo.listProductsFrom({
      tcgProfileInstallId: install.id,
      origin: pair.retailer.origin,
      providerKey: pair.retailer.key,
    });
    const upcoming = products.filter((product) => product.lastDays.some((day) => isStillAhead(day, now)));
    for (const product of upcoming) {
      // One the official page did list and then dropped is reported by the gate, as a possible cancellation.
      if (product.everOfficial) continue;
      if (calendarDaysBetween(product.firstListedAt, now) < COVERAGE_THRESHOLDS.retailerOnlyDays) continue;
      found.push({
        subject: product.productSetId,
        installId: install.id,
        summary:
          `${product.name} (${nameOf(install.package.slug)})${LISTED_SINCE}` +
          `${product.firstListedAt.toISOString().slice(0, 10)}, not read from ${pair.official.key}`,
      });
    }

    notes.set(install.id, (productSetId, summary) => {
      const product = products.find((other) => other.productSetId === productSetId);
      if (product?.everOfficial) return `${summary.split(LISTED_SINCE)[0]}: the official page lists it now`;
      // It may be gone altogether by now, so its name comes from what was said when the gap opened.
      return `${summary.split(LISTED_SINCE)[0]}: TCGplayer no longer lists it as upcoming`;
    });
  }

  return {
    check: "MISSING_FROM_OFFICIAL",
    found,
    closingNote: ({ subject, tcgProfileInstallId, summary }) => notes.get(tcgProfileInstallId ?? "")?.(subject, summary) ?? null,
  };
}

/** The retailer and the official source to compare for a game, where the official one claims to list everything. */
function comparableProviders(game: string): { official: Provider; retailer: Provider } | null {
  const providers = providersForGames([game]);
  const official = providers.find((provider) => provider.tier === "OFFICIAL" && provider.listsFullRange);
  const retailer = providers.find((provider) => provider.tier === "RETAILER");
  return official && retailer ? { official, retailer } : null;
}

/** Today counts as upcoming: a release is not over until its day is. */
function isStillAhead(day: Date | null, now: Date): boolean {
  return day !== null && calendarDaysBetween(now, day) >= 0;
}
