import { describe, expect, it } from "vitest";
import { chooseNaming, isBetterNamed, type NamedProductSet, type NamingListing } from "@/lib/ingest/naming";

/** Which source names a product, and when an invented code gives way to a real one. Pure. */

const SET: NamedProductSet = { id: "p", name: "Immortal Pheonix", nameOrigin: null, code: "IMPH", codeIsSynthetic: false };
const listing = (origin: string, name: string, overrides: Partial<NamingListing> = {}): NamingListing => ({
  origin,
  name,
  region: "GLOBAL",
  code: null,
  ...overrides,
});

function choose(
  set: Partial<NamedProductSet>,
  listings: NamingListing[],
  { pins = [], taken = [], ambiguous = [] }: { pins?: string[]; taken?: string[]; ambiguous?: string[] } = {},
) {
  return chooseNaming({
    set: { ...SET, ...set },
    listings,
    identities: pins.map((origin) => ({ origin, externalId: "x", productSetId: "p" })),
    takenCodes: new Set(taken),
    ambiguousCodes: new Set(ambiguous),
  });
}

describe("names", () => {
  it("follow a correction by the source they came from", () => {
    expect(choose({ nameOrigin: "ygoprodeck" }, [listing("ygoprodeck", "Immortal Phoenix")])).toEqual({ name: "Immortal Phoenix" });
  });

  it("come from the publisher, then a community database, then a retailer", () => {
    const shop = listing("tcgplayer", "ME06: Delta Reign");
    const wiki = listing("bulbapedia", "Mega Evolution—Delta Reign");
    const publisher = listing("pokemon-official", "Delta Reign");
    expect(choose({}, [shop, wiki, publisher])).toEqual({ name: "Delta Reign", nameOrigin: "pokemon-official" });
    expect(choose({}, [shop, wiki])).toEqual({ name: "Mega Evolution—Delta Reign", nameOrigin: "bulbapedia" });
    expect(choose({}, [shop])).toEqual({ name: "ME06: Delta Reign", nameOrigin: "tcgplayer" });
  });

  it("are not replaced by a lesser source, on any night the better one is silent", () => {
    expect(choose({ nameOrigin: "bulbapedia" }, [listing("tcgplayer", "ME06: Delta Reign")])).toBeNull();
    // Before a source is on record, a pinned source that wasn't read counts.
    expect(choose({}, [listing("tcgplayer", "ME06: Delta Reign")], { pins: ["bulbapedia", "tcgplayer"] })).toBeNull();
  });

  it("don't alternate between sources of the same rank", () => {
    const both = [listing("bulbapedia", "A—B"), listing("wikipedia", "A–B")];
    expect(choose({ name: "A–B" }, both)).toEqual({ nameOrigin: "wikipedia" });
    expect(choose({ name: "A–B", nameOrigin: "wikipedia" }, both)).toBeNull();
    expect(choose({ name: "A–B", nameOrigin: "wikipedia" }, both.slice(0, 1))).toBeNull();
  });

  it("ignore placeholders, regional listings and listings under another code", () => {
    expect(
      choose({}, [
        listing("wikipedia", "TBA"),
        listing("bulbapedia", "Flowing Fists", { region: "JP" }),
        listing("scryfall", "Another Product", { code: "XYZ" }),
      ]),
    ).toBeNull();
  });
});

describe("codes", () => {
  const invented = { nameOrigin: "wikipedia", codeIsSynthetic: true, code: "SYN-X-1" };

  it("replace an invented one, from the best source that gives one", () => {
    const listings = [listing("tcgplayer", "Yukinamon", { code: "BD02" }), listing("bandai-official", SET.name!, { code: "ST-26" })];
    expect(choose(invented, listings)).toMatchObject({ code: "ST-26", codeIsSynthetic: false });
  });

  it("never replace a real one", () => {
    expect(choose({ nameOrigin: "ygoprodeck" }, [listing("ygoprodeck", SET.name!, { code: "NEW1" })])).toBeNull();
  });

  it("are not taken when another product has them, several share them, or they are placeholders", () => {
    const shop = (code: string) => [listing("tcgplayer", SET.name!, { code })];
    expect(choose(invented, shop("OP13"), { taken: ["OP-13"] })).toBeNull();
    expect(choose(invented, shop("POP"), { ambiguous: ["POP"] })).toBeNull();
    expect(choose(invented, shop("TBA"))).toBeNull();
  });
});

describe("isBetterNamed", () => {
  it("compares sources, and an unknown one never wins", () => {
    expect(isBetterNamed("bandai-official", "tcgplayer")).toBe(true);
    expect(isBetterNamed("wikipedia", null)).toBe(true);
    expect(isBetterNamed("tcgplayer", "wikipedia")).toBe(false);
    expect(isBetterNamed(null, null)).toBe(false);
  });
});
