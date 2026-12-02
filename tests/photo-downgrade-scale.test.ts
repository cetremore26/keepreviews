import { afterAll, beforeEach, describe, expect, it } from "vitest";
import db from "../app/db.server";
import { setShopPlan } from "../app/models/shop.server";
import { SHOP_DOMAIN, resetDatabase } from "./helpers";

let shopId: string;

/** Bulk-loads `reviews` reviews for the shop, each with `photosEach` COPIED
 *  photos, straight in SQL: going through Prisma would dominate the run. */
async function loadCopiedPhotos(reviews: number, photosEach: number) {
  await db.$executeRawUnsafe(
    `INSERT INTO "Review" ("id","shopId","productId","rating","authorName","body","updatedAt")
     SELECT 'r'||g, '${shopId}', '1', 5, 'Ana', 'x', now() FROM generate_series(1,${reviews}) g`,
  );
  await db.$executeRawUnsafe(
    `INSERT INTO "ReviewPhoto" ("id","reviewId","url","copyStatus")
     SELECT 'p'||r||'_'||k, 'r'||r, 'https://cdn.example.com/'||r||'_'||k, 'COPIED'
     FROM generate_series(1,${reviews}) r, generate_series(1,${photosEach}) k`,
  );
}

const markedCount = () => db.reviewPhoto.count({ where: { keepVisible: true } });

beforeEach(async () => {
  await resetDatabase();
  await setShopPlan(SHOP_DOMAIN, "PRO");
  shopId = (await db.shop.findUniqueOrThrow({ where: { domain: SHOP_DOMAIN } })).id;
});

afterAll(async () => {
  await resetDatabase();
  // Statistics of the emptied tables, as the runner's tests leave them too.
  await db.$executeRawUnsafe(`ANALYZE "Review"`);
  await db.$executeRawUnsafe(`ANALYZE "ReviewPhoto"`);
  await db.$disconnect();
});

describe("downgrading a shop with many reviews", () => {
  it.each([999, 1000, 1001, 2500])(
    "marks every copied photo of a shop with %i reviews",
    async (reviews) => {
      await loadCopiedPhotos(reviews, 1);

      await setShopPlan(SHOP_DOMAIN, "FREE");

      expect(await markedCount()).toBe(reviews);
    },
  );

  // Right after a big import the planner's statistics still say "almost no
  // COPIED photos", which used to make the single UPDATE rescan the shop's
  // reviews for every photo and blow the transaction timeout. The chunks keep
  // each statement's work bounded even when the planner guesses wrong; the
  // bound is loose on purpose, well below that timeout and well above the
  // chunked run on a slow machine.
  it(
    "stays fast when the statistics are stale",
    async () => {
      const other = await db.shop.create({ data: { domain: "other.myshopify.com" } });
      const otherReview = await db.review.create({
        data: { shopId: other.id, productId: "1", rating: 5, authorName: "Bo", body: "x" },
      });
      await db.$executeRawUnsafe(
        `INSERT INTO "ReviewPhoto" ("id","reviewId","url")
         SELECT 'o'||g, '${otherReview.id}', 'https://cdn.example.com/o'||g FROM generate_series(1,5000) g`,
      );
      await db.$executeRawUnsafe(`ANALYZE "Review"`);
      await db.$executeRawUnsafe(`ANALYZE "ReviewPhoto"`);
      await loadCopiedPhotos(8000, 2);

      const started = Date.now();
      await setShopPlan(SHOP_DOMAIN, "FREE");
      const elapsed = Date.now() - started;

      expect((await db.shop.findUniqueOrThrow({ where: { id: shopId } })).plan).toBe("FREE");
      expect(await markedCount()).toBe(16000);
      expect(elapsed).toBeLessThan(10_000);
    },
    20_000,
  );
});
