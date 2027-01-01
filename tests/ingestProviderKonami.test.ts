import { describe, expect, it } from "vitest";
import { ParseError } from "@/lib/ingest/normalize";
import { konamiProvider } from "@/lib/ingest/providers/konami";
import { byName, loadFixture, parseFixture } from "./fixtures/ingest/helpers";

/**
 * konami.pages.json is a recording of www.yugioh-card.com/en/products/<category>/,
 * trimmed to the product list and its newest rows, captured 2026-12-31.
 */
const FETCHED_AT = new Date("2026-12-31T20:30:00.000Z");
const FIXTURE = loadFixture<Record<string, string>>("konami.pages.json");

function parse(value: unknown = FIXTURE, fetchedAt = FETCHED_AT) {
  return parseFixture(konamiProvider, value, fetchedAt);
}

const day = (iso: string) => ({ kind: "EXACT", date: new Date(`${iso}T00:00:00.000Z`) });

describe("konami provider", () => {
  it("reads a booster's name, code, release date and page", () => {
    expect(byName(parse(), "Pride and Soul")).toEqual({
      origin: "konami-official",
      game: "yugioh-tcg",
      externalIds: { "konami-official": "paso" },
      name: "Pride and Soul",
      code: "PASO",
      date: day("2027-04-30"),
      region: "GLOBAL",
      type: "SHELF",
      url: "https://www.yugioh-card.com/en/products/paso/",
    });
  });

  it("lists exactly the products that are recent or on the way", () => {
    const found = parse().map((candidate) => [candidate.code, (candidate.date as { date: Date }).date.toISOString().slice(0, 10)]);
    expect(found).toEqual([
      ["PASO", "2027-04-30"],
      ["MZMC", "2027-03-19"],
      ["IMPH", "2027-01-29"],
      ["GLVI", "2026-12-04"],
      ["SDHF", "2027-02-26"],
      ["UP02", "2026-11-04"],
      ["MAMS", "2026-11-13"],
    ]);
  });

  it("drops the game's name from the front of a product's", () => {
    const august = parse(FIXTURE, new Date("2026-08-31T20:30:00.000Z"));
    expect(august.find((candidate) => candidate.code === "L26P")?.name).toBe("Limited Pack WORLD CHAMPIONSHIP 2026");
  });

  it("gives no code when the page address isn't one", () => {
    const march = parse(FIXTURE, new Date("2026-03-01T20:30:00.000Z"));
    expect(byName(march, "OTS Tournament Pack 30")).toMatchObject({ code: null, externalIds: { "konami-official": "ots30" } });
  });

  it("states no prerelease: the store launch date isn't one", () => {
    expect(parse().every((candidate) => candidate.type === "SHELF")).toBe(true);
  });

  it("leaves out display pieces that aren't card releases", () => {
    const names = parse(FIXTURE, new Date("2024-07-31T20:30:00.000Z")).map((candidate) => candidate.name);
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((name) => /stainless/i.test(name))).toEqual([]);
  });

  it("fails loudly when the layout or the dates change", () => {
    const edit = (change: (html: string) => string) =>
      Object.fromEntries(Object.entries(FIXTURE).map(([key, html]) => [key, change(html)]));
    expect(() => parse(edit((html) => html.replaceAll("collection", "grid")))).toThrow(ParseError);
    expect(() => parse(edit((html) => html.replaceAll('class="date"', 'class="when"')))).toThrow(ParseError);
    expect(() => parse(edit((html) => html.replaceAll("04/30/2027", "30/04/2027")))).toThrow(ParseError);
  });
});
