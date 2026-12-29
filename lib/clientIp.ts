import { isIP } from "node:net";

/**
 * The visitor's IP, for rate limiting and the daily visitor hash -- never stored.
 *
 * Trust model: the app sits behind exactly one proxy (nginx), which sets
 *   X-Real-IP        $remote_addr                    (overwrites anything the client sent)
 *   X-Forwarded-For  $proxy_add_x_forwarded_for      (APPENDS to anything the client sent)
 * so X-Real-IP is the proxy's own observation, and the LAST X-Forwarded-For
 * entry is the one nginx appended. The FIRST entry is whatever the client
 * claimed and must never be used: sending `X-Forwarded-For: <anything>` would
 * let a visitor pick their own identity and walk straight around a per-IP limit.
 *
 * All of this holds only while nothing but nginx can reach the app. The registry
 * compose file therefore publishes port 3000 on 127.0.0.1 only; if the port is
 * ever exposed again, these headers become attacker-controlled.
 */
export function getClientIp(headers: Pick<Headers, "get">): string {
  const real = headers.get("x-real-ip")?.trim();
  if (real && isIP(real)) return real;

  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) {
    const last = forwarded.split(",").pop()?.trim();
    if (last && isIP(last)) return last;
  }
  return "unknown";
}

/**
 * Collapses an address to the unit a rate limit should count. IPv4 is itself;
 * IPv6 is its /64, because one subscriber is normally handed a whole /64 and
 * could otherwise rotate through 2^64 addresses to get a fresh bucket each time.
 */
export function ipBucket(ip: string): string {
  if (isIP(ip) === 4) return ip;
  if (isIP(ip) !== 6) return ip;

  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1];

  // Expand "::" so the first four groups can be read positionally.
  const [head, tail] = ip.split("::");
  const headGroups = head ? head.split(":") : [];
  const tailGroups = tail !== undefined && tail ? tail.split(":") : [];
  const fill = tail === undefined ? [] : Array(Math.max(0, 8 - headGroups.length - tailGroups.length)).fill("0");
  const groups = [...headGroups, ...fill, ...tailGroups].map((g) => g.toLowerCase().replace(/^0+(?=.)/, ""));
  return `${groups.slice(0, 4).join(":")}::/64`;
}
