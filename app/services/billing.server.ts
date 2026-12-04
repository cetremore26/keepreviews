import type { AdminApiContext } from "@shopify/shopify-app-remix/server";
import { PRO_BILLING_PLAN } from "../shopify.server";
import type { authenticate } from "../shopify.server";
import { setShopPlan } from "../models/shop.server";

// Derived from our concrete `authenticate.admin` (not the library's generic
// AdminContext type) so the plan name we configured in shopify.server.ts is
// recognized as a valid key instead of widening to `never`.
export type Billing = Awaited<ReturnType<typeof authenticate.admin>>["billing"];

/**
 * Shopify's Billing API is the source of truth for whether a shop is
 * actually paying. We still cache the result on the Shop row because the
 * storefront widget (app proxy, unauthenticated visitor traffic) cannot
 * afford an Admin API round trip on every page view. This function is the
 * only place that writes to that cache, and it is called:
 *  - on every embedded admin page load (self-healing against missed
 *    webhooks), and
 *  - from the app_subscriptions/update webhook (fast path).
 *
 * Downgrading here changes `Shop.plan` and, on a real PRO to FREE transition,
 * marks the shop's copied photos keepVisible (see setShopPlan). It must never
 * delete or hide a review.
 */
export async function syncShopPlanFromShopify(
  domain: string,
  billing: Billing,
) {
  // isTest here is a filter, not an environment switch: shopify-api's
  // billing.check() only counts subscriptions where `isTest || !sub.test`.
  // Shopify silently creates test-flagged subscriptions for some shops
  // (e.g. Shopify's own app-review store) even when we request a real
  // charge — passing `false` here would make an approved, active
  // subscription invisible and flip the shop straight back to Free right
  // after approval. Whether a subscription is test or real only affects
  // billing bookkeeping, not whether the merchant should see Pro.
  const check = await billing.check({
    plans: [PRO_BILLING_PLAN],
    isTest: true,
  });

  if (check.hasActivePayment) {
    const subscription = check.appSubscriptions[0];
    return setShopPlan(domain, "PRO", {
      subscriptionId: subscription?.id ?? null,
      subscriptionStatus: "ACTIVE",
    });
  }

  return setShopPlan(domain, "FREE", {
    subscriptionId: null,
    subscriptionStatus: null,
  });
}

export async function requestProSubscription(billing: Billing, shop: string) {
  // Billing approval is a top-level redirect that leaves the embedded
  // iframe. Returning to the raw app URL lands the browser on a bare
  // top-level request with no shop/host context, which shopify-app-remix
  // can't resolve to a session — it falls back to the manual /auth/login
  // domain form. Returning through admin.shopify.com re-enters the
  // embedded app with that context intact. See Shopify's billing.request
  // docs, "Using a custom return URL".
  const storeHandle = shop.replace(/\.myshopify\.com$/, "");
  return billing.request({
    plan: PRO_BILLING_PLAN,
    isTest: process.env.NODE_ENV !== "production",
    returnUrl: `https://admin.shopify.com/store/${storeHandle}/apps/${process.env.SHOPIFY_API_KEY}/app/pricing`,
  });
}

export async function cancelProSubscription(
  billing: Billing,
  subscriptionId: string,
) {
  return billing.cancel({
    subscriptionId,
    isTest: process.env.NODE_ENV !== "production",
    prorate: true,
  });
}

/**
 * Shopify's shop-level GraphQL Admin API status values for an
 * AppSubscription, as sent in the app_subscriptions/update webhook payload.
 */
export type ShopifySubscriptionStatus =
  | "ACTIVE"
  | "CANCELLED"
  | "DECLINED"
  | "EXPIRED"
  | "FROZEN"
  | "PENDING";

export function planForSubscriptionStatus(
  status: ShopifySubscriptionStatus,
): "FREE" | "PRO" {
  return status === "ACTIVE" ? "PRO" : "FREE";
}

export { PRO_BILLING_PLAN };
export type { AdminApiContext };
