import type { NextConfig } from "next";

/**
 * Security headers sent on every response.
 *
 * Each one was checked against what this site actually does (AdSense, Google
 * sign-in, Stripe Checkout redirects, .ics feeds, the iCal clipboard button):
 *
 * - frame-ancestors / X-Frame-Options: nothing legitimately frames this site.
 *   AdSense ads are frames *inside* our pages, and Google sign-in and Stripe
 *   are full-page redirects, so blocking being framed costs nothing and stops
 *   clickjacking of /profile (account deletion) and /admin.
 * - nosniff: every route already declares its Content-Type.
 * - Referrer-Policy: the browser default, pinned so it can't drift.
 * - Permissions-Policy: denies device features the site never uses. It
 *   deliberately leaves out the ad-related features (browsing-topics,
 *   attribution-reporting, run-ad-auction, ...) that AdSense relies on, and
 *   clipboard-write, which the iCal "Copy" button uses.
 *
 * Deliberately NOT here:
 * - A full Content-Security-Policy: in Next 16 it needs a per-request nonce
 *   via Proxy, forcing dynamic rendering everywhere, and AdSense loads from a
 *   shifting set of Google domains, so a strict policy would keep breaking ads.
 * - COOP/COEP: COEP breaks AdSense; COOP can break ads that open windows.
 * - X-XSS-Protection: deprecated, and harmful in the old browsers that honour it.
 * - Strict-Transport-Security: set by nginx, which terminates TLS (see
 *   ENVIRONMENT.md), so it covers nginx's own responses too and never reaches
 *   plain-HTTP local dev.
 */
export const SECURITY_HEADERS = [
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(), usb=(), serial=(), bluetooth=(), payment=()",
  },
];

const nextConfig: NextConfig = {
  async headers() {
    return [{ source: "/:path*", headers: SECURITY_HEADERS }];
  },
};

export default nextConfig;
