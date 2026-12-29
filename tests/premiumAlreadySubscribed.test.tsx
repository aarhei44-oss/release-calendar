import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToReadableStream } from "react-dom/server";

vi.mock("next-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next-auth")>();
  return { ...actual, getServerSession: vi.fn() };
});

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
vi.mock("@/lib/stripe", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/stripe")>();
  return {
    ...actual,
    getStripeClient: () => ({
      checkout: { sessions: { create: createCheckout } },
      billingPortal: { sessions: { create: vi.fn() } },
    }),
  };
});

import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import { getBillingState } from "@/data/billing/billingRepo";
import { createCheckoutSession } from "@/app/premium/actions";
import PremiumPage from "@/app/premium/page";

const ALREADY = "REDIRECT:/premium?billing=already-subscribed";
const CHECKOUT_URL = "https://checkout.stripe.test/session";
const ENV_KEYS = ["PREMIUM_CHECKOUT_OPEN", "STRIPE_SECRET_KEY", "STRIPE_PRICE_MONTHLY", "STRIPE_PRICE_ANNUAL"] as const;
const saved: Record<string, string | undefined> = {};
const createdIds: string[] = [];
let counter = 0;

type UserData = {
  isPremium?: boolean;
  premiumOverride?: boolean;
  stripeCustomerId?: string | null;
  stripeSubscriptionId?: string | null;
  stripeSubscriptionStatus?: string | null;
};

async function makeUser(data: UserData = {}) {
  counter += 1;
  const tag = `${Date.now()}-${counter}`;
  const user = await prisma.user.create({
    data: {
      email: `already-sub-${tag}@example.com`,
      ...data,
      // Unique columns: give each user its own ids when the test sets them.
      stripeCustomerId: data.stripeCustomerId === undefined ? null : data.stripeCustomerId && `${data.stripeCustomerId}_${tag}`,
      stripeSubscriptionId:
        data.stripeSubscriptionId === undefined ? null : data.stripeSubscriptionId && `${data.stripeSubscriptionId}_${tag}`,
    },
  });
  createdIds.push(user.id);
  return user;
}

function signInAs(user: Awaited<ReturnType<typeof makeUser>>) {
  vi.mocked(getServerSession).mockResolvedValue({
    user: {
      id: user.id,
      role: "USER",
      active: true,
      email: user.email,
      isPremium: user.isPremium,
      stripeCustomerId: user.stripeCustomerId,
      premiumCurrentPeriodEnd: null,
    },
    expires: new Date(Date.now() + 60 * 60_000).toISOString(),
  } as never);
}

async function render(searchParams: Record<string, string> = {}) {
  const page = await PremiumPage({ searchParams: Promise.resolve(searchParams) });
  const stream = await renderToReadableStream(page);
  await stream.allReady;
  return new Response(stream).text();
}

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  process.env.PREMIUM_CHECKOUT_OPEN = "true";
  process.env.STRIPE_SECRET_KEY = "sk_test_dummy";
  process.env.STRIPE_PRICE_MONTHLY = "price_monthly_test";
  process.env.STRIPE_PRICE_ANNUAL = "price_annual_test";
  createCheckout.mockReset().mockResolvedValue({ url: CHECKOUT_URL });
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

afterAll(async () => {
  await prisma.user.deleteMany({ where: { id: { in: createdIds } } });
});

describe("getBillingState", () => {
  it("treats every non-ended status with a stored subscription id as live", async () => {
    for (const status of ["active", "trialing", "past_due", "unpaid", "incomplete", "paused", null]) {
      const user = await makeUser({ stripeSubscriptionId: "sub", stripeSubscriptionStatus: status });
      expect((await getBillingState(user.id)).hasLiveSubscription, String(status)).toBe(true);
    }
  });

  it("treats ended statuses, or no subscription id, as not live", async () => {
    for (const status of ["canceled", "incomplete_expired"]) {
      const user = await makeUser({ stripeSubscriptionId: "sub", stripeSubscriptionStatus: status });
      expect((await getBillingState(user.id)).hasLiveSubscription).toBe(false);
    }
    // clearSubscription's shape: id nulled, status "canceled".
    const cleared = await makeUser({ stripeSubscriptionStatus: "canceled" });
    expect((await getBillingState(cleared.id)).hasLiveSubscription).toBe(false);
    expect(await getBillingState("no-such-user")).toEqual({ premiumOverride: false, hasLiveSubscription: false });
  });
});

describe("createCheckoutSession refuses a second subscription", () => {
  it("redirects an active subscriber back with a banner flag and never calls Stripe", async () => {
    signInAs(
      await makeUser({ isPremium: true, stripeCustomerId: "cus", stripeSubscriptionId: "sub", stripeSubscriptionStatus: "active" }),
    );
    await expect(createCheckoutSession("monthly")).rejects.toThrow(ALREADY);
    expect(createCheckout).not.toHaveBeenCalled();
  });

  it("refuses a past_due subscriber too, even though they aren't Premium", async () => {
    signInAs(
      await makeUser({ isPremium: false, stripeCustomerId: "cus", stripeSubscriptionId: "sub", stripeSubscriptionStatus: "past_due" }),
    );
    await expect(createCheckoutSession("annual")).rejects.toThrow(ALREADY);
    expect(createCheckout).not.toHaveBeenCalled();
  });

  it("lets an admin-override user with no subscription check out", async () => {
    signInAs(await makeUser({ isPremium: true, premiumOverride: true }));
    await expect(createCheckoutSession("monthly")).rejects.toThrow(`REDIRECT:${CHECKOUT_URL}`);
    expect(createCheckout).toHaveBeenCalledTimes(1);
  });

  it("lets a former subscriber whose subscription was cancelled resubscribe", async () => {
    signInAs(await makeUser({ stripeCustomerId: "cus", stripeSubscriptionStatus: "canceled" }));
    await expect(createCheckoutSession("monthly")).rejects.toThrow(`REDIRECT:${CHECKOUT_URL}`);
    expect(createCheckout).toHaveBeenCalledTimes(1);
  });

  it("does not spend rate-limit budget on refused calls", async () => {
    const user = await makeUser({ stripeCustomerId: "cus", stripeSubscriptionId: "sub", stripeSubscriptionStatus: "active" });
    signInAs(user);
    for (let i = 0; i < 10; i++) await expect(createCheckoutSession("monthly")).rejects.toThrow(ALREADY);

    // Subscription ends; the 5/min budget must still be untouched.
    await prisma.user.update({ where: { id: user.id }, data: { stripeSubscriptionId: null, stripeSubscriptionStatus: "canceled" } });
    for (let i = 0; i < 5; i++) await expect(createCheckoutSession("monthly")).rejects.toThrow(CHECKOUT_URL);
    expect(createCheckout).toHaveBeenCalledTimes(5);
  });

  it("still checks the launch switch first", async () => {
    delete process.env.PREMIUM_CHECKOUT_OPEN;
    signInAs(await makeUser({ stripeSubscriptionId: "sub", stripeSubscriptionStatus: "active" }));
    await expect(createCheckoutSession("monthly")).rejects.toThrow("isn't open yet");
  });
});

describe("/premium billing panel", () => {
  it("shows the already-subscribed banner with a Manage button", async () => {
    signInAs(await makeUser({ isPremium: true, stripeCustomerId: "cus", stripeSubscriptionId: "sub", stripeSubscriptionStatus: "active" }));
    const html = await render({ billing: "already-subscribed" });
    expect(html).toContain("You already have a subscription");
    expect(html).toContain("Manage subscription");
  });

  it("offers Subscribe buttons to an admin-override user with no subscription", async () => {
    signInAs(await makeUser({ isPremium: true, premiumOverride: true }));
    const html = await render();
    expect(html).toContain("You&#x27;re on Premium");
    expect(html).toContain("granted by Release Watcher");
    expect(html).toContain("Subscribe monthly");
    expect(html).not.toContain("contact support if you");
  });

  it("does not offer Subscribe to an override user who also has a live subscription", async () => {
    signInAs(
      await makeUser({
        isPremium: true,
        premiumOverride: true,
        stripeCustomerId: "cus",
        stripeSubscriptionId: "sub",
        stripeSubscriptionStatus: "active",
      }),
    );
    const html = await render();
    expect(html).not.toContain("Subscribe monthly");
    expect(html).toContain("Manage subscription");
  });

  it("does not offer Subscribe to a paying subscriber", async () => {
    signInAs(await makeUser({ isPremium: true, stripeCustomerId: "cus", stripeSubscriptionId: "sub", stripeSubscriptionStatus: "active" }));
    expect(await render()).not.toContain("Subscribe monthly");
  });

  it("sends a past_due subscriber to Manage subscription instead of Subscribe", async () => {
    signInAs(await makeUser({ isPremium: false, stripeCustomerId: "cus", stripeSubscriptionId: "sub", stripeSubscriptionStatus: "past_due" }));
    const html = await render();
    expect(html).toContain("Your subscription needs attention");
    expect(html).toContain("Manage subscription");
    expect(html).not.toContain("Subscribe monthly");
  });

  it("still shows Subscribe to a plain free user", async () => {
    signInAs(await makeUser());
    expect(await render()).toContain("Subscribe monthly");
  });
});
