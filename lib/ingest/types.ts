import type {
  DateType,
  ProductImageKind,
  ProviderStatus,
  Region,
  ReleaseEventType,
  ReleaseStatus,
  ReviewReason,
  SourceTier,
  VerdictAction,
  WindowGranularity,
} from "@/app/generated/prisma/client";

/**
 * Canonical shared vocabulary for the v2 ingest pipeline (lib/ingest/*).
 *
 * The pipeline is six stages -- Fetch, Normalize, Identity, Gate, Apply,
 * Diff -- of which only Fetch touches the network. Everything downstream is a
 * pure function of stored bytes, which is the whole reason RawPayload exists:
 * a parser bug or a gate-rule change can be re-run against yesterday's
 * responses without asking the upstream site anything (see lib/ingest/replay.ts).
 *
 * These types are deliberately kept free of Prisma row shapes. The gate in
 * particular must be callable from a test with hand-written literals and no
 * database, so it takes plain records like ClaimRecord rather than
 * `Prisma.SourceClaimGetPayload<...>`.
 */

// ---------------------------------------------------------------------------
// Origins
// ---------------------------------------------------------------------------

/**
 * A key into an OriginRegistry. Left as a plain string alias rather than a
 * union over ORIGINS so that tests (and later phases' providers) can declare
 * their own registries -- the gate never hardcodes ORIGINS, it takes whichever
 * registry it is handed.
 */
export type Origin = string;

export type OriginDescriptor = {
  key: Origin;
  tier: SourceTier;
  /**
   * The origin this one republishes, when it is not a primary source.
   *
   * This field is load-bearing for gate rule G2 (two independent origins
   * agreeing publishes a date). Two sites agreeing means nothing if one of
   * them is just mirroring the other's feed -- that is one source with two
   * URLs, and treating it as corroboration is exactly how a single upstream
   * typo becomes a "confirmed" release date. Declared explicitly rather than
   * inferred, because there is no way to detect a mirror from its output.
   */
  derivesFrom: Origin | null;
};

export type OriginRegistry = Readonly<Record<Origin, OriginDescriptor>>;

/**
 * The production origin registry.
 *
 * Providers themselves land in phase 2; what is declared here is the *lineage*
 * the gate reasons about, which is a property of the upstream data world and
 * not of our code. Publishers are OFFICIAL primaries with no ancestor;
 * community databases that mirror a publisher's own data declare that
 * ancestry, so that (say) Scryfall agreeing with Wizards is correctly read as
 * one source rather than two.
 */
export const ORIGINS = {
  "pokemon-official": { key: "pokemon-official", tier: "OFFICIAL", derivesFrom: null },
  "wizards-official": { key: "wizards-official", tier: "OFFICIAL", derivesFrom: null },
  "konami-official": { key: "konami-official", tier: "OFFICIAL", derivesFrom: null },
  "ravensburger-official": { key: "ravensburger-official", tier: "OFFICIAL", derivesFrom: null },
  "bandai-official": { key: "bandai-official", tier: "OFFICIAL", derivesFrom: null },
  // Riftbound's own news site (lib/ingest/providers/playriftbound.ts).
  "riot-official": { key: "riot-official", tier: "OFFICIAL", derivesFrom: null },

  // Scryfall's set data is sourced from Wizards' own Gatherer/product pages;
  // it is an excellent provider (structured, reliable, fast) but it is not an
  // independent observation of a release date.
  scryfall: { key: "scryfall", tier: "COMMUNITY", derivesFrom: "wizards-official" },
  // Likewise YGOPRODeck relative to Konami's database.
  ygoprodeck: { key: "ygoprodeck", tier: "COMMUNITY", derivesFrom: "konami-official" },

  // Retailers list what they have been told they can sell and when, which is
  // real independent evidence of a street date -- and also the source most
  // prone to placeholder dates, hence gate rule G3.
  tcgplayer: { key: "tcgplayer", tier: "RETAILER", derivesFrom: null },
  // A distributor sells to stores from the publisher's own solicitations, not from TCGplayer's listings.
  "phd-games": { key: "phd-games", tier: "RETAILER", derivesFrom: null },

  wikipedia: { key: "wikipedia", tier: "COMMUNITY", derivesFrom: null },

  // Bulbapedia is a Pokémon-franchise wiki whose expansion tables are
  // transcribed from The Pokémon Company's own announcements and product
  // pages, so it declares that ancestry -- it would not be an independent
  // check on a pokemon-official provider. It *is* independent of Wikipedia:
  // the two are separately edited communities with separate sourcing
  // conventions, and neither republishes the other. That pairing is what gives
  // Pokémon a second origin, and therefore any chance of satisfying G2.
  bulbapedia: { key: "bulbapedia", tier: "COMMUNITY", derivesFrom: "pokemon-official" },
} as const satisfies OriginRegistry;

export type KnownOrigin = keyof typeof ORIGINS;

/**
 * Every origin this one transitively republishes, starting with itself.
 * Cycle-safe: a misdeclared registry that loops (a derivesFrom b derivesFrom
 * a) terminates instead of hanging the gate.
 */
export function originLineage(origin: Origin, registry: OriginRegistry): Origin[] {
  const chain: Origin[] = [];
  const seen = new Set<Origin>();
  let current: Origin | null = origin;
  while (current && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    current = registry[current]?.derivesFrom ?? null;
  }
  return chain;
}

/**
 * Whether two origins count as separate observations for gate rule G2.
 *
 * Independence fails when the two lineages intersect at all -- not only when
 * one derives from the other. A shared *ancestor* correlates two origins just
 * as thoroughly as a direct mirror does (two community databases both
 * rebuilding from the same publisher feed will agree on that feed's mistakes
 * with perfect reliability), and the gate's job is to be wrong in the
 * conservative direction, so a common root disqualifies the pair too.
 */
export function originsAreIndependent(a: Origin, b: Origin, registry: OriginRegistry): boolean {
  if (a === b) return false;
  const lineageA = new Set(originLineage(a, registry));
  for (const ancestor of originLineage(b, registry)) {
    if (lineageA.has(ancestor)) return false;
  }
  return true;
}

/** Tier ordering, most authoritative first, for "publish the higher-tier claim's date". */
const TIER_RANK: Record<SourceTier, number> = {
  OFFICIAL: 0,
  RETAILER: 1,
  COMMUNITY: 2,
  SPECULATIVE: 3,
};

export function tierRank(tier: SourceTier): number {
  return TIER_RANK[tier];
}

// ---------------------------------------------------------------------------
// Stage 1 output: raw payloads
// ---------------------------------------------------------------------------

export type RawPayloadRecord = {
  scanRunId: string;
  providerKey: string;
  /** SHA-256 of the *uncompressed* body -- comparable across runs even for providers that send no ETag. */
  contentHash: string;
  /**
   * gzipped JSON (node:zlib). Empty for a NOT_MODIFIED or FAILED fetch, where
   * there is no new body: the ProviderRun row still gets written so the
   * attempt is on the record and retryRun can find it.
   */
  // Typed with an explicit ArrayBuffer parameter to match what Prisma's Bytes
  // column accepts: a bare `Uint8Array` widens to `ArrayBufferLike`, which
  // includes SharedArrayBuffer and is rejected at the write.
  body: Uint8Array<ArrayBuffer>;
  fetchedAt: Date;
  status: ProviderStatus;
  etag?: string | null;
  error?: string | null;
};

// ---------------------------------------------------------------------------
// Stage 2 output: candidates
// ---------------------------------------------------------------------------

/**
 * A date as a provider stated it, mirroring the DateType enum. A discriminated
 * union rather than the DB's flat nullable columns so that "EXACT with no
 * dateExact" is unrepresentable rather than merely unlikely.
 */
export type CandidateDate =
  | { kind: "EXACT"; date: Date }
  | { kind: "RANGE"; start: Date; end: Date }
  | { kind: "WINDOW"; granularity: WindowGranularity; start: Date; end: Date }
  | { kind: "TBD" };

export type Candidate = {
  origin: Origin;
  /**
   * The TcgProfilePackage slug this candidate belongs to.
   *
   * Not in the original stage sketch, but the pipeline cannot place a
   * candidate without it: a single provider (a retailer, say) covers several
   * games at once, so "which provider produced this" does not answer "which
   * install owns it", and identity matching has to be scoped per install or
   * two games' catalogues start name-matching against each other.
   */
  game: string;
  /**
   * Every upstream id this candidate carries, keyed by the origin that owns
   * the id space. A provider usually knows its own id and sometimes knows a
   * sibling's (e.g. a retailer listing that cites a publisher SKU) -- each one
   * is a chance for identity.ts to pin the candidate exactly instead of
   * guessing from its name.
   */
  externalIds: Record<Origin, string>;
  name: string;
  code: string | null;
  date: CandidateDate;
  region: Region;
  type: ReleaseEventType;
  /** The page this was read from, carried through to SourceClaim.url. */
  url?: string;
  description?: string;
  /**
   * A freely-usable set image the provider happened to know about (YGOPRODeck
   * publishes one per set, the wikis link a logo). Carried on the candidate so
   * a later image pass has a URL to consider without re-fetching the source;
   * nothing in the gate or identity stages reads it.
   */
  imageUrl?: string;
  /**
   * What `imageUrl` depicts. Required alongside it, because the difference is
   * not cosmetic: a provider publishing a monochrome set glyph and one
   * publishing box art are supplying different things, and only the provider
   * knows which. Declare it from what the upstream field *is* (Scryfall's
   * `icon_svg_uri` is a glyph however pretty it looks), never from the URL.
   */
  imageKind?: ProductImageKind;
  /**
   * The provider's own classification of the product, when the upstream data
   * has one (Scryfall's `set_type`: "expansion", "commander", "masterpiece"...).
   * Persisted to ProductSet.meta by orchestrate.ts's enrichProductSet, and read
   * only by lib/ingest/prerelease.ts to decide whether a product has a prerelease.
   * Never inferred from a name here -- a provider that cannot classify a product
   * leaves this unset, and unset means "unknown", which the schedules treat as
   * "no".
   */
  productKind?: string;
};

/**
 * Part of a provider's data that couldn't be fetched or read while the rest
 * could. What it said before still stands, and admins are told
 * (lib/ingest/coverage.ts).
 */
export type PartProblem = {
  /** Names the part, the same way every night: "category 86", "page wp-lorcana". */
  part: string;
  message: string;
  /**
   * The products affected, by the provider's own ids, when only some of a game's
   * were unreadable. Leave it out when nothing at all was read for the game: a
   * game a provider yields nothing for already counts as not read.
   */
  externalIds?: string[];
};

// ---------------------------------------------------------------------------
// Stage 3 output: resolved candidates
// ---------------------------------------------------------------------------

/**
 * Which identity tier resolved a candidate, in descending confidence.
 *
 * "code" sits between "id" and "name" deliberately. A set code (ME06, OP-13,
 * GD04) is how this hobby actually identifies a product: it is published by the
 * game's own numbering scheme rather than invented by us, so two origins
 * agreeing on one is far stronger evidence than two names scoring well against
 * each other -- and it is the only thing that pairs a retailer's "ME06: Delta
 * Reign" with a wiki's "Mega Evolution-Delta Reign" at all.
 */
export type MatchedBy = "id" | "code" | "name" | "new";

export type IdentityResolution = {
  productSetId: string | null;
  matchedBy: MatchedBy;
  /** Which origin's external id produced an "id" match, for debugging a bad pin. */
  matchedOrigin?: Origin;
  /** The normalized set code that produced a "code" match, so a bad merge names its own cause. */
  matchedCode?: string;
  /** Name-similarity score for a "name" match, so a marginal match is auditable. */
  score?: number;
};

export type ResolvedCandidate = Candidate & {
  resolution: IdentityResolution;
  tier: SourceTier;
};

// ---------------------------------------------------------------------------
// Stage 4 input/output: claims and verdicts
// ---------------------------------------------------------------------------

/**
 * One origin's standing claim about a single release event: its last word,
 * whether it was read this run or on an earlier one (see lib/ingest/claims.ts).
 * The gate never queries for it.
 */
export type ClaimRecord = {
  origin: Origin;
  tier: SourceTier;
  date: CandidateDate;
  /**
   * When this origin started saying this same date without interruption. "Held
   * for N days" is counted from here in calendar days, never in runs, so extra
   * manual runs or replays cannot speed it up.
   */
  heldSince: Date;
  /** Whether this run read the claim, as opposed to it standing from an earlier one. Informational. */
  seenInCurrentRun: boolean;
  lastSeenAt: Date;
  /** Per-claim quality multiplier fed to computeConfidenceAndStatus; defaults to 0.8. */
  confidenceWeight?: number;
  url?: string;
};

/** What the event currently shows to users, before this run's verdict. */
export type PublishedState = {
  date: CandidateDate | null;
  status: ReleaseStatus;
  /** An admin pinned this date in the past. It stays until the rules reach the same one. */
  pinned?: boolean;
};

/** A move of more than 14 days that is waiting to have stood for 3. */
export type PendingMove = { date: CandidateDate; since: Date };

export type GateRule = "G1" | "G2" | "G3" | "G4" | "G5" | "G6" | "G7" | "G8" | "NONE";

/**
 * Machine-readable "why". Deliberately finer-grained than GateRule: two
 * different situations can both land on HOLD, and an admin reading the run diff needs to
 * tell "nobody has corroborated this yet" apart from "somebody actively
 * disagrees".
 */
export type VerdictReason =
  /** G1: an official source said so. */
  | "OFFICIAL_SINGLE"
  /** G2: two independent origins agree. */
  | "INDEPENDENT_AGREEMENT"
  /** G3: a retailer date that has held still long enough, alone or breaking a tie. */
  | "RETAILER_STREAK"
  /** G8: a lone prerelease claim landing where the game's own schedule says it should. */
  | "SCHEDULE_CORROBORATED"
  /** G4: the only dated evidence is speculative, so no date is published. */
  | "SPECULATIVE_ONLY"
  /** G5: sources disagree with equal support, so the date already showing stays. */
  | "CONFLICT"
  /** An admin pinned the date and the rules have not reached the same one. */
  | "PINNED"
  /** G6: the new date is a big move that has not yet stood for 3 days. */
  | "LARGE_SHIFT"
  /** G7: no source stands behind it. The event keeps its date and status. */
  | "ABSENT"
  /** Evidence exists but no rule is satisfied yet. */
  | "AWAITING_CORROBORATION"
  /** Sources disagree with equal support and nothing is showing yet. */
  | "CONTRADICTED"
  /** Claims exist but none of them states a date. */
  | "NO_DATED_CLAIMS";

/** JSON-safe rendering of a CandidateDate, for ReviewItem.detail and RunDiff.changes. */
export type SerializedDate =
  | { kind: "EXACT"; date: string }
  | { kind: "RANGE"; start: string; end: string }
  | { kind: "WINDOW"; granularity: WindowGranularity; start: string; end: string }
  | { kind: "TBD" };

export type ReviewDetail = {
  publishedDate: SerializedDate | null;
  proposedDate: SerializedDate | null;
  /** The largest disagreement, in days, among the claims that triggered this. */
  gapDays: number | null;
  /** LARGE_SHIFT only: when the new date was first seen. */
  pendingSince?: string;
  claims: Array<{
    origin: Origin;
    tier: SourceTier;
    date: SerializedDate;
    /** Calendar days this date has stood. Absent on items from before 2026-12-30, which counted runs. */
    heldDays?: number;
    seenInCurrentRun: boolean;
    lastSeenAt: string;
    url?: string;
  }>;
};

/** Something worth logging and telling admins about, for as long as it holds. */
export type ReviewIssue = {
  reason: ReviewReason;
  /** Plain-language account of what was decided and why. */
  summary: string;
  detail: ReviewDetail;
};

export type Verdict = {
  action: VerdictAction;
  rule: GateRule;
  reason: VerdictReason;
  /**
   * The date the event should carry once this verdict is applied. For HOLD,
   * FLAG and STALE this is the *previously published* value unchanged -- the
   * gate expresses "don't move it" by restating it, so Apply never has to
   * re-derive what holding means.
   */
  date: CandidateDate | null;
  status: ReleaseStatus;
  /**
   * Display + review-ranking signal only. Deliberately not an input to any
   * rule above: visibility is decided by the rules, so that "why is this
   * showing" always has an answer more specific than a float crossing a line.
   */
  confidence: number;
  /** Every issue that holds for this event right now. One that is no longer here has ended. */
  issues: ReviewIssue[];
  /** The rules reached the pinned date, so the pin is released. */
  releasePin: boolean;
  /** Origins whose claims backed the published date, for the run diff. */
  supportingOrigins: Origin[];
};

// ---------------------------------------------------------------------------
// Stage 6 output: the run diff
// ---------------------------------------------------------------------------

export type RunDiffChange = {
  releaseEventId: string;
  productSetId: string;
  action: VerdictAction;
  rule: GateRule;
  reason: VerdictReason;
  before: SerializedDate | null;
  after: SerializedDate | null;
  statusBefore: ReleaseStatus | null;
  statusAfter: ReleaseStatus;
};

export type RunDiff = {
  scanRunId: string;
  changes: RunDiffChange[];
};

// ---------------------------------------------------------------------------
// Date helpers
//
// Shared by the gate, identity and apply so that "how far apart are these two
// dates" has exactly one answer across the pipeline.
// ---------------------------------------------------------------------------

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * The single point on the calendar a CandidateDate is anchored to, for
 * distance comparisons. A RANGE/WINDOW compares by its start: a month-window
 * and an exact date inside that month are talking about the same release, and
 * anchoring on the start keeps the comparison stable as a window narrows.
 */
export function primaryDate(date: CandidateDate | null | undefined): Date | null {
  if (!date) return null;
  switch (date.kind) {
    case "EXACT":
      return date.date;
    case "RANGE":
    case "WINDOW":
      return date.start;
    case "TBD":
      return null;
  }
}

/** The last day a date covers: a range or window counts by its end. Null when undated. */
export function lastDayOf(date: CandidateDate | null | undefined): Date | null {
  if (!date || date.kind === "TBD") return null;
  return date.kind === "EXACT" ? date.date : date.end;
}

/** Absolute distance in whole-ish days, or null when either side has no date at all. */
export function dateGapDays(a: CandidateDate | null, b: CandidateDate | null): number | null {
  const left = primaryDate(a);
  const right = primaryDate(b);
  if (!left || !right) return null;
  return Math.abs(left.getTime() - right.getTime()) / MS_PER_DAY;
}

/** True when both sides carry a date and they sit within `days` of each other (inclusive). */
export function datesAgreeWithin(a: CandidateDate | null, b: CandidateDate | null, days: number): boolean {
  const gap = dateGapDays(a, b);
  return gap !== null && gap <= days;
}

/** Whole UTC calendar days from one moment to another: 23:59 to 00:01 the next day is 1. */
export function calendarDaysBetween(from: Date, to: Date): number {
  const day = (date: Date) => Math.floor(date.getTime() / MS_PER_DAY);
  return day(to) - day(from);
}

/** The same day or the same span. A RANGE and a WINDOW over the same days are equal. */
export function isSameDate(a: CandidateDate | null, b: CandidateDate | null): boolean {
  const span = (date: CandidateDate | null): string => {
    if (!date || date.kind === "TBD") return "none";
    if (date.kind === "EXACT") return `day:${date.date.getTime()}`;
    return `span:${date.start.getTime()}:${date.end.getTime()}`;
  };
  return span(a) === span(b);
}

/** Whether one date is a span that contains the other: "Q4 2026" and 16 October do not disagree. */
export function oneDateContainsOther(a: CandidateDate | null, b: CandidateDate | null): boolean {
  const bounds = (date: CandidateDate | null): [number, number] | null => {
    if (!date || date.kind === "TBD") return null;
    if (date.kind === "EXACT") return [date.date.getTime(), date.date.getTime()];
    return [date.start.getTime(), date.end.getTime()];
  };
  const left = bounds(a);
  const right = bounds(b);
  if (!left || !right) return false;
  const contains = (outer: [number, number], inner: [number, number]) => outer[0] <= inner[0] && inner[1] <= outer[1];
  return contains(left, right) || contains(right, left);
}

/**
 * Whether the last day this date names is entirely over.
 *
 * "Entirely" is deliberate: an event dated today is not over until tomorrow, and
 * calling it released while stores in the western hemisphere are still opening
 * would state something untrue. Only EXACT and RANGE dates qualify. A month or
 * quarter window has a nominal end but never named a day, so a set inside one
 * that "ended" may simply have slipped -- guessing it shipped is not evidence.
 */
export function isPastDate(date: CandidateDate | null | undefined, now: Date): boolean {
  if (!date) return false;
  const lastDay = date.kind === "EXACT" ? date.date : date.kind === "RANGE" ? date.end : null;
  return lastDay !== null && lastDay.getTime() + MS_PER_DAY <= now.getTime();
}

export function hasDate(date: CandidateDate | null | undefined): boolean {
  return primaryDate(date) !== null;
}

export function serializeDate(date: CandidateDate | null): SerializedDate | null {
  if (!date) return null;
  switch (date.kind) {
    case "EXACT":
      return { kind: "EXACT", date: date.date.toISOString() };
    case "RANGE":
      return { kind: "RANGE", start: date.start.toISOString(), end: date.end.toISOString() };
    case "WINDOW":
      return {
        kind: "WINDOW",
        granularity: date.granularity,
        start: date.start.toISOString(),
        end: date.end.toISOString(),
      };
    case "TBD":
      return { kind: "TBD" };
  }
}

/** Inverse of serializeDate. */
export function deserializeDate(date: SerializedDate | null): CandidateDate | null {
  if (!date) return null;
  switch (date.kind) {
    case "EXACT":
      return { kind: "EXACT", date: new Date(date.date) };
    case "RANGE":
      return { kind: "RANGE", start: new Date(date.start), end: new Date(date.end) };
    case "WINDOW":
      return { kind: "WINDOW", granularity: date.granularity, start: new Date(date.start), end: new Date(date.end) };
    case "TBD":
      return { kind: "TBD" };
  }
}

export type EventDateColumns = {
  dateType: DateType;
  dateExact: Date | null;
  dateStart: Date | null;
  dateEnd: Date | null;
  windowGranularity: WindowGranularity | null;
  windowStart: Date | null;
  windowEnd: Date | null;
};

/**
 * Flattens a CandidateDate onto ReleaseEvent's columns. Every branch nulls the
 * other branches' columns explicitly, for the same reason v1's
 * orchestrate.toDateInfo does: Prisma only writes the fields it is given, so a
 * date that changes kind would otherwise keep stale values from its old kind
 * sitting beside its new dateType forever.
 */
export function toEventDateColumns(date: CandidateDate | null): EventDateColumns {
  const empty: EventDateColumns = {
    dateType: "TBD",
    dateExact: null,
    dateStart: null,
    dateEnd: null,
    windowGranularity: null,
    windowStart: null,
    windowEnd: null,
  };
  if (!date) return empty;
  switch (date.kind) {
    case "EXACT":
      return { ...empty, dateType: "EXACT", dateExact: date.date };
    case "RANGE":
      return { ...empty, dateType: "RANGE", dateStart: date.start, dateEnd: date.end };
    case "WINDOW":
      return {
        ...empty,
        dateType: "WINDOW",
        windowGranularity: date.granularity,
        windowStart: date.start,
        windowEnd: date.end,
      };
    case "TBD":
      return empty;
  }
}

/** Inverse of toEventDateColumns, for rebuilding a PublishedState from a stored row. */
export function fromEventDateColumns(columns: EventDateColumns): CandidateDate {
  switch (columns.dateType) {
    case "EXACT":
      return columns.dateExact ? { kind: "EXACT", date: columns.dateExact } : { kind: "TBD" };
    case "RANGE":
      return columns.dateStart && columns.dateEnd
        ? { kind: "RANGE", start: columns.dateStart, end: columns.dateEnd }
        : { kind: "TBD" };
    case "WINDOW":
      return columns.windowGranularity && columns.windowStart && columns.windowEnd
        ? {
            kind: "WINDOW",
            granularity: columns.windowGranularity,
            start: columns.windowStart,
            end: columns.windowEnd,
          }
        : { kind: "TBD" };
    case "TBD":
      return { kind: "TBD" };
  }
}
