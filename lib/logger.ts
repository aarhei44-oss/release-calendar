/**
 * One structured (JSON-lines) log entry per Server Action call and crawler
 * run, written to stdout for container log collection (technical-spec.md
 * §11). Kept deliberately simple -- no external logging dependency for a
 * single-instance self-hosted app.
 */

/**
 * Longest `error` / `stack` string a log line may carry. A normal error is
 * well under this; the cap exists because some errors are shaped by client
 * input -- zod 4 emits one issue per bad array element, so a hand-crafted
 * Server Action payload could otherwise turn into a multi-MB log line.
 * 4,000 keeps a long Prisma validation error (which echoes its query args)
 * or ~25 zod issues readable.
 */
export const LOG_ERROR_MAX_CHARS = 4_000;

/** Fields `logEvent` caps at LOG_ERROR_MAX_CHARS when they are strings. */
const CAPPED_FIELDS = ["error", "stack"] as const;

/**
 * Keeps the head of `text` (where zod and Prisma put the useful part) and
 * marks the cut visibly. Never splits a UTF-16 surrogate pair.
 */
export function truncateForLog(text: string, max = LOG_ERROR_MAX_CHARS): string {
  if (text.length <= max) return text;
  let end = max;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1; // high surrogate: don't orphan it
  return `${text.slice(0, end)}…[truncated ${text.length - end} chars]`;
}

/**
 * Writes one JSON line. String `error` and `stack` fields are capped with
 * truncateForLog, so every caller (actions, route handlers, background
 * passes) is protected from log amplification without each having to
 * remember. Only the logged copy is cut -- callers' errors are untouched.
 */
export function logEvent(fields: Record<string, unknown>) {
  const entry: Record<string, unknown> = { timestamp: new Date().toISOString(), ...fields };
  for (const key of CAPPED_FIELDS) {
    const value = entry[key];
    if (typeof value === "string") entry[key] = truncateForLog(value);
  }
  console.log(JSON.stringify(entry));
}

/**
 * Wraps a Server Action body: logs action name, duration, and outcome
 * (success/error) on every call, and includes the error message on
 * failure (capped by logEvent). Re-throws so callers see the original
 * error untouched.
 */
export async function withActionLogging<T>(action: string, fn: () => Promise<T>): Promise<T> {
  const start = Date.now();
  try {
    const result = await fn();
    logEvent({ action, durationMs: Date.now() - start, outcome: "success" });
    return result;
  } catch (error) {
    logEvent({
      action,
      durationMs: Date.now() - start,
      outcome: "error",
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
