import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkRateLimit, RateLimitError } from "@/lib/rateLimit";

describe("checkRateLimit", () => {
  it("allows calls up to the max within the window", () => {
    const key = `test-${crypto.randomUUID()}`;
    for (let i = 0; i < 3; i++) {
      expect(() => checkRateLimit(key, { max: 3, windowMs: 60_000 })).not.toThrow();
    }
  });

  it("throws RateLimitError once the max is exceeded", () => {
    const key = `test-${crypto.randomUUID()}`;
    for (let i = 0; i < 3; i++) {
      checkRateLimit(key, { max: 3, windowMs: 60_000 });
    }
    expect(() => checkRateLimit(key, { max: 3, windowMs: 60_000 })).toThrow(RateLimitError);
  });

  it("tracks separate keys independently", () => {
    const keyA = `test-a-${crypto.randomUUID()}`;
    const keyB = `test-b-${crypto.randomUUID()}`;
    checkRateLimit(keyA, { max: 1, windowMs: 60_000 });
    expect(() => checkRateLimit(keyB, { max: 1, windowMs: 60_000 })).not.toThrow();
  });

  it("forgets the least recently used key past its cap instead of growing without bound", () => {
    const first = `cap-first-${crypto.randomUUID()}`;
    checkRateLimit(first, { max: 1, windowMs: 60_000 });
    expect(() => checkRateLimit(first, { max: 1, windowMs: 60_000 })).toThrow(RateLimitError);

    // Flood with distinct keys, as an attacker rotating source addresses would.
    for (let i = 0; i < 10_001; i++) checkRateLimit(`cap-flood-${i}-${first}`, { max: 1, windowMs: 60_000 });

    // `first` was evicted, so it gets a fresh window -- bounded memory, and fails open for that one key only.
    expect(() => checkRateLimit(first, { max: 1, windowMs: 60_000 })).not.toThrow();
  });

  it("keeps a recently used key through a flood", () => {
    const hot = `cap-hot-${crypto.randomUUID()}`;
    checkRateLimit(hot, { max: 2, windowMs: 60_000 });
    for (let i = 0; i < 9_000; i++) checkRateLimit(`cap-a-${i}-${hot}`, { max: 1, windowMs: 60_000 });
    checkRateLimit(hot, { max: 2, windowMs: 60_000 }); // touched again: now most recent
    for (let i = 0; i < 9_000; i++) checkRateLimit(`cap-b-${i}-${hot}`, { max: 1, windowMs: 60_000 });
    expect(() => checkRateLimit(hot, { max: 2, windowMs: 60_000 })).toThrow(RateLimitError);
  });

  describe("once the window has passed", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("rejects a second call within the window, then allows one after it elapses", () => {
      const key = `test-${crypto.randomUUID()}`;
      checkRateLimit(key, { max: 1, windowMs: 1000 });

      expect(() => checkRateLimit(key, { max: 1, windowMs: 1000 })).toThrow(RateLimitError);

      vi.advanceTimersByTime(1001);

      expect(() => checkRateLimit(key, { max: 1, windowMs: 1000 })).not.toThrow();
    });
  });
});
