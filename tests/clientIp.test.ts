import { describe, expect, it } from "vitest";
import { getClientIp, ipBucket } from "@/lib/clientIp";

const h = (init: Record<string, string>) => new Headers(init);

describe("getClientIp", () => {
  it("prefers X-Real-IP, which nginx overwrites with the real peer", () => {
    expect(getClientIp(h({ "x-real-ip": "203.0.113.7", "x-forwarded-for": "1.1.1.1, 2.2.2.2" }))).toBe("203.0.113.7");
  });

  it("ignores a client-forged first X-Forwarded-For entry and uses the one the proxy appended", () => {
    // Client sent "X-Forwarded-For: 9.9.9.9"; nginx's $proxy_add_x_forwarded_for appended the real peer.
    expect(getClientIp(h({ "x-forwarded-for": "9.9.9.9, 203.0.113.7" }))).toBe("203.0.113.7");
    expect(getClientIp(h({ "x-forwarded-for": "203.0.113.7" }))).toBe("203.0.113.7");
  });

  it("rejects values that are not IP addresses rather than keying a bucket on attacker text", () => {
    expect(getClientIp(h({ "x-real-ip": "not-an-ip" }))).toBe("unknown");
    expect(getClientIp(h({ "x-forwarded-for": "1.2.3.4, <script>" }))).toBe("unknown");
    expect(getClientIp(h({}))).toBe("unknown");
  });

  it("accepts IPv6", () => {
    expect(getClientIp(h({ "x-real-ip": "2001:db8::1" }))).toBe("2001:db8::1");
  });
});

describe("ipBucket", () => {
  it("leaves IPv4 alone and unwraps IPv4-mapped IPv6", () => {
    expect(ipBucket("203.0.113.7")).toBe("203.0.113.7");
    expect(ipBucket("::ffff:203.0.113.7")).toBe("203.0.113.7");
  });

  it("collapses every address in an IPv6 /64 to one bucket", () => {
    const a = ipBucket("2001:db8:aaaa:bbbb::1");
    expect(a).toBe(ipBucket("2001:db8:aaaa:bbbb:1234:5678:9abc:def0"));
    expect(a).toBe(ipBucket("2001:0DB8:aaaa:bbbb:0:0:0:2"));
    expect(a).not.toBe(ipBucket("2001:db8:aaaa:cccc::1"));
  });

  it("handles a leading :: and a loopback", () => {
    expect(ipBucket("::1")).toBe("0:0:0:0::/64");
    expect(ipBucket("::1")).toBe(ipBucket("::2"));
  });
});
