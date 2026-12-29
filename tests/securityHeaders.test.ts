import { describe, expect, it } from "vitest";
import nextConfig, { SECURITY_HEADERS } from "../next.config";

describe("security headers", () => {
  it("applies the security headers to every path", async () => {
    const rules = await nextConfig.headers!();
    const catchAll = rules.find((rule) => rule.source === "/:path*");
    expect(catchAll?.headers).toEqual(SECURITY_HEADERS);
  });

  it("blocks framing, both the modern and the legacy way", () => {
    const byKey = Object.fromEntries(SECURITY_HEADERS.map((h) => [h.key, h.value]));
    expect(byKey["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
    expect(byKey["X-Frame-Options"]).toBe("DENY");
    expect(byKey["X-Content-Type-Options"]).toBe("nosniff");
    expect(byKey["Referrer-Policy"]).toBe("strict-origin-when-cross-origin");
  });

  it("does not restrict features that AdSense or the clipboard button depend on", () => {
    const policy = SECURITY_HEADERS.find((h) => h.key === "Permissions-Policy")!.value;
    for (const feature of ["browsing-topics", "attribution-reporting", "run-ad-auction", "join-ad-interest-group", "clipboard-write"]) {
      expect(policy).not.toContain(feature);
    }
  });

  it("does not advertise the framework with X-Powered-By", () => {
    expect(nextConfig.poweredByHeader).toBe(false);
  });

  it("leaves HSTS to nginx and sends no full CSP that would break AdSense", () => {
    const keys = SECURITY_HEADERS.map((h) => h.key);
    expect(keys).not.toContain("Strict-Transport-Security");
    const csp = SECURITY_HEADERS.find((h) => h.key === "Content-Security-Policy")!.value;
    expect(csp).not.toMatch(/script-src|default-src/);
  });
});
