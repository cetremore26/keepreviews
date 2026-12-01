import db from "../db.server";
import type { Plan, SubscriptionStatus } from "@prisma/client";

/**
 * Every request path that needs shop-level state (admin routes, webhooks,
 * the storefront app proxy) goes through this file. There is exactly one
 * way to read or change a shop's plan so the "never hide/delete reviews"
 * guarantee can't be bypassed by a code path that forgets the rule.
 */

export async function getOrCreateShop(domain: string) {
  const existing = await db.shop.findUnique({ where: { domain } });
  if (existing) return existing;

  return db.shop.create({ data: { domain } });
}

export async function getShopByDomain(domain: string) {
  return db.shop.findUnique({ where: { domain } });
}

export async function setShopPlan(
  domain: string,
  plan: Plan,
  opts: {
    subscriptionId?: string | null;
    subscriptionStatus?: SubscriptionStatus | null;
  } = {},
) {
  const data = {
    plan,
    subscriptionId: opts.subscriptionId ?? null,
    subscriptionStatus: opts.subscriptionStatus ?? null,
    planUpdatedAt: new Date(),
  };

  // One transaction with the shop row locked, so two plan changes arriving
  // together (a webhook and an admin page load) can't both read the old plan
  // and both, or neither, mark photos.
  return db.$transaction(async (tx) => {
    // A billing webhook can in principle arrive before any admin page load
    // has created the Shop row, so create it if it is missing first.
    await tx.shop.createMany({ data: [{ domain }], skipDuplicates: true });

    const [current] = await tx.$queryRaw<{ id: string; plan: Plan }[]>`
      SELECT "id", "plan" FROM "Shop" WHERE "domain" = ${domain} FOR UPDATE
    `;

    // Only a real PRO to FREE transition counts: the sync runs on every admin
    // page load, and repeating "FREE" must not mark anything. Photos already
    // copied into the merchant's own Files stay on their storefront; photos
    // copied later, while on Free, stay hidden until the shop is on PRO.
    if (current.plan === "PRO" && plan === "FREE") {
      await tx.reviewPhoto.updateMany({
        where: { copyStatus: "COPIED", review: { shopId: current.id } },
        data: { keepVisible: true },
      });
    }

    return tx.shop.update({ where: { domain }, data });
  });
}

export async function updateWidgetSettings(
  domain: string,
  settings: { widgetPrimaryColor?: string; widgetLayout?: string },
) {
  return db.shop.update({
    where: { domain },
    data: settings,
  });
}

export async function updateReviewRequestSettings(
  domain: string,
  settings: { reviewRequestsEnabled: boolean; reviewRequestDelayDays: number },
) {
  return db.shop.update({
    where: { domain },
    data: settings,
  });
}
