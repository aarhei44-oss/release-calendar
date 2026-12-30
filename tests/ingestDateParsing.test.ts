import { describe, expect, it } from "vitest";
import { parseFlexibleDate } from "@/lib/ingest/dateParsing";
import { parseDaySpanText } from "@/lib/ingest/providers/shared";

describe("parseFlexibleDate", () => {
  it("parses 'Month Day, Year' as EXACT", () => {
    const result = parseFlexibleDate("May 9, 2012");
    expect(result.dateType).toBe("EXACT");
    if (result.dateType === "EXACT") {
      expect(result.dateExact.getUTCFullYear()).toBe(2012);
      expect(result.dateExact.getUTCMonth()).toBe(4);
      expect(result.dateExact.getUTCDate()).toBe(9);
    }
  });

  it("parses an abbreviated month with day", () => {
    const result = parseFlexibleDate("Jun 12, 2026");
    expect(result.dateType).toBe("EXACT");
    if (result.dateType === "EXACT") {
      expect(result.dateExact.getUTCMonth()).toBe(5);
      expect(result.dateExact.getUTCDate()).toBe(12);
    }
  });

  it("parses an ISO 'YYYY-MM-DD' date as EXACT", () => {
    const result = parseFlexibleDate("2026-07-25");
    expect(result.dateType).toBe("EXACT");
    if (result.dateType === "EXACT") {
      expect(result.dateExact.getUTCFullYear()).toBe(2026);
      expect(result.dateExact.getUTCMonth()).toBe(6);
      expect(result.dateExact.getUTCDate()).toBe(25);
    }
  });

  it("falls back to TBD for an invalid ISO date", () => {
    expect(parseFlexibleDate("2024-02-30").dateType).toBe("TBD");
  });

  it("parses 'Month Year' (no day) as a one-month WINDOW", () => {
    const result = parseFlexibleDate("December 1993");
    expect(result.dateType).toBe("WINDOW");
    if (result.dateType === "WINDOW") {
      expect(result.windowGranularity).toBe("MONTH");
      expect(result.windowStart.getUTCMonth()).toBe(11);
      expect(result.windowStart.getUTCDate()).toBe(1);
      expect(result.windowEnd.getUTCMonth()).toBe(11);
      expect(result.windowEnd.getUTCDate()).toBe(31);
    }
  });

  it("parses a bare 4-digit year as a whole-year WINDOW", () => {
    const result = parseFlexibleDate("1997");
    expect(result.dateType).toBe("WINDOW");
    if (result.dateType === "WINDOW") {
      expect(result.windowGranularity).toBe("YEAR");
      expect(result.windowStart.getUTCFullYear()).toBe(1997);
      expect(result.windowStart.getUTCMonth()).toBe(0);
      expect(result.windowStart.getUTCDate()).toBe(1);
      expect(result.windowEnd.getUTCFullYear()).toBe(1997);
      expect(result.windowEnd.getUTCMonth()).toBe(11);
      expect(result.windowEnd.getUTCDate()).toBe(31);
    }
  });

  it("falls back to TBD for unrecognized text", () => {
    expect(parseFlexibleDate("TBA").dateType).toBe("TBD");
    expect(parseFlexibleDate("").dateType).toBe("TBD");
    expect(parseFlexibleDate("Coming soon").dateType).toBe("TBD");
  });

  it("falls back to TBD for an invalid calendar date", () => {
    expect(parseFlexibleDate("February 30, 2024").dateType).toBe("TBD");
  });
});

describe("parseDaySpanText", () => {
  const range = (start: string, end: string) => ({ kind: "RANGE", start: new Date(start), end: new Date(end) });

  it("reads a span within a month, spaced or not", () => {
    expect(parseDaySpanText("June 11 - 17, 2027")).toEqual(range("2027-06-11", "2027-06-17"));
    expect(parseDaySpanText("April 23-29, 2027")).toEqual(range("2027-04-23", "2027-04-29"));
  });

  it("reads one across months, and one across the year end, where the year is the last day's", () => {
    expect(parseDaySpanText("April 30 - May 6, 2027")).toEqual(range("2027-04-30", "2027-05-06"));
    expect(parseDaySpanText("December 29 - January 4, 2027")).toEqual(range("2026-12-29", "2027-01-04"));
  });

  it("reads anything else as the ordinary parser does", () => {
    expect(parseDaySpanText("June 11, 2027")).toEqual({ kind: "EXACT", date: new Date("2027-06-11") });
    expect(parseDaySpanText("TBA")).toEqual({ kind: "TBD" });
  });
});
