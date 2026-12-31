import type { Prisma } from "@/app/generated/prisma/client";
import { rememberForAllPins } from "@/data/ingest/cleanupRepo";
import { mergeDateNotices } from "@/data/notifications/dateNoticesRepo";
import { prisma } from "@/lib/prisma";

/** Database access for merging duplicate products and events. What to merge, and which event becomes which, is decided in lib/ingest/merge.ts. */

const MERGE_EVENT_SELECT = {
  id: true,
  type: true,
  region: true,
  status: true,
  confidence: true,
  isManualOverride: true,
  archivedAt: true,
  derivedFromEventId: true,
  derivedSlot: true,
  dateType: true,
  dateExact: true,
  dateStart: true,
  dateEnd: true,
  windowGranularity: true,
  windowStart: true,
  windowEnd: true,
} satisfies Prisma.ReleaseEventSelect;

export type MergeEvent = Prisma.ReleaseEventGetPayload<{ select: typeof MERGE_EVENT_SELECT }>;

export type MergePlan = {
  /** Two rows for one event: everything attached to `dropId` goes to `keepId`, with its date and status if `takeState`. */
  pairs: { keepId: string; dropId: string; takeState: boolean }[];
  /** Events the surviving product has no row for. */
  moves: { eventId: string; derivedFromEventId?: string }[];
};

/** Oldest first, hidden ones included. */
export async function listMergeEvents(productSetId: string): Promise<MergeEvent[]> {
  return prisma.releaseEvent.findMany({ where: { productSetId }, select: MERGE_EVENT_SELECT, orderBy: { createdAt: "asc" } });
}

/** An origin that, in any one run, listed both products for the same kind of event. Null if none ever did. */
export async function findOriginListingBoth(a: string, b: string): Promise<string | null> {
  const rows = await prisma.$queryRaw<{ origin: string }[]>`
    SELECT "ca"."origin" AS "origin"
      FROM "SourceClaim" "ca"
      JOIN "ReleaseEvent" "ea" ON "ea"."id" = "ca"."releaseEventId" AND "ea"."productSetId" = ${a}
      JOIN "SourceClaim" "cb" ON "cb"."scanRunId" = "ca"."scanRunId" AND "cb"."origin" = "ca"."origin"
      JOIN "ReleaseEvent" "eb" ON "eb"."id" = "cb"."releaseEventId" AND "eb"."productSetId" = ${b}
       AND "eb"."type" = "ea"."type" AND "eb"."region" = "ea"."region"
     LIMIT 1
  `;
  return rows[0]?.origin ?? null;
}

const MERGE_TIMEOUT_MS = 60_000;

/** Merges one product into another, all or nothing. */
export async function mergeProducts(params: {
  survivorId: string;
  duplicateId: string;
  evidence: string;
  plan: MergePlan;
  /** The duplicate's name comes from a better source. */
  takeName: boolean;
  now: Date;
}): Promise<void> {
  const { survivorId, duplicateId, evidence, plan, now } = params;
  await prisma.$transaction(
    async (tx) => {
      const survivor = await tx.productSet.findUniqueOrThrow({ where: { id: survivorId } });
      const duplicate = await tx.productSet.findUniqueOrThrow({ where: { id: duplicateId } });

      // Pairs first: a move can take the place of a row that a pair removes.
      for (const pair of plan.pairs) await mergeEvents(tx, pair, now);
      for (const { eventId, derivedFromEventId } of plan.moves) {
        await tx.releaseEvent.update({
          where: { id: eventId },
          data: {
            productSetId: survivorId,
            movedFromProductSetId: duplicateId,
            ...(derivedFromEventId ? { derivedFromEventId } : {}),
          },
        });
      }
      await tx.setIdentity.updateMany({ where: { productSetId: duplicateId }, data: { productSetId: survivorId } });

      // The duplicate's address, and any address that already redirected to it.
      await tx.productMerge.updateMany({ where: { productSetId: duplicateId }, data: { productSetId: survivorId } });
      await tx.productMerge.create({
        data: {
          tcgProfileInstallId: survivor.tcgProfileInstallId,
          productSetId: survivorId,
          fromSlug: survivor.slug ? duplicate.slug : null,
          fromName: duplicate.name,
          fromCode: duplicate.code,
          evidence,
          mergedAt: now,
        },
      });

      // Deleting cascades, so nothing may be left on it that wasn't planned for.
      const left = await tx.releaseEvent.count({ where: { productSetId: duplicateId } });
      if (left > 0) throw new Error(`${left} events of ${duplicateId} were not merged`);
      await tx.productSet.delete({ where: { id: duplicateId } });

      const takeCode = survivor.codeIsSynthetic && !duplicate.codeIsSynthetic;
      const takeImage = !survivor.imageUrl && duplicate.imageUrl !== null;
      await tx.productSet.update({
        where: { id: survivorId },
        data: {
          ...(takeCode ? { code: duplicate.code, codeIsSynthetic: false } : {}),
          ...(params.takeName || !survivor.name ? { name: duplicate.name, nameOrigin: duplicate.nameOrigin } : {}),
          ...(takeImage ? { imageUrl: duplicate.imageUrl, imageKind: duplicate.imageKind } : {}),
          slug: survivor.slug ?? duplicate.slug,
          description: survivor.description ?? duplicate.description,
          meta: { ...asObject(duplicate.meta), ...asObject(survivor.meta) },
        },
      });
      await rememberForAllPins(tx, survivorId, now);
    },
    { timeout: MERGE_TIMEOUT_MS },
  );
}

/**
 * Merges a computed prerelease into the event a source states for it, all or
 * nothing. Which one replaces which is decided in lib/ingest/derivePrereleases.ts.
 */
export async function replaceComputedPrerelease(computedId: string, statedId: string, now: Date): Promise<void> {
  await prisma.$transaction(
    async (tx) => {
      await keepingDismissals(tx, computedId, statedId, () =>
        mergeEvents(tx, { keepId: statedId, dropId: computedId, takeState: false }, now),
      );
    },
    { timeout: MERGE_TIMEOUT_MS },
  );
}

/**
 * Moves what people attached to an undated stated prerelease to the computed one
 * the calendar shows instead (calendarRepo's dropSupersededDatelessPrereleases).
 * The stated event itself stays: its source still lists it, and would only have
 * it created again. If it gets a date, replaceComputedPrerelease brings
 * everything back.
 */
export async function moveToComputedPrerelease(tx: Prisma.TransactionClient, undatedId: string, computedId: string) {
  await keepingDismissals(tx, undatedId, computedId, async () => {
    const keep = await tx.releaseEvent.findUniqueOrThrow({ where: { id: computedId } });
    await moveAttachments(tx, { id: computedId, visible: keep.archivedAt === null }, { id: undatedId, visible: false });
    // What is left is what the computed event already has. It must not be moved, or joined, again.
    const where = { releaseEventId: undatedId };
    await tx.eventFollow.deleteMany({ where });
    await tx.eventPersonalNote.deleteMany({ where });
    await tx.eventReaction.deleteMany({ where });
    await tx.eventDismissal.deleteMany({ where });
    await tx.dateNotice.deleteMany({ where });
  });
}

export async function moveUndatedPrerelease(undatedId: string, computedId: string): Promise<void> {
  await prisma.$transaction((tx) => moveToComputedPrerelease(tx, undatedId, computedId), { timeout: MERGE_TIMEOUT_MS });
}

/**
 * For a stated and a computed prerelease. Unlike two copies of a product, they
 * are rarely on the calendar together, so having hidden one is not a choice for
 * the other. It stays hidden, unless that person has done something with the other.
 */
async function keepingDismissals(tx: Prisma.TransactionClient, fromId: string, toId: string, move: () => Promise<void>) {
  const active = { some: { releaseEventId: toId } };
  const hiddenBy = await tx.eventDismissal.findMany({
    where: {
      releaseEventId: fromId,
      user: {
        eventDismissals: { none: { releaseEventId: toId } },
        NOT: { OR: [{ eventFollows: active }, { eventPersonalNotes: active }, { eventReactions: active }] },
      },
    },
  });
  await move();
  for (const { userId, createdAt } of hiddenBy) {
    await tx.eventDismissal.create({
      data: { userId, releaseEventId: toId, createdAt, movedFromReleaseEventId: fromId },
    });
  }
}

function asObject(meta: Prisma.JsonValue): Prisma.JsonObject {
  return meta && typeof meta === "object" && !Array.isArray(meta) ? meta : {};
}

async function mergeEvents(tx: Prisma.TransactionClient, pair: MergePlan["pairs"][number], now: Date) {
  const { keepId, dropId, takeState } = pair;
  const keep = await tx.releaseEvent.findUniqueOrThrow({ where: { id: keepId } });
  const drop = await tx.releaseEvent.findUniqueOrThrow({ where: { id: dropId } });
  const toKeep = { releaseEventId: keepId, movedFromReleaseEventId: dropId };

  // ---- Claims. Both products' stay, under the runs that made them, so whatever stood still stands. ----
  const nextEntry = new Map<string, number>();
  const claimKey = (claim: { scanRunId: string | null; origin: string | null }) =>
    claim.scanRunId && claim.origin ? `${claim.scanRunId}\0${claim.origin}` : null;
  const claimSelect = { id: true, scanRunId: true, origin: true, entry: true };
  for (const claim of await tx.sourceClaim.findMany({ where: { releaseEventId: keepId }, select: claimSelect })) {
    const key = claimKey(claim);
    if (key) nextEntry.set(key, Math.max(nextEntry.get(key) ?? 0, claim.entry + 1));
  }
  for (const claim of await tx.sourceClaim.findMany({ where: { releaseEventId: dropId }, select: claimSelect })) {
    const key = claimKey(claim);
    const entry = key ? nextEntry.get(key) : undefined;
    if (!key || entry === undefined) continue;
    await tx.sourceClaim.update({ where: { id: claim.id }, data: { ...toKeep, entry } });
    nextEntry.set(key, entry + 1);
  }
  await tx.sourceClaim.updateMany({ where: { releaseEventId: dropId }, data: toKeep });

  await moveAttachments(tx, { id: keepId, visible: keep.archivedAt === null }, { id: dropId, visible: drop.archivedAt === null });

  // ---- The decision log. Open issues are about a date, so the ones about the date not kept have ended. ----
  await tx.reviewItem.updateMany({
    where: { releaseEventId: takeState ? keepId : dropId, resolvedAt: null },
    data: { resolvedAt: now, resolvedNote: "Ended: this product was listed twice, and the other entry's date is kept." },
  });
  await tx.reviewItem.updateMany({ where: { releaseEventId: dropId }, data: { releaseEventId: keepId } });

  const seen = [keep.lastSeenAt, drop.lastSeenAt].filter((date) => date !== null);
  await tx.releaseEvent.update({
    where: { id: keepId },
    data: {
      ...(takeState
        ? {
            dateType: drop.dateType,
            dateExact: drop.dateExact,
            dateStart: drop.dateStart,
            dateEnd: drop.dateEnd,
            windowGranularity: drop.windowGranularity,
            windowStart: drop.windowStart,
            windowEnd: drop.windowEnd,
            status: drop.status,
            confidence: drop.confidence,
            isManualOverride: drop.isManualOverride,
            sourceSummary: drop.sourceSummary,
            archivedAt: drop.archivedAt,
          }
        : {}),
      manualNotes: [...new Set([keep.manualNotes, drop.manualNotes])].filter(Boolean).join("\n\n") || null,
      lastSeenAt: seen.length > 0 ? new Date(Math.max(...seen.map((date) => date.getTime()))) : null,
    },
  });
  // Links to the event that goes, and to any already merged into it, lead to the one that stays.
  await tx.mergedEvent.updateMany({ where: { releaseEventId: dropId }, data: { releaseEventId: keepId } });
  await tx.mergedEvent.create({ data: { fromEventId: dropId, releaseEventId: keepId } });

  // Only what the kept event already has is still attached: a second follow, a joined note.
  await tx.releaseEvent.delete({ where: { id: dropId } });
}

/** Moves what people attached to one event to another. Anything they have on both is left behind, joined or outdone. */
async function moveAttachments(
  tx: Prisma.TransactionClient,
  keep: { id: string; visible: boolean },
  drop: { id: string; visible: boolean },
) {
  const [keepId, dropId] = [keep.id, drop.id];
  const toKeep = { releaseEventId: keepId, movedFromReleaseEventId: dropId };

  await tx.userNote.updateMany({ where: { releaseEventId: dropId }, data: toKeep });

  const followers = await tx.eventFollow.findMany({ where: { releaseEventId: keepId }, select: { userId: true } });
  await tx.eventFollow.updateMany({
    where: { releaseEventId: dropId, userId: { notIn: followers.map((row) => row.userId) } },
    data: toKeep,
  });
  await mergeDateNotices(tx, dropId, keepId);

  for (const note of await tx.eventPersonalNote.findMany({ where: { releaseEventId: dropId } })) {
    const own = await tx.eventPersonalNote.findUnique({
      where: { userId_releaseEventId: { userId: note.userId, releaseEventId: keepId } },
    });
    if (!own) await tx.eventPersonalNote.update({ where: { id: note.id }, data: toKeep });
    else if (own.content.trim() !== note.content.trim()) {
      await tx.eventPersonalNote.update({ where: { id: own.id }, data: { content: `${own.content}\n\n${note.content}` } });
    }
  }

  // One reaction each: the one picked last.
  for (const reaction of await tx.eventReaction.findMany({ where: { releaseEventId: dropId } })) {
    const own = await tx.eventReaction.findUnique({
      where: { userId_releaseEventId: { userId: reaction.userId, releaseEventId: keepId } },
    });
    if (!own) await tx.eventReaction.update({ where: { id: reaction.id }, data: toKeep });
    else if (reaction.updatedAt > own.updatedAt) {
      await tx.eventReaction.update({ where: { id: own.id }, data: { emoji: reaction.emoji } });
    }
  }

  // Dismissing one of two copies may have meant "I have the other one", so the
  // merged event is hidden only from someone who could see neither.
  const dismissedKeep = await dismissers(tx, keepId);
  const dismissedDrop = await dismissers(tx, dropId);
  const hidden = [...new Set([...dismissedKeep, ...dismissedDrop])].filter(
    (userId) =>
      (!keep.visible || dismissedKeep.has(userId)) && (!drop.visible || dismissedDrop.has(userId)),
  );
  await tx.eventDismissal.deleteMany({ where: { releaseEventId: keepId, userId: { notIn: hidden } } });
  await tx.eventDismissal.updateMany({
    where: { releaseEventId: dropId, userId: { in: hidden.filter((userId) => !dismissedKeep.has(userId)) } },
    data: toKeep,
  });
}

async function dismissers(tx: Prisma.TransactionClient, releaseEventId: string): Promise<Set<string>> {
  const rows = await tx.eventDismissal.findMany({ where: { releaseEventId }, select: { userId: true } });
  return new Set(rows.map((row) => row.userId));
}

// ---------------------------------------------------------------------------
// The record of each merge
// ---------------------------------------------------------------------------

export async function getUnannouncedMerges() {
  const merges = await prisma.productMerge.findMany({
    where: { notifiedAt: null },
    orderBy: { mergedAt: "asc" },
    include: { productSet: { select: { name: true, code: true, install: { select: { package: { select: { name: true } } } } } } },
  });
  return merges.map(({ productSet, ...merge }) => ({
    id: merge.id,
    productSetName: productSet.name ?? productSet.code,
    gameName: productSet.install.package.name,
    fromName: merge.fromName,
    fromCode: merge.fromCode,
    evidence: merge.evidence,
  }));
}

export async function markMergesAnnounced(ids: string[], now: Date) {
  await prisma.productMerge.updateMany({ where: { id: { in: ids } }, data: { notifiedAt: now } });
}
