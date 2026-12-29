export class RateLimitError extends Error {
  constructor(message = "Too many requests -- please slow down.") {
    super(message);
    this.name = "RateLimitError";
  }
}

export type RateLimitOptions = { max: number; windowMs: number };

/**
 * Basic in-memory sliding-window rate limiter (single-instance self-hosted
 * deployment per technical-spec.md; no shared store needed).
 *
 * Each limiter owns its own key store, so a flood against one endpoint cannot
 * push another endpoint's callers out of memory. That matters for public,
 * per-IP endpoints (the analytics beacon): without isolation their keys would
 * evict the per-user comment limit, letting a tracking flood quietly weaken
 * protection elsewhere on the site.
 *
 * `maxKeys` bounds memory. Keys can be attacker-chosen (one per source address),
 * so past the cap the least-recently-used key is forgotten -- at worst that one
 * caller gets a fresh window: bounded, and never closed for everyone.
 */
export function createRateLimiter(maxKeys = 10_000) {
  const buckets = new Map<string, number[]>();

  return function check(key: string, opts: RateLimitOptions) {
    const now = Date.now();
    const timestamps = (buckets.get(key) ?? []).filter((t) => now - t < opts.windowMs);

    if (timestamps.length >= opts.max) {
      throw new RateLimitError();
    }

    timestamps.push(now);
    // Delete-then-set moves the key to the end of the Map's insertion order, so
    // the front of the Map is always the least recently used.
    buckets.delete(key);
    buckets.set(key, timestamps);

    while (buckets.size > maxKeys) {
      const oldest = buckets.keys().next().value;
      if (oldest === undefined) break;
      buckets.delete(oldest);
    }
  };
}

/** The shared limiter for per-user server actions. Public endpoints should create their own. */
export const checkRateLimit = createRateLimiter();
