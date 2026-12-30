import * as mergeRepo from "@/data/ingest/mergeRepo";
import type { MergeEvent, MergePlan } from "@/data/ingest/mergeRepo";
import { logEvent } from "@/lib/logger";
import { GATE_THRESHOLDS } from "./gate";
import {
  collectAmbiguousCodes,
  collectListedIds,
  hasPermanentIds,
  isPlaceholderName,
  normalizeSetCode,
  resolveSetIdentity,
  type ExistingProductSet,
  type SetIdentityRecord,
} from "./identity";
import { isBetterNamed } from "./naming";
import { datesAgreeWithin, fromEventDateColumns, hasDate, type Candidate, type Origin } from "./types";

/**
 * Merges two products that are provably one.
 *
 * Only exact evidence counts:
 *
 *  - one listing carries ids that point to both products;
 *  - both have the same real code;
 *  - their names are identical, and one of the two codes is invented.
 *
 * Similar names never do, because a merge can't be undone. For the same reason
 * any of it is set aside when a source treats the two as different products: it
 * lists, or ever listed, both in one read, or gave them two permanent ids.
 *
 * The older product survives, because its page address has been public longest.
 * Everything attached to the other moves to it, and the other's address
 * redirects there (ProductMerge).
 */

export type MergeMatch = { survivorId: string; duplicateId: string; evidence: string };

type CatalogueSet = ExistingProductSet & { code: string };

export type MergeContext = {
  /** Oldest first. */
  sets: CatalogueSet[];
  identities: SetIdentityRecord[];
};

/** Exactly the same words: only case, accents, spacing and punctuation may differ. Unlike the name tier's key, this keeps "(...)". */
function wholeName(name: string | null): string | null {
  if (isPlaceholderName(name)) return null;
  const key = (name as string)
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  return key.length >= 3 ? key : null;
}

/** Pure: every pair the catalogue and this run's listings prove to be one product, before any veto. */
export function findMergeMatches(context: MergeContext, candidates: Candidate[]): MergeMatch[] {
  const age = new Map(context.sets.map((set, index) => [set.id, index]));
  const setById = new Map(context.sets.map((set) => [set.id, set]));
  const productOf = new Map(context.identities.map((row) => [`${row.origin}\0${row.externalId}`, row.productSetId]));
  const ambiguousCodes = collectAmbiguousCodes(candidates);
  const matches = new Map<string, MergeMatch>();
  const add = (a: string, b: string, evidence: string) => {
    // A hidden product is not in `sets`, and is neither merged nor merged into.
    if (a === b || !age.has(a) || !age.has(b)) return;
    const [survivorId, duplicateId] = age.get(a)! < age.get(b)! ? [a, b] : [b, a];
    const key = `${survivorId}\0${duplicateId}`;
    if (!matches.has(key)) matches.set(key, { survivorId, duplicateId, evidence });
  };

  for (const candidate of candidates) {
    const pinned = Object.entries(candidate.externalIds).flatMap(([origin, externalId]) => {
      const productSetId = productOf.get(`${origin}\0${externalId}`);
      return productSetId ? [{ origin, externalId, productSetId }] : [];
    });
    for (const pin of pinned.slice(1)) {
      add(
        pinned[0].productSetId,
        pin.productSetId,
        `one ${candidate.origin} listing has the ids of both (${pinned[0].origin} ${pinned[0].externalId}, ${pin.origin} ${pin.externalId})`,
      );
    }
  }

  const byCode = new Map<string, string>();
  for (const set of context.sets) {
    const code = set.codeIsSynthetic ? null : normalizeSetCode(set.code);
    if (!code || ambiguousCodes.has(code)) continue;
    const other = byCode.get(code);
    if (other) add(other, set.id, `both have the code ${set.code}`);
    else byCode.set(code, set.id);
  }
  // A product whose own code is invented has a real one as soon as a source
  // that knows it by id gives one.
  for (const candidate of candidates) {
    const code = normalizeSetCode(candidate.code);
    const owner = code && !ambiguousCodes.has(code) ? byCode.get(code) : undefined;
    const known = productOf.get(`${candidate.origin}\0${candidate.externalIds[candidate.origin]}`);
    if (!owner || !known || !setById.get(known)?.codeIsSynthetic) continue;
    add(owner, known, `both have the code ${candidate.code}, by ${candidate.origin}`);
  }

  const byName = new Map<string, CatalogueSet[]>();
  for (const set of context.sets) {
    const name = wholeName(set.name);
    if (name) byName.set(name, [...(byName.get(name) ?? []), set]);
  }
  for (const named of byName.values()) {
    const real = named.filter((set) => !set.codeIsSynthetic);
    // Two real codes under one name are two products (a booster and its starter
    // deck, say), and nothing says which of them the invented one belongs to.
    if (real.length !== 1) continue;
    for (const set of named) {
      if (set.codeIsSynthetic) {
        add(set.id, real[0].id, `identical names; one code was invented, the other is ${real[0].code}`);
      }
    }
  }
  return [...matches.values()];
}

/**
 * Pure: the source that treats the two as different products tonight, or by
 * having given them two permanent ids. Null if none does.
 */
export function findDistinguishingSource(
  match: Pick<MergeMatch, "survivorId" | "duplicateId">,
  context: MergeContext,
  candidates: Candidate[],
): Origin | null {
  const pair = [match.survivorId, match.duplicateId];

  const idsOf = new Map<Origin, Map<string, string>>();
  for (const { origin, externalId, productSetId } of context.identities) {
    if (!pair.includes(productSetId) || !hasPermanentIds(origin)) continue;
    idsOf.set(origin, (idsOf.get(origin) ?? new Map()).set(externalId, productSetId));
  }
  for (const [origin, ids] of idsOf) if (new Set(ids.values()).size > 1) return origin;

  const listingContext = {
    ...context,
    ambiguousCodes: collectAmbiguousCodes(candidates),
    listedIds: collectListedIds(candidates),
  };
  const listings = new Map<string, Set<string>>();
  for (const candidate of candidates) {
    const productSetId = resolveSetIdentity(candidate, listingContext).productSetId;
    if (!productSetId || !pair.includes(productSetId)) continue;
    const key = [candidate.origin, candidate.type, candidate.region].join("\0");
    const entries = (listings.get(key) ?? new Set()).add(candidate.externalIds[candidate.origin] ?? candidate.name);
    listings.set(key, entries);
    if (entries.size > 1) return candidate.origin;
  }
  return null;
}

// ---------------------------------------------------------------------------
// What becomes of the events
// ---------------------------------------------------------------------------

/** Which of two duplicate events shows the better-founded date: pinned, then status, then dated, then confidence. */
function showsBetter(a: MergeEvent, b: MergeEvent): boolean {
  const statusRank = { CANCELLED: 0, RUMORED: 1, ANNOUNCED: 2, CONFIRMED: 3, RELEASED: 3 };
  const order = (event: MergeEvent) => [
    Number(event.isManualOverride),
    statusRank[event.status],
    Number(hasDate(fromEventDateColumns(event))),
    event.confidence,
  ];
  const [left, right] = [order(a), order(b)];
  const index = left.findIndex((value, i) => value !== right[i]);
  return index >= 0 && left[index] > right[index];
}

/**
 * Pure: pairs up the events of two products that are being merged.
 *
 * The survivor's own event is kept, so its id and whatever links to it stay
 * valid, but it takes over the other's date and status when those are better
 * founded. The gate then judges it on both products' claims in the same run.
 */
export function planMerge(survivor: MergeEvent[], duplicate: MergeEvent[]): MergePlan {
  const plan: MergePlan = { pairs: [], moves: [] };
  const isLive = (event: MergeEvent) => event.archivedAt === null;
  const sameKey = (a: MergeEvent, b: MergeEvent) => a.type === b.type && a.region === b.region;
  const anchorOf = new Map<string, string>();

  for (const event of duplicate.filter((row) => row.derivedFromEventId === null)) {
    const twin = isLive(event)
      ? survivor.find((other) => isLive(other) && other.derivedFromEventId === null && sameKey(other, event))
      : undefined;
    if (twin) {
      plan.pairs.push({ keepId: twin.id, dropId: event.id, takeState: showsBetter(event, twin) });
      anchorOf.set(event.id, twin.id);
    } else {
      plan.moves.push({ eventId: event.id });
    }
  }

  // Computed prereleases follow the shelf event they are computed from, unless
  // a source states that prerelease itself: then the computed row is about to be
  // retired, and whoever follows it should be on the one that stays.
  const dropped = new Set(plan.pairs.map((pair) => pair.dropId));
  const stated = [...survivor, ...duplicate].filter(
    (event) => event.type === "PRERELEASE" && event.derivedFromEventId === null && isLive(event) && !dropped.has(event.id),
  );
  const statedTwin = (event: MergeEvent) =>
    stated.find(
      (other) =>
        sameKey(other, event) &&
        datesAgreeWithin(fromEventDateColumns(other), fromEventDateColumns(event), GATE_THRESHOLDS.agreementDays),
    );
  for (const event of survivor.filter((row) => row.derivedFromEventId !== null && isLive(row))) {
    const twin = statedTwin(event);
    if (twin) plan.pairs.push({ keepId: twin.id, dropId: event.id, takeState: false });
  }
  const retired = new Set(plan.pairs.map((pair) => pair.dropId));
  for (const event of duplicate.filter((row) => row.derivedFromEventId !== null)) {
    const anchorId = anchorOf.get(event.derivedFromEventId!) ?? event.derivedFromEventId!;
    const twin =
      statedTwin(event) ??
      survivor.find(
        (other) =>
          other.derivedFromEventId === anchorId && other.derivedSlot === event.derivedSlot && !retired.has(other.id),
      );
    if (twin) {
      plan.pairs.push({ keepId: twin.id, dropId: event.id, takeState: !isLive(twin) && isLive(event) });
    } else {
      plan.moves.push({ eventId: event.id, derivedFromEventId: anchorId });
    }
  }
  return plan;
}

// ---------------------------------------------------------------------------
// The pass
// ---------------------------------------------------------------------------

/**
 * Merges every proven pair in one game, before this run's listings are matched
 * to products. The caller must hold the ingest lock.
 *
 * Each merge is one transaction, and a failed one leaves both products as they
 * were, to be tried again by the next run.
 */
export async function mergeDuplicateProducts(params: {
  installId: string;
  candidates: Candidate[];
  loadContext: () => Promise<MergeContext>;
  now: Date;
}): Promise<{ merged: number; errors: number }> {
  const { installId, candidates, loadContext, now } = params;
  const result = { merged: 0, errors: 0 };
  const settled = new Set<string>();

  for (;;) {
    // Read again after each merge: it moved ids and codes the next may rest on.
    const context = await loadContext();
    const match = findMergeMatches(context, candidates).find(
      ({ survivorId, duplicateId }) => !settled.has(`${survivorId}\0${duplicateId}`),
    );
    if (!match) return result;
    const { survivorId, duplicateId, evidence } = match;
    settled.add(`${survivorId}\0${duplicateId}`);

    const log = { action: "ingest.mergeProducts", installId, survivorId, duplicateId, evidence };
    try {
      const against =
        findDistinguishingSource(match, context, candidates) ??
        (await mergeRepo.findOriginListingBoth(survivorId, duplicateId));
      if (against) {
        logEvent({ ...log, outcome: "refused", error: `${against} lists them as two products` });
        continue;
      }
      const plan = planMerge(await mergeRepo.listMergeEvents(survivorId), await mergeRepo.listMergeEvents(duplicateId));
      const setById = new Map(context.sets.map((set) => [set.id, set]));
      const takeName = isBetterNamed(setById.get(duplicateId)?.nameOrigin, setById.get(survivorId)?.nameOrigin);
      await mergeRepo.mergeProducts({ survivorId, duplicateId, evidence, plan, takeName, now });
      result.merged += 1;
      logEvent({ ...log, outcome: "success" });
    } catch (error) {
      result.errors += 1;
      logEvent({ ...log, outcome: "error", error: error instanceof Error ? error.message : String(error) });
    }
  }
}
