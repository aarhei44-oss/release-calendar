import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToReadableStream } from "react-dom/server";

vi.mock("next-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next-auth")>();
  return { ...actual, getServerSession: vi.fn() };
});

// redirect() really throws NEXT_REDIRECT; a recognisable stand-in lets the
// tests assert where each call was sent.
vi.mock("next/navigation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/navigation")>();
  return {
    ...actual,
    redirect: vi.fn((url: string) => {
      throw new Error(`REDIRECT:${url}`);
    }),
  };
});

const createCheckout = vi.fn();
const createPortal = vi.fn();
vi.mock("@/lib/stripe", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/stripe")>();
  return {
    ...actual,
    getStripeClient: () => ({
      checkout: { sessions: { create: createCheckout } },
      billingPortal: { sessions: { create: createPortal } },
    }),
  };
});

import { getServerSession } from "next-auth";
import { createCheckoutSession, createPortalSession } from "@/app/premium/actions";
import PremiumPage from "@/app/premium/page";

const RATE_LIMITED = "REDIRECT:/premium?billing=rate-limited";
const CHECKOUT_URL = "https://checkout.stripe.test/session";
const PORTAL_URL = "https://billing.stripe.test/session";

const ENV_KEYS = ["PREMIUM_CHECKOUT_OPEN", "STRIPE_SECRET_KEY", "STRIPE_PRICE_MONTHLY", "STRIPE_PRICE_ANNUAL"] as const;
const saved: Record<string, string | undefined> = {};

// The limiter lives at module scope in actions.ts and can't be exported from a
// "use server" file, so each test uses its own user ids to start from zero.
function newUserId() {
  return `user-${crypto.randomUUID()}`;
}

function signInAs(id: string, extra: Record<string, unknown> = {}) {
  vi.mocked(getServerSession).mockResolvedValue({
    user: { id, role: "USER", active: true, email: `${id}@example.com`, stripeCustomerId: "cus_test", ...extra },
    expires: new Date(Date.now() + 60 * 60_000).toISOString(),
  } as never);
}

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  process.env.PREMIUM_CHECKOUT_OPEN = "true";
  process.env.STRIPE_SECRET_KEY = "sk_test_dummy";
  process.env.STRIPE_PRICE_MONTHLY = "price_monthly_test";
  process.env.STRIPE_PRICE_ANNUAL = "price_annual_test";
  createCheckout.mockReset().mockResolvedValue({ url: CHECKOUT_URL });
  createPortal.mockReset().mockResolvedValue({ url: PORTAL_URL });
});

afterEach(() => {
  vi.useRealTimers();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe("billing action rate limit", () => {
  it("lets 5 checkout calls a minute through, then redirects back instead of calling Stripe", async () => {
    signInAs(newUserId());
    for (let i = 0; i < 5; i++) {
      await expect(createCheckoutSession(i % 2 ? "annual" : "monthly")).rejects.toThrow(`REDIRECT:${CHECKOUT_URL}`);
    }
    expect(createCheckout).toHaveBeenCalledTimes(5);

    await expect(createCheckoutSession("monthly")).rejects.toThrow(RATE_LIMITED);
    expect(createCheckout).toHaveBeenCalledTimes(5);
  });

  it("limits the portal action the same way", async () => {
    signInAs(newUserId());
    for (let i = 0; i < 5; i++) {
      await expect(createPortalSession()).rejects.toThrow(`REDIRECT:${PORTAL_URL}`);
    }
    await expect(createPortalSession()).rejects.toThrow(RATE_LIMITED);
    expect(createPortal).toHaveBeenCalledTimes(5);
  });

  it("shares one budget between checkout and portal", async () => {
    signInAs(newUserId());
    for (let i = 0; i < 3; i++) await expect(createCheckoutSession("monthly")).rejects.toThrow(CHECKOUT_URL);
    for (let i = 0; i < 2; i++) await expect(createPortalSession()).rejects.toThrow(PORTAL_URL);

    await expect(createPortalSession()).rejects.toThrow(RATE_LIMITED);
    await expect(createCheckoutSession("annual")).rejects.toThrow(RATE_LIMITED);
  });

  it("keys on the session's user id, so another user is unaffected", async () => {
    const limited = newUserId();
    signInAs(limited);
    for (let i = 0; i < 5; i++) await expect(createCheckoutSession("monthly")).rejects.toThrow(CHECKOUT_URL);
    await expect(createCheckoutSession("monthly")).rejects.toThrow(RATE_LIMITED);

    signInAs(newUserId());
    await expect(createCheckoutSession("monthly")).rejects.toThrow(CHECKOUT_URL);
    await expect(createPortalSession()).rejects.toThrow(PORTAL_URL);

    // Same email, different id: still a different budget -- only the id counts.
    signInAs(newUserId(), { email: `${limited}@example.com` });
    await expect(createCheckoutSession("monthly")).rejects.toThrow(CHECKOUT_URL);

    // And the limited user really is still limited.
    signInAs(limited);
    await expect(createPortalSession()).rejects.toThrow(RATE_LIMITED);
  });

  it("doesn't spend budget on calls the cheap guards stop before Stripe", async () => {
    const id = newUserId();

    delete process.env.PREMIUM_CHECKOUT_OPEN;
    signInAs(id);
    for (let i = 0; i < 10; i++) await expect(createCheckoutSession("monthly")).rejects.toThrow("isn't open yet");

    signInAs(id, { stripeCustomerId: null });
    for (let i = 0; i < 10; i++) await expect(createPortalSession()).rejects.toThrow("No Stripe subscription");

    process.env.PREMIUM_CHECKOUT_OPEN = "true";
    signInAs(id);
    for (let i = 0; i < 5; i++) await expect(createCheckoutSession("monthly")).rejects.toThrow(CHECKOUT_URL);
    expect(createCheckout).toHaveBeenCalledTimes(5);
  });

  it("never counts a signed-out caller", async () => {
    vi.mocked(getServerSession).mockResolvedValue(null as never);
    await expect(createCheckoutSession("monthly")).rejects.toThrow("Authentication required");
    await expect(createPortalSession()).rejects.toThrow("Authentication required");
    expect(createCheckout).not.toHaveBeenCalled();
    expect(createPortal).not.toHaveBeenCalled();
  });

  it("caps an account at 20 an hour even when it stays under 5 a minute", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    signInAs(newUserId());

    for (let minute = 0; minute < 4; minute++) {
      for (let i = 0; i < 5; i++) await expect(createCheckoutSession("monthly")).rejects.toThrow(CHECKOUT_URL);
      vi.advanceTimersByTime(61_000);
    }
    expect(createCheckout).toHaveBeenCalledTimes(20);

    // Fresh minute window, but the hour is used up.
    await expect(createCheckoutSession("monthly")).rejects.toThrow(RATE_LIMITED);

    // Once the oldest calls leave the hour window, the account can go again.
    vi.advanceTimersByTime(60 * 60_000);
    await expect(createCheckoutSession("monthly")).rejects.toThrow(CHECKOUT_URL);
    expect(createCheckout).toHaveBeenCalledTimes(21);
  });

  it("still surfaces non-rate-limit Stripe failures as errors, not the rate-limit redirect", async () => {
    signInAs(newUserId());
    createCheckout.mockRejectedValueOnce(new Error("stripe is down"));
    await expect(createCheckoutSession("monthly")).rejects.toThrow("stripe is down");
  });
});

describe("/premium rate-limited banner", () => {
  async function render(searchParams: Record<string, string>) {
    const page = await PremiumPage({ searchParams: Promise.resolve(searchParams) });
    // Streaming render: the page has async children that suspend, which the
    // synchronous renderToStaticMarkup refuses.
    const stream = await renderToReadableStream(page);
    await stream.allReady;
    return new Response(stream).text();
  }

  it("shows a friendly banner to a signed-in user sent back with ?billing=rate-limited", async () => {
    signInAs(newUserId());
    expect(await render({ billing: "rate-limited" })).toContain("Too many billing requests");
  });

  it("shows nothing without the flag, or to a signed-out visitor", async () => {
    signInAs(newUserId());
    expect(await render({})).not.toContain("Too many billing requests");

    vi.mocked(getServerSession).mockResolvedValue(null as never);
    expect(await render({ billing: "rate-limited" })).not.toContain("Too many billing requests");
  });
});
