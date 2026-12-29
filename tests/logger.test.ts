import { afterEach, describe, expect, it, vi } from "vitest";
import { LOG_ERROR_MAX_CHARS, logEvent, truncateForLog, withActionLogging } from "@/lib/logger";

describe("logEvent", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes a single JSON line to stdout with a timestamp", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    logEvent({ action: "test.event", outcome: "success" });

    expect(spy).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(spy.mock.calls[0][0] as string);
    expect(parsed.action).toBe("test.event");
    expect(parsed.outcome).toBe("success");
    expect(typeof parsed.timestamp).toBe("string");
  });
});

describe("withActionLogging", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns the wrapped function's result and logs success", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const result = await withActionLogging("test.action", async () => 42);

    expect(result).toBe(42);
    const parsed = JSON.parse(spy.mock.calls[0][0] as string);
    expect(parsed.action).toBe("test.action");
    expect(parsed.outcome).toBe("success");
    expect(typeof parsed.durationMs).toBe("number");
  });

  it("re-throws the original error and logs the failure", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(
      withActionLogging("test.failingAction", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    const parsed = JSON.parse(spy.mock.calls[0][0] as string);
    expect(parsed.action).toBe("test.failingAction");
    expect(parsed.outcome).toBe("error");
    expect(parsed.error).toBe("boom");
  });

  it("caps a huge logged message but re-throws the original error untouched", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const huge = "x".repeat(LOG_ERROR_MAX_CHARS + 5_000);
    const original = new Error(huge);

    const caught = await withActionLogging("test.hugeError", async () => {
      throw original;
    }).catch((e: unknown) => e);

    expect(caught).toBe(original);
    expect((caught as Error).message).toBe(huge);

    const parsed = JSON.parse(spy.mock.calls[0][0] as string);
    expect(parsed.error).toBe(`${"x".repeat(LOG_ERROR_MAX_CHARS)}…[truncated 5000 chars]`);
  });

  it("caps a huge non-Error throw too", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(
      withActionLogging("test.hugeString", async () => {
        throw "y".repeat(LOG_ERROR_MAX_CHARS + 1);
      }),
    ).rejects.toBe("y".repeat(LOG_ERROR_MAX_CHARS + 1));

    const parsed = JSON.parse(spy.mock.calls[0][0] as string);
    expect(parsed.error).toBe(`${"y".repeat(LOG_ERROR_MAX_CHARS)}…[truncated 1 chars]`);
  });
});

describe("logEvent error capping", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("caps error and stack strings, leaves other fields and short values alone", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const long = "z".repeat(LOG_ERROR_MAX_CHARS + 10);
    logEvent({ action: "t", error: long, stack: long, other: long, short: "fine" });

    const parsed = JSON.parse(spy.mock.calls[0][0] as string);
    expect(parsed.error).toBe(`${"z".repeat(LOG_ERROR_MAX_CHARS)}…[truncated 10 chars]`);
    expect(parsed.stack).toBe(parsed.error);
    expect(parsed.other).toBe(long);
    expect(parsed.short).toBe("fine");
  });

  it("keeps a message exactly at the cap unchanged", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const atCap = "a".repeat(LOG_ERROR_MAX_CHARS);
    logEvent({ action: "t", error: atCap });
    expect(JSON.parse(spy.mock.calls[0][0] as string).error).toBe(atCap);
  });

  it("does not mutate the caller's fields object", () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const fields = { action: "t", error: "q".repeat(LOG_ERROR_MAX_CHARS + 1) };
    logEvent(fields);
    expect(fields.error.length).toBe(LOG_ERROR_MAX_CHARS + 1);
  });
});

describe("truncateForLog", () => {
  it("never splits a surrogate pair at the cut", () => {
    // "😀" is two UTF-16 units; place its high surrogate exactly at the cut.
    const text = "a".repeat(9) + "😀" + "b";
    const out = truncateForLog(text, 10);
    expect(out).toBe(`${"a".repeat(9)}…[truncated 3 chars]`);
  });
});
