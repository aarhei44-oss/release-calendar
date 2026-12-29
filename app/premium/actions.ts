"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import { requireUser } from "@/lib/authGuards";
import { getStripeClient, isCheckoutOpen, isManagedPaymentsEnabled, priceIdForPlan, type PremiumPlan } from "@/lib/stripe";
import { withActionLogging } from "@/lib/logger";
import { createRateLimiter, RateLimitError } from "@/lib/rateLimit";
import { getBillingState } from "@/data/billing/billingRepo";

// Module-private: "use server" files may only export async functions.
class AlreadySubscribedError extends Error {
  constructor() {
    super("This account already has a live Stripe subscription.");
    this.name = "AlreadySubscribedError";
  }
}

const planSchema = z.enum(["monthly", "annual"]);

function siteUrl(): string {
  return process.env.NEXTAUTH_URL ?? "http://localhost:3000";
}

// Every call below that gets past the cheap guards costs a live Stripe request
// (and, for checkout, leaves a Checkout Session object behind), so a signed-in
// account can't be allowed to loop them. Own key store (see createRateLimiter):
// keys are user ids, so the cap only bounds memory. Checkout and portal share
// one budget -- the point is bounding what one account spends on Stripe, and
// real users use one or the other. Generous enough that a real buyer
// double-clicking, going Back, or switching plans a few times never hits it.
// In-memory: resets on deploy/restart, fine for the single container we run.
const checkBillingLimit = createRateLimiter(5_000);
const BILLING_PER_MINUTE = { max: 5, windowMs: 60_000 };
const BILLING_PER_HOUR = { max: 20, windowMs: 60 * 60_000 };

/**
 * Call immediately before the Stripe request, after requireUser() (so the key
 * is a real user id, never client input) and after the guards that return
 * without reaching Stripe -- those cost nothing and shouldn't use up budget.
 * Minute first: a call it rejects never gets stamped into the hour window.
 */
function checkBillingRateLimit(userId: string) {
  checkBillingLimit(`${userId}:min`, BILLING_PER_MINUTE);
  checkBillingLimit(`${userId}:hr`, BILLING_PER_HOUR);
}

/**
 * Runs a billing action inside withActionLogging (a rate-limited call is still
 * logged as outcome:"error"), turning RateLimitError into a redirect back to
 * /premium with a banner instead of the generic production error page.
 * redirect() throws NEXT_REDIRECT, so it must run outside withActionLogging's
 * try/catch -- otherwise every redirect gets caught and logged as an error.
 */
async function runBillingAction(action: string, fn: () => Promise<string>): Promise<never> {
  let url: string;
  try {
    url = await withActionLogging(action, fn);
  } catch (error) {
    if (error instanceof RateLimitError) redirect("/premium?billing=rate-limited");
    if (error instanceof AlreadySubscribedError) redirect("/premium?billing=already-subscribed");
    throw error;
  }
  redirect(url);
}

export async function createCheckoutSession(plan: PremiumPlan) {
  await runBillingAction("premium.createCheckoutSession", async () => {
    const user = await requireUser();
    const parsedPlan = planSchema.parse(plan);

    // Server-side, so a stale page or a hand-crafted action call can't open
    // a checkout while the launch switch is off (see isCheckoutOpen).
    if (!isCheckoutOpen()) {
      throw new Error("Premium checkout isn't open yet.");
    }

    const stripe = getStripeClient();
    if (!stripe) {
      throw new Error("Checkout isn't configured yet -- STRIPE_SECRET_KEY is unset.");
    }

    const priceId = priceIdForPlan(parsedPlan);
    if (!priceId) {
      throw new Error(`Checkout isn't configured yet -- no Stripe price set for the ${parsedPlan} plan.`);
    }

    // A second checkout would create a second subscription and double-bill.
    // Checked against live Stripe state, not isPremium: an admin-override user
    // with nothing to charge may pay (the webhook's clearOverride then hands
    // control back to billing), while a past_due/unpaid subscriber is not
    // Premium but must fix the existing subscription instead. Before the rate
    // limit, like the other guards that never reach Stripe.
    if ((await getBillingState(user.id)).hasLiveSubscription) {
      throw new AlreadySubscribedError();
    }

    checkBillingRateLimit(user.id);

    // No customer pre-creation: Checkout creates the Stripe Customer itself
    // during the session (customer_email) unless we already have one from a
    // prior subscription, in which case reuse it. The resulting customer id
    // is persisted from the webhook (checkout.session.completed), not here.
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      ...(user.stripeCustomerId ? { customer: user.stripeCustomerId } : { customer_email: user.email ?? undefined }),
      client_reference_id: user.id,
      line_items: [{ price: priceId, quantity: 1 }],
      // Spread because the installed SDK's Checkout types predate this
      // parameter; Stripe accepts it on 2025-03-31.basil and later.
      ...(isManagedPaymentsEnabled() ? { managed_payments: { enabled: true } } : {}),
      success_url: `${siteUrl()}/premium?checkout=success`,
      cancel_url: `${siteUrl()}/premium?checkout=cancelled`,
    });

    if (!session.url) {
      throw new Error("Stripe did not return a Checkout URL.");
    }

    return session.url;
  });
}

export async function createPortalSession() {
  await runBillingAction("premium.createPortalSession", async () => {
    const user = await requireUser();

    const stripe = getStripeClient();
    if (!stripe) {
      throw new Error("Billing isn't configured yet -- STRIPE_SECRET_KEY is unset.");
    }
    if (!user.stripeCustomerId) {
      throw new Error("No Stripe subscription found for this account yet.");
    }

    checkBillingRateLimit(user.id);

    const session = await stripe.billingPortal.sessions.create({
      customer: user.stripeCustomerId,
      return_url: `${siteUrl()}/premium`,
    });

    return session.url;
  });
}
