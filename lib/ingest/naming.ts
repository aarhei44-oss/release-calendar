import type { Region, SourceTier } from "@/app/generated/prisma/client";
import { isPlaceholderName, normalizeSetCode, setCodesDisagree, type SetIdentityRecord } from "./identity";
import { ORIGINS, type KnownOrigin, type Origin } from "./types";

/**
 * Keeps a product's name and code in line with what its sources say.
 *
 * The name follows the best source that names the product: the publisher, then a
 * community database, then a retailer, whose names are shop listings ("Commander:
 * Star Trek", "ME06: Delta Reign"). An invented code is replaced once by the best
 * source's real one; a real code never changes.
 *
 * Pure. The page address is not decided here because it never changes.
 */

const NAMING_RANK: Record<SourceTier, number> = { OFFICIAL: 0, COMMUNITY: 1, RETAILER: 2, SPECULATIVE: 3 };

/** Pins also carry id spaces that are not sources, like Bulbapedia's article ids. */
function isSource(origin: Origin): origin is KnownOrigin {
  return origin in ORIGINS;
}

function rank(origin: Origin): number {
  return NAMING_RANK[isSource(origin) ? ORIGINS[origin].tier : "COMMUNITY"];
}

/** Whether a name from `a` outranks one from `b`. An unknown source outranks nothing. */
export function isBetterNamed(a: Origin | null | undefined, b: Origin | null | undefined): boolean {
  return Boolean(a) && (!b || rank(a!) < rank(b));
}

/** One listing of the product, as read this run. */
export type NamingListing = { origin: Origin; region: Region; name: string; code: string | null };

export type NamedProductSet = {
  id: string;
  name: string | null;
  nameOrigin: Origin | null;
  code: string;
  codeIsSynthetic: boolean;
};

export type NamingChange = { name?: string; nameOrigin?: Origin; code?: string; codeIsSynthetic?: false };

/** What to change, or null when the product is already named as its sources name it. */
export function chooseNaming(params: {
  set: NamedProductSet;
  /** This run's listings that resolved to the set. */
  listings: NamingListing[];
  /** Pins of the set, to know which of its sources were not read this run. */
  identities: SetIdentityRecord[];
  takenCodes: ReadonlySet<string>;
  ambiguousCodes: ReadonlySet<string>;
}): NamingChange | null {
  const { set } = params;
  // A regional listing names that region's version of the product.
  const listings = params.listings
    .filter((listing) => listing.region === "GLOBAL")
    .sort((a, b) => rank(a.origin) - rank(b.origin) || a.origin.localeCompare(b.origin));
  const change: NamingChange = {};

  if (set.codeIsSynthetic) {
    const code = listings.find((listing) => isUsableCode(listing.code, params))?.code;
    if (code) {
      change.code = code;
      change.codeIsSynthetic = false;
    }
  }

  // A listing under another code was matched some other way, and may be about a
  // different version of the product.
  const code = change.code ?? (set.codeIsSynthetic ? null : set.code);
  const naming = listings.filter(
    (listing) => !isPlaceholderName(listing.name) && !setCodesDisagree(codesOf(listing.code), codesOf(code)),
  );
  const spoke = new Set(listings.map((listing) => listing.origin));
  // The best source we know has named it: the one on record or, before there was
  // a record, any pinned source that wasn't read this run.
  const standing = set.nameOrigin
    ? rank(set.nameOrigin)
    : Math.min(
        Infinity,
        ...params.identities
          .filter(({ productSetId, origin }) => productSetId === set.id && isSource(origin) && !spoke.has(origin))
          .map((identity) => rank(identity.origin)),
      );

  const best = naming[0];
  if (!best) return emptyToNull(change);
  const contenders = naming.filter((listing) => rank(listing.origin) === rank(best.origin));
  const chosen =
    // The source on record keeps naming it, and equals don't take turns.
    contenders.find((listing) => listing.origin === set.nameOrigin && listing.name === set.name) ??
    contenders.find((listing) => listing.origin === set.nameOrigin) ??
    contenders.find((listing) => listing.name === set.name) ??
    best;
  const mayName =
    rank(chosen.origin) < standing ||
    chosen.origin === set.nameOrigin ||
    (set.nameOrigin === null && rank(chosen.origin) === standing && chosen.name === set.name);
  if (mayName) {
    if (chosen.name !== set.name) change.name = chosen.name;
    if (chosen.origin !== set.nameOrigin) change.nameOrigin = chosen.origin;
  }
  return emptyToNull(change);
}

/** Whether a listing's code can become the product's own: a real one that no other product holds or shares. */
function isUsableCode(
  code: string | null,
  params: { takenCodes: ReadonlySet<string>; ambiguousCodes: ReadonlySet<string> },
): boolean {
  const normalized = normalizeSetCode(code);
  if (!normalized || params.ambiguousCodes.has(normalized)) return false;
  return ![...params.takenCodes].some((taken) => normalizeSetCode(taken) === normalized);
}

function codesOf(code: string | null): string[] {
  const normalized = normalizeSetCode(code);
  return normalized ? [normalized] : [];
}

function emptyToNull(change: NamingChange): NamingChange | null {
  return Object.keys(change).length > 0 ? change : null;
}
