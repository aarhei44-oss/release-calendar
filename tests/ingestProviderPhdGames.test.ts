import { describe, expect, it } from "vitest";
import { resolveSetIdentity, type ExistingProductSet } from "@/lib/ingest/identity";
import { ParseError } from "@/lib/ingest/normalize";
import { phdGamesProvider } from "@/lib/ingest/providers/phdGames";
import { byName, loadFixture, parseFixture } from "./fixtures/ingest/helpers";

/**
 * phdGames.pages.json is a recording of www.phdgames.com's search feed for
 * "flesh and blood", captured 2026-12-31: its four newest Flesh and Blood posts
 * and one about sleeves, with each post cut down to its paragraphs.
 */
const FETCHED_AT = new Date("2026-12-31T20:30:00.000Z");
const FIXTURE = loadFixture<Record<string, string>>("phdGames.pages.json");

function parse(value: unknown = FIXTURE, fetchedAt = FETCHED_AT) {
  return parseFixture(phdGamesProvider, value, fetchedAt);
}

/** Flesh and Blood as production had it on 2026-12-31, named by TCGplayer. */
const CATALOGUE: ExistingProductSet[] = [
  { id: "amo", name: "Armory Deck: Dr. Mortimer", code: "AMO" },
  { id: "mpa", name: "Mastery Pack Assassin", code: "MPA" },
  { id: "amg", name: "Armory Deck: Min", code: "AMG" },
  { id: "kit", name: "Outbreak Pre-Release Kit", code: "SYN-OUTBREAKPRERELEASEKIT-7C60E15D", codeIsSynthetic: true },
  { id: "silver", name: "Silver Age: Outbreak", code: "SYN-SILVERAGEOUTBREAK-2C290270", codeIsSynthetic: true },
  { id: "obk", name: "Outbreak", code: "OBK" },
  { id: "mpb", name: "Mastery Pack Brute", code: "MPB" },
];

describe("phd games provider", () => {
  it("reads a product's name, item code, date and post", () => {
    expect(byName(parse(), "Outbreak")).toEqual({
      origin: "phd-games",
      game: "flesh-and-blood",
      externalIds: { "phd-games": "FAB2702" },
      name: "Outbreak",
      code: null,
      date: { kind: "EXACT", date: new Date("2027-02-12T00:00:00.000Z") },
      region: "GLOBAL",
      type: "SHELF",
      url: "https://www.phdgames.com/2026/11/09/flesh-and-blood-tcg-outbreak-legend-story-studios/",
    });
  });

  it("matches every listing to the product TCGplayer already gave us", () => {
    const matched = parse().map((candidate) => [
      candidate.name,
      resolveSetIdentity(candidate, { identities: [], sets: CATALOGUE }).productSetId,
    ]);
    expect(matched).toEqual([
      ["Outbreak", "obk"],
      ["Outbreak Pre-Release Kit", "kit"],
      ["Silver Age: Outbreak", "silver"],
      ["Mastery Pack Assassin", "mpa"],
      ["Armory Deck: Mortimer", "amo"],
    ]);
  });

  it("doesn't match an armory deck to a different one", () => {
    const malice = byName(parse(FIXTURE, new Date("2026-09-30T20:30:00.000Z")), "Armory Deck: Malice");
    expect(malice).toBeDefined();
    expect(resolveSetIdentity(malice!, { identities: [], sets: CATALOGUE }).productSetId).toBeNull();
  });

  it("takes the newest post when two give the same item a date", () => {
    const older = FIXTURE["phd-flesh-and-blood"].replaceAll("FAB2620", "FAB2702");
    const outbreak = parse({ "phd-flesh-and-blood": older }).filter((candidate) => candidate.externalIds["phd-games"] === "FAB2702");
    expect(outbreak.map((candidate) => candidate.name)).toEqual(["Outbreak"]);
  });

  it("fails loudly when the posts change shape", () => {
    const edit = (from: string, to: string) => ({ "phd-flesh-and-blood": FIXTURE["phd-flesh-and-blood"].replaceAll(from, to) });
    expect(() => parse(edit("Item Code:", "SKU:"))).toThrow(ParseError);
    expect(() => parse(edit("Releases ", "Ships "))).toThrow(ParseError);
  });
});
