export class RateLimitError extends Error {
  constructor(message = "Too many requests -- please slow down.") {
    super(message);
    this.name = "RateLimitError";
  }
}

/**
 * Upper bound on distinct keys held. Keys are per-user for the server actions
 * but per-IP for public endpoints, and an attacker controls how many IPs they
 * present -- so without a cap this map is a memory-growth vector on a 1GB box.
 * Past the cap the least-recently-used key is forgotten, which at worst gives
 * that one caller a fresh window: the failure is bounded and fails open for one
 * key, never closed for everyone.
 */
const MAX_KEYS = 10_000;

const buckets = new Map<string, number[]>();

/**
 * Basic in-memory sliding-window rate limiter (single-instance self-hosted
 * deployment per technical-spec.md; no shared store needed).
 */
export function checkRateLimit(key: string, opts: { max: number; windowMs: number }) {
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

  while (buckets.size > MAX_KEYS) {
    const oldest = buckets.keys().next().value;
    if (oldest === undefined) break;
    buckets.delete(oldest);
  }
}
