import { Prisma } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import db from "../app/db.server";
import { setShopPlan } from "../app/models/shop.server";
import {
  copyPhotosForShop,
  listPhotoFailures,
  photoProgress,
  retryFailedPhotos,
} from "../app/services/photo-copy.server";
import { importReviewsFromCsv } from "../app/services/review-import.server";
import { submitReview } from "../app/services/reviews.server";
import {
  PRODUCT_A,
  SHOP_DOMAIN,
  csv,
  fakeAdmin,
  fakeFilesAdmin,
  readPhotoShopMigration,
  resetDatabase,
} from "./helpers";

const SECOND = 1000;
const HOUR = 60 * 60 * SECOND;
const T0 = new Date("2026-12-02T10:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

const TRIGGER = `"ReviewPhoto_shop_from_review"`;
const OTHER_DOMAIN = "other.myshopify.com";

let shopId: string;
let otherShopId: string;
let sequence = 0;

const source = (n: string) => `https://example.com/photo-${n}.jpg`;

async function review(shop: string) {
  const created = await db.review.create({
    data: {
      shopId: shop,
      productId: "1",
      rating: 5,
      authorName: "Ana",
      body: "Lovely",
      source: "IMPORTED",
      importMarketplace: "LOOX",
    },
  });
  return created.id;
}

async function photo(
  shop: string,
  reviewId: string,
  n: string,
  data: Partial<Prisma.ReviewPhotoUncheckedCreateInput> = {},
) {
  const created = await db.reviewPhoto.create({
    data: {
      shopId: shop,
      reviewId,
      url: source(n),
      sourceUrl: source(n),
      copyStatus: "PENDING",
      createdAt: at(-24 * HOUR + ++sequence * SECOND),
      ...data,
    },
  });
  return created.id;
}

/** The SQLSTATE a statement fails with, or null when it succeeds. */
async function sqlState(statement: Promise<unknown>): Promise<string | null> {
  try {
    await statement;
    return null;
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError)) throw error;
    return String(error.meta?.code);
  }
}

class Rollback extends Error {}

/** Runs `work` in a transaction that is always rolled back, so it can take
 *  the schema back to before the migration without leaving a trace. */
async function rolledBack(work: (tx: Prisma.TransactionClient) => Promise<void>) {
  await db
    .$transaction(
      async (tx) => {
        await work(tx);
        throw new Rollback();
      },
      { timeout: 60_000, maxWait: 10_000 },
    )
    .catch((error) => {
      if (!(error instanceof Rollback)) throw error;
    });
}

/** The app's own create paths, with the trigger out of the way: a path that
 *  leaves shopId out then breaks the NOT NULL instead of being rescued. */
async function withoutTrigger(work: () => Promise<void>) {
  await db.$executeRawUnsafe(`ALTER TABLE "ReviewPhoto" DISABLE TRIGGER ${TRIGGER}`);
  try {
    await work();
  } finally {
    await db.$executeRawUnsafe(`ALTER TABLE "ReviewPhoto" ENABLE TRIGGER ${TRIGGER}`);
  }
}

beforeEach(async () => {
  await resetDatabase();
  await setShopPlan(SHOP_DOMAIN, "PRO");
  await setShopPlan(OTHER_DOMAIN, "PRO");
  shopId = (await db.shop.findUniqueOrThrow({ where: { domain: SHOP_DOMAIN } })).id;
  otherShopId = (await db.shop.findUniqueOrThrow({ where: { domain: OTHER_DOMAIN } })).id;
});

afterAll(async () => {
  await resetDatabase();
  await db.$disconnect();
});

describe("add_review_photo_shop migration", () => {
  it("gives every existing photo its review's shop, and its data step can run again", async () => {
    const statements = readPhotoShopMigration();
    const backfill = statements.filter((s) => /^UPDATE "ReviewPhoto"/.test(s));
    expect(backfill).toHaveLength(1);

    await rolledBack(async (tx) => {
      // The schema as the previous migration left it.
      await tx.$executeRawUnsafe(`DROP TRIGGER ${TRIGGER} ON "ReviewPhoto"`);
      await tx.$executeRawUnsafe(`DROP FUNCTION ${TRIGGER}()`);
      await tx.$executeRawUnsafe(`ALTER TABLE "ReviewPhoto" DROP COLUMN "shopId"`);

      // Photos as the previous version of the app wrote them.
      for (const [id, shop] of [
        ["mine", shopId],
        ["theirs", otherShopId],
      ]) {
        await tx.$executeRawUnsafe(
          `INSERT INTO "Review" ("id","shopId","productId","rating","authorName","body","updatedAt")
           VALUES ($1, $2, '1', 5, 'Ana', 'x', now())`,
          id,
          shop,
        );
        await tx.$executeRawUnsafe(
          `INSERT INTO "ReviewPhoto" ("id","reviewId","url")
           SELECT $1 || g, $1, 'https://example.com/' || $1 || g FROM generate_series(1, 3) g`,
          id,
        );
      }

      for (const statement of statements) await tx.$executeRawUnsafe(statement);

      const shops = () =>
        tx.$queryRawUnsafe<{ id: string; shopId: string }[]>(
          `SELECT "id", "shopId" FROM "ReviewPhoto" ORDER BY "id"`,
        );
      const expected = [
        ...["mine1", "mine2", "mine3"].map((id) => ({ id, shopId })),
        ...["theirs1", "theirs2", "theirs3"].map((id) => ({ id, shopId: otherShopId })),
      ];
      expect(await shops()).toEqual(expected);
      const [column] = await tx.$queryRawUnsafe<{ is_nullable: string }[]>(
        `SELECT is_nullable FROM information_schema.columns
         WHERE table_name = 'ReviewPhoto' AND column_name = 'shopId'`,
      );
      expect(column.is_nullable).toBe("NO");

      // Run on its own again: nothing left to fill, nothing changes.
      expect(await tx.$executeRawUnsafe(backfill[0])).toBe(0);
      expect(await shops()).toEqual(expected);
    });

    // The rollback left the schema as the migration made it.
    const reviewId = await review(shopId);
    await photo(shopId, reviewId, "after");
    expect(await db.reviewPhoto.count()).toBe(1);
  });

  it("fills the shop of a photo inserted without one, as the previous version does", async () => {
    const reviewId = await review(otherShopId);

    await db.$executeRaw`
      INSERT INTO "ReviewPhoto" ("id", "reviewId", "url")
      VALUES ('plain', ${reviewId}, ${source("1")})`;
    await db.$executeRaw`
      INSERT INTO "ReviewPhoto" ("id", "reviewId", "url", "sourceUrl", "copyStatus")
      VALUES ('imported', ${reviewId}, ${source("2")}, ${source("2")}, 'PENDING')
      ON CONFLICT DO NOTHING`;

    const rows = await db.reviewPhoto.findMany({ orderBy: { id: "asc" } });
    expect(rows.map((row) => [row.id, row.shopId])).toEqual([
      ["imported", otherShopId],
      ["plain", otherShopId],
    ]);
  });

  it("refuses a photo without a shop whose review does not exist", async () => {
    const error = await db.$executeRaw`
      INSERT INTO "ReviewPhoto" ("id", "reviewId", "url")
      VALUES ('orphan', 'no-such-review', ${source("1")})`.catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect((error as Prisma.PrismaClientKnownRequestError).meta?.code).toBe("23503");
    expect(String((error as Error).message)).not.toContain(source("1"));
    expect(await db.reviewPhoto.count()).toBe(0);
  });

  it("refuses a photo whose shop is not its review's", async () => {
    const theirs = await review(otherShopId);

    const code = await sqlState(db.$executeRaw`
      INSERT INTO "ReviewPhoto" ("id", "reviewId", "shopId", "url")
      VALUES ('crossed', ${theirs}, ${shopId}, ${source("1")})`);

    expect(code).toBe("23514");
    expect(await db.reviewPhoto.count()).toBe(0);
  });

  it("refuses moving a photo to another shop's review, or to another shop", async () => {
    const mine = await review(shopId);
    const theirs = await review(otherShopId);
    const id = await photo(shopId, mine, "1");
    const before = await db.reviewPhoto.findUniqueOrThrow({ where: { id } });

    expect(
      await sqlState(db.$executeRaw`UPDATE "ReviewPhoto" SET "reviewId" = ${theirs} WHERE "id" = ${id}`),
    ).toBe("23514");
    expect(
      await sqlState(db.$executeRaw`UPDATE "ReviewPhoto" SET "shopId" = ${otherShopId} WHERE "id" = ${id}`),
    ).toBe("23514");
    expect(await db.reviewPhoto.findUniqueOrThrow({ where: { id } })).toEqual(before);
  });

  it("lets a photo move to another review of the same shop", async () => {
    const first = await review(shopId);
    const second = await review(shopId);
    const id = await photo(shopId, first, "1");

    await db.$executeRaw`UPDATE "ReviewPhoto" SET "reviewId" = ${second} WHERE "id" = ${id}`;

    expect(await db.reviewPhoto.findUniqueOrThrow({ where: { id } })).toMatchObject({
      reviewId: second,
      shopId,
    });
  });
});

describe("creating photos", () => {
  it("passes the shop from every path that creates them", async () => {
    await withoutTrigger(async () => {
      await submitReview(
        {
          shopId,
          productId: PRODUCT_A.numericId,
          rating: 5,
          authorName: "Ana",
          body: "Great",
          source: "STOREFRONT",
          photoUrls: [source("storefront")],
        },
        "PRO",
      );
      await importReviewsFromCsv({
        shopId,
        planId: "PRO",
        marketplace: "LOOX",
        fileText: csv(
          ["product_handle", "rating", "author_name", "review_text", "photo_urls"],
          [[PRODUCT_A.handle, "5", "bo", "perfect fit", source("imported")]],
        ),
        filename: "reviews.csv",
        actor: "test@example.com",
        admin: fakeAdmin(),
      });
    });

    const rows = await db.reviewPhoto.findMany({ orderBy: { url: "asc" } });
    expect(rows.map((row) => [row.url, row.shopId])).toEqual([
      [source("imported"), shopId],
      [source("storefront"), shopId],
    ]);
  });
});

describe("the queue of one shop", () => {
  it("never reads or changes another shop's photos", async () => {
    const admin = fakeFilesAdmin();
    for (const [shop, tag] of [
      [shopId, "mine"],
      [otherShopId, "theirs"],
    ]) {
      const reviewId = await review(shop);
      await photo(shop, reviewId, `${tag}-pending`);
      await photo(shop, reviewId, `${tag}-submitted`, {
        copyStatus: "SUBMITTED",
        shopifyFileId: `gid://shopify/MediaImage/${tag}`,
        submittedAt: at(-HOUR),
      });
      await photo(shop, reviewId, `${tag}-failed`, {
        copyStatus: "FAILED",
        lastError: "Shopify couldn't download the photo.",
      });
      await photo(shop, reviewId, `${tag}-copied`, {
        copyStatus: "COPIED",
        url: `https://cdn.shopify.com/${tag}.jpg`,
      });
      // Imported by the previous version during a deploy: up for adoption.
      await photo(shop, reviewId, `${tag}-unqueued`, {
        copyStatus: "NONE",
        sourceUrl: null,
        createdAt: at(-HOUR),
      });
    }
    const theirs = () =>
      db.reviewPhoto.findMany({ where: { shopId: otherShopId }, orderBy: { id: "asc" } });
    const before = await theirs();

    const pass = await copyPhotosForShop(shopId, admin, T0);
    const sent = [...admin.files.values()].map((file) => file.sourceUrl).sort();
    const progress = await photoProgress(shopId);
    const failures = await listPhotoFailures(shopId);
    const retried = await retryFailedPhotos(shopId);
    await setShopPlan(SHOP_DOMAIN, "FREE");

    expect(sent).toEqual([source("mine-pending"), source("mine-unqueued")]);
    expect(pass).toMatchObject({ submitted: 2, waiting: 3 });
    expect(progress).toMatchObject({ total: 5, saved: 1, failed: 1, waiting: 3 });
    expect(failures.rows).toHaveLength(1);
    expect(retried).toBe(1);
    expect(
      await db.reviewPhoto.count({ where: { shopId, copyStatus: "COPIED", keepVisible: true } }),
    ).toBe(1);
    expect(await theirs()).toEqual(before);
  });
});
