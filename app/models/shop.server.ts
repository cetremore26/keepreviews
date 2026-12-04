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

const MARK_CHUNK_SIZE = 1000;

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

  // Going to PRO never needs the lock: only a FREE write can be a PRO to FREE
  // transition. Upsert rather than update, because a billing webhook can in
  // principle arrive before any admin page load has created the Shop row.
  if (plan === "PRO") {
    return db.shop.upsert({
      where: { domain },
      create: { domain, ...data },
      update: data,
    });
  }

  // One transaction with the shop row locked, so two plan changes arriving
  // together (a webhook and an admin page load) can't both read the old plan.
  // The lock is FOR NO KEY UPDATE, not FOR UPDATE: every Review insert takes
  // FOR KEY SHARE on its Shop row, and the stronger lock would make plan
  // changes (run on every admin page load) wait behind imports and
  // storefront submissions. The timeout covers the photo update on a shop
  // with a very large import; if it rolled back, the shop would stay on PRO
  // unpaid.
  return db.$transaction(
    async (tx) => {
      // Same reason as the upsert above: the Shop row may not exist yet.
      await tx.shop.createMany({ data: [{ domain }], skipDuplicates: true });

      const [current] = await tx.$queryRaw<{ id: string; plan: Plan }[]>`
        SELECT "id", "plan" FROM "Shop" WHERE "domain" = ${domain} FOR NO KEY UPDATE
      `;

      // Only a real PRO to FREE transition counts: the sync runs on every
      // admin page load, and repeating "FREE" must not mark anything. Photos
      // already copied into the merchant's own Files stay on their
      // storefront; photos copied later, while on Free, stay hidden until the
      // shop is on PRO.
      //
      // Marked in chunks of review ids rather than with one statement over
      // the shop's photos: right after a big import the planner's statistics
      // still describe a table with almost no COPIED rows, so it picks a plan
      // that rescans the shop's reviews for every photo and the downgrade
      // runs out of time. A bounded list of ids keeps each statement's work
      // bounded even when the planner guesses wrong.
      if (current.plan === "PRO") {
        const reviews = await tx.review.findMany({
          where: { shopId: current.id },
          select: { id: true },
        });
        for (let i = 0; i < reviews.length; i += MARK_CHUNK_SIZE) {
          await tx.reviewPhoto.updateMany({
            where: {
              reviewId: { in: reviews.slice(i, i + MARK_CHUNK_SIZE).map((r) => r.id) },
              copyStatus: "COPIED",
              keepVisible: false,
            },
            data: { keepVisible: true },
          });
        }
      }

      return tx.shop.update({ where: { domain }, data });
    },
    { timeout: 30_000, maxWait: 10_000 },
  );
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
