import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import db from "../app/db.server";
import {
  redactCustomer,
  redactShop,
} from "../app/services/customer-redaction.server";
import { resetDatabase } from "./helpers";

const SHOP = "shop-a.myshopify.com";
const OTHER = "shop-b.myshopify.com";
const STORAGE = "https://storage.example.com";
const publicUrl = (path: string) =>
  `${STORAGE}/storage/v1/object/public/review-photos/${path}`;
const EMAIL = "buyer@example.com";

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  await resetDatabase();
  vi.stubEnv("SUPABASE_URL", STORAGE);
  vi.stubEnv("SUPABASE_STORAGE_BUCKET", "");
  fetchMock = vi.fn(async () => new Response("{}"));
  vi.stubGlobal("fetch", fetchMock);
});

afterAll(async () => {
  await resetDatabase();
  await db.$disconnect();
});

afterEach(() => {
  // Neither redaction talks to Supabase or Shopify: it only writes rows.
  expect(fetchMock).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function makeShop(domain = SHOP) {
  return db.shop.create({ data: { domain } });
}

async function makeReview(
  shopId: string,
  authorEmail: string | null,
  photos: {
    url: string;
    sourceUrl?: string | null;
    copyStatus?: "NONE" | "PENDING" | "SUBMITTED" | "COPIED" | "FAILED";
    shopifyFileId?: string | null;
  }[] = [],
) {
  return db.review.create({
    data: {
      shopId,
      productId: "9392803971322",
      rating: 4,
      authorName: "Sam Buyer",
      authorEmail,
      body: "Lovely shirt",
      photos: { create: photos.map((photo) => ({ ...photo, shopId })) },
    },
  });
}

const queued = () => db.storageDeletion.findMany({ orderBy: { kind: "asc" } });

/** Makes one call to `model.method` fail inside the next transaction, so a
 *  test can see what the transaction does with the writes before it. Returns
 *  what puts the real transaction back. */
function failInTransaction(model: "shop" | "review", method: string) {
  const target = db as any;
  const real = target.$transaction;
  target.$transaction = (
    fn: (tx: any) => Promise<unknown>,
    options?: unknown,
  ) => {
    target.$transaction = real;
    return real.call(
      db,
      (tx: any) =>
        fn(
          new Proxy(tx, {
            get: (inner, name) =>
              name === model
                ? new Proxy(inner[name], {
                    get: (m, key) =>
                      key === method
                        ? () => Promise.reject(new Error("db down"))
                        : m[key],
                  })
                : inner[name],
          }),
        ),
      options,
    );
  };
}

describe("redactShop", () => {
  it("queues the shop's folder and deletes the shop with its rows", async () => {
    const shop = await makeShop();
    await makeReview(shop.id, EMAIL, [{ url: publicUrl(`${SHOP}/a.jpg`) }]);

    await redactShop(SHOP);

    expect(await db.shop.count()).toBe(0);
    expect(await db.review.count()).toBe(0);
    expect(await db.reviewPhoto.count()).toBe(0);
    const rows = await queued();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "SUPABASE_PREFIX",
      shopDomain: SHOP,
      prefix: `${SHOP}/`,
      paths: [],
      fileIds: [],
      doneAt: null,
    });
  });

  it("queues nothing for a domain that is not a shop's", async () => {
    await redactShop("../evil");
    await redactShop("");
    await redactShop("shop-a.example.com");
    expect(await queued()).toHaveLength(0);
  });

  it("leaves one row when the same request comes twice", async () => {
    await makeShop();
    await redactShop(SHOP);
    await redactShop(SHOP);
    expect(await queued()).toHaveLength(1);
  });

  it("queues again if the earlier row has finished", async () => {
    await db.storageDeletion.create({
      data: {
        kind: "SUPABASE_PREFIX",
        shopDomain: SHOP,
        prefix: `${SHOP}/`,
        doneAt: new Date(),
      },
    });
    await redactShop(SHOP);
    expect(await queued()).toHaveLength(2);
  });

  it("does not touch another shop", async () => {
    const other = await makeShop(OTHER);
    await makeShop();
    await makeReview(other.id, EMAIL);
    await redactShop(SHOP);
    expect(await db.shop.count({ where: { domain: OTHER } })).toBe(1);
    expect(await db.review.count()).toBe(1);
  });

  it("gives the transaction time for a shop with many rows", async () => {
    await makeShop();
    const target = db as any;
    const real = target.$transaction;
    let options: unknown;
    target.$transaction = (fn: unknown, given?: unknown) => {
      target.$transaction = real;
      options = given;
      return real.call(db, fn, given);
    };
    await redactShop(SHOP);
    expect(options).toEqual({ timeout: 60_000, maxWait: 10_000 });
  });

  it("does not keep the queued row if deleting the shop fails", async () => {
    await makeShop();
    failInTransaction("shop", "deleteMany");
    await expect(redactShop(SHOP)).rejects.toThrow();
    expect(await queued()).toHaveLength(0);
    expect(await db.shop.count()).toBe(1);
  });
});

describe("redactCustomer", () => {
  it("queues only this shop's paths and copied files, and deletes only the customer's photos", async () => {
    const shop = await makeShop();
    const other = await makeShop(OTHER);
    const mine = await makeReview(shop.id, EMAIL, [
      // Uploaded through the form.
      { url: publicUrl(`${SHOP}/upload.jpg`) },
      // Imported and copied: the url is Shopify's, the source was in our bucket.
      {
        url: "https://cdn.shopify.com/s/files/1/x.jpg",
        sourceUrl: publicUrl(`${SHOP}/imported.jpg`),
        copyStatus: "COPIED",
        shopifyFileId: "gid://shopify/MediaImage/1",
      },
      // Another shop's folder (a CSV exported from shop B, imported into A).
      {
        url: publicUrl(`${OTHER}/foreign.jpg`),
        copyStatus: "COPIED",
        shopifyFileId: "gid://shopify/MediaImage/2",
      },
      // Not ours at all, and not copied yet.
      {
        url: "https://elsewhere.example.com/p.jpg",
        sourceUrl: "https://elsewhere.example.com/p.jpg",
        copyStatus: "PENDING",
      },
      // The copy failed: there is no Shopify file to delete.
      {
        url: "https://elsewhere.example.com/q.jpg",
        copyStatus: "FAILED",
      },
    ]);
    const bystander = await makeReview(shop.id, "other@example.com", [
      { url: publicUrl(`${SHOP}/bystander.jpg`) },
    ]);
    const otherShopReview = await makeReview(other.id, EMAIL, [
      { url: publicUrl(`${OTHER}/theirs.jpg`) },
    ]);

    await redactCustomer(SHOP, EMAIL);

    const rows = await queued();
    expect(rows.map((r) => r.kind).sort()).toEqual([
      "SHOPIFY_FILES",
      "SUPABASE_PATHS",
    ]);
    const paths = rows.find((r) => r.kind === "SUPABASE_PATHS")!;
    expect(paths.shopDomain).toBe(SHOP);
    expect(paths.prefix).toBeNull();
    expect([...paths.paths].sort()).toEqual([
      `${SHOP}/imported.jpg`,
      `${SHOP}/upload.jpg`,
    ]);
    const files = rows.find((r) => r.kind === "SHOPIFY_FILES")!;
    expect(files.shopDomain).toBe(SHOP);
    expect([...files.fileIds].sort()).toEqual([
      "gid://shopify/MediaImage/1",
      "gid://shopify/MediaImage/2",
    ]);

    // Every photo of the customer is gone, the foreign one included.
    expect(await db.reviewPhoto.count({ where: { reviewId: mine.id } })).toBe(
      0,
    );
    expect(
      await db.reviewPhoto.count({ where: { reviewId: bystander.id } }),
    ).toBe(1);
    expect(
      await db.reviewPhoto.count({ where: { reviewId: otherShopReview.id } }),
    ).toBe(1);

    // Text and rating stay; the person does not.
    const review = await db.review.findUniqueOrThrow({
      where: { id: mine.id },
    });
    expect(review).toMatchObject({
      authorName: "Deleted user",
      authorEmail: null,
      body: "Lovely shirt",
      rating: 4,
    });
    expect(
      (await db.review.findUniqueOrThrow({ where: { id: otherShopReview.id } }))
        .authorEmail,
    ).toBe(EMAIL);
  });

  it("queues the file of a copy Shopify has not finished yet", async () => {
    // The file already exists in the merchant's Files and becomes ready later;
    // once the photo row is gone nothing else would ever point at it.
    const shop = await makeShop();
    await makeReview(shop.id, EMAIL, [
      {
        url: "https://elsewhere.example.com/s.jpg",
        sourceUrl: "https://elsewhere.example.com/s.jpg",
        copyStatus: "SUBMITTED",
        shopifyFileId: "gid://shopify/MediaImage/7",
      },
      {
        url: "https://elsewhere.example.com/p.jpg",
        sourceUrl: "https://elsewhere.example.com/p.jpg",
        copyStatus: "PENDING",
      },
    ]);

    await redactCustomer(SHOP, EMAIL);

    const rows = await queued();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "SHOPIFY_FILES",
      shopDomain: SHOP,
      fileIds: ["gid://shopify/MediaImage/7"],
    });
    expect(await db.reviewPhoto.count()).toBe(0);
  });

  it("matches the email whatever its case, and trimmed", async () => {
    const shop = await makeShop();
    const review = await makeReview(shop.id, "Buyer@Example.COM", [
      { url: publicUrl(`${SHOP}/a.jpg`) },
    ]);

    await redactCustomer(SHOP, "  bUYER@example.com ");

    expect(
      await db.review.findUniqueOrThrow({ where: { id: review.id } }),
    ).toMatchObject({ authorName: "Deleted user", authorEmail: null });
    expect(await db.reviewPhoto.count()).toBe(0);
    expect((await queued()).map((r) => r.kind)).toEqual(["SUPABASE_PATHS"]);
  });

  it("matches the email exactly: _ and % are plain characters", async () => {
    const shop = await makeShop();
    const similar = await Promise.all(
      ["aXb@example.com", "a%b@example.com", "anyone@example.com"].map(
        (email) =>
          makeReview(shop.id, email, [
            { url: publicUrl(`${SHOP}/${email}.jpg`) },
          ]),
      ),
    );

    await redactCustomer(SHOP, "a_b@example.com");
    await redactCustomer(SHOP, "%@example.com");
    await redactCustomer(SHOP, "A_B@EXAMPLE.COM");

    for (const review of similar) {
      expect(
        (await db.review.findUniqueOrThrow({ where: { id: review.id } }))
          .authorEmail,
      ).toBe(review.authorEmail);
    }
    expect(await db.reviewPhoto.count()).toBe(3);
    expect(await queued()).toHaveLength(0);

    // The same characters still match themselves.
    const exact = await makeReview(shop.id, "a_b@example.com");
    await redactCustomer(SHOP, "A_B@example.com");
    expect(
      (await db.review.findUniqueOrThrow({ where: { id: exact.id } }))
        .authorEmail,
    ).toBeNull();
  });

  it("never matches another shop's review, whatever the case", async () => {
    await makeShop();
    const other = await makeShop(OTHER);
    const theirs = await makeReview(other.id, "BUYER@example.com", [
      { url: publicUrl(`${OTHER}/a.jpg`) },
    ]);

    await redactCustomer(SHOP, EMAIL);

    expect(
      (await db.review.findUniqueOrThrow({ where: { id: theirs.id } }))
        .authorEmail,
    ).toBe("BUYER@example.com");
    expect(await db.reviewPhoto.count()).toBe(1);
    expect(await queued()).toHaveLength(0);
  });

  it("deletes the customer's review requests in this shop, and no one else's", async () => {
    const shop = await makeShop();
    const other = await makeShop(OTHER);
    let n = 0;
    const request = (shopId: string, customerEmail: string) =>
      db.reviewRequest.create({
        data: {
          shopId,
          orderId: `gid://shopify/Order/${++n}`,
          customerEmail,
          productId: "gid://shopify/Product/9392803971322",
          token: `token-${n}`,
          sendAt: new Date("2026-12-10T10:00:00.000Z"),
        },
      });
    await request(shop.id, "Buyer@Example.com");
    await request(shop.id, EMAIL);
    const bystander = await request(shop.id, "other@example.com");
    const lookalike = await request(shop.id, "aXb@example.com");
    const otherShop = await request(other.id, EMAIL);

    // No review at all: the requests still go.
    await redactCustomer(SHOP, EMAIL);
    await redactCustomer(SHOP, "a_b@example.com");

    expect(
      (await db.reviewRequest.findMany({ select: { id: true } }))
        .map((r) => r.id)
        .sort(),
    ).toEqual([bystander.id, lookalike.id, otherShop.id].sort());
  });

  it("does not delete the review requests if the anonymising fails", async () => {
    const shop = await makeShop();
    await makeReview(shop.id, EMAIL);
    await db.reviewRequest.create({
      data: {
        shopId: shop.id,
        orderId: "gid://shopify/Order/1",
        customerEmail: EMAIL,
        productId: "gid://shopify/Product/9392803971322",
        token: "token-1",
        sendAt: new Date("2026-12-10T10:00:00.000Z"),
      },
    });
    failInTransaction("review", "updateMany");
    await expect(redactCustomer(SHOP, EMAIL)).rejects.toThrow();
    expect(await db.reviewRequest.count()).toBe(1);
  });

  it("queues no file row when there are only paths", async () => {
    const shop = await makeShop();
    await makeReview(shop.id, EMAIL, [{ url: publicUrl(`${SHOP}/a.jpg`) }]);
    await redactCustomer(SHOP, EMAIL);
    expect((await queued()).map((r) => r.kind)).toEqual(["SUPABASE_PATHS"]);
  });

  it("queues nothing when there are no reviews, no photos or no email", async () => {
    const shop = await makeShop();
    await makeReview(shop.id, "other@example.com", [
      { url: publicUrl(`${SHOP}/a.jpg`) },
    ]);
    await makeReview(shop.id, EMAIL);

    await redactCustomer(SHOP, "nobody@example.com");
    await redactCustomer(SHOP, "");
    await redactCustomer(SHOP, EMAIL);
    await redactCustomer("unknown.myshopify.com", EMAIL);

    expect(await queued()).toHaveLength(0);
    expect(await db.reviewPhoto.count()).toBe(1);
  });

  it("queues nothing for a domain that is not a shop's, and still erases the customer", async () => {
    const bad = "shop-a.example.com";
    const shop = await makeShop(bad);
    const review = await makeReview(shop.id, EMAIL, [
      { url: publicUrl(`${bad}/a.jpg`) },
      {
        url: "https://cdn.shopify.com/s/files/1/x.jpg",
        sourceUrl: publicUrl(`${bad}/b.jpg`),
        copyStatus: "COPIED",
        shopifyFileId: "gid://shopify/MediaImage/1",
      },
    ]);
    await db.reviewRequest.create({
      data: {
        shopId: shop.id,
        orderId: "gid://shopify/Order/1",
        customerEmail: EMAIL,
        productId: "gid://shopify/Product/9392803971322",
        token: "token-bad-domain",
        sendAt: new Date("2026-12-10T10:00:00.000Z"),
      },
    });
    const spies = (["log", "info", "warn", "error"] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => {}),
    );

    await redactCustomer(bad, EMAIL);

    expect(await queued()).toHaveLength(0);
    expect(await db.reviewPhoto.count()).toBe(0);
    expect(await db.reviewRequest.count()).toBe(0);
    expect(
      await db.review.findUniqueOrThrow({ where: { id: review.id } }),
    ).toMatchObject({ authorName: "Deleted user", authorEmail: null });
    expect(spies.flatMap((spy) => spy.mock.calls)).toEqual([
      ["A customer redaction named a domain that is not a shop's."],
    ]);
  });

  it("adds nothing the second time", async () => {
    const shop = await makeShop();
    await makeReview(shop.id, EMAIL, [
      {
        url: publicUrl(`${SHOP}/a.jpg`),
        copyStatus: "COPIED",
        shopifyFileId: "gid://shopify/MediaImage/1",
      },
    ]);
    await redactCustomer(SHOP, EMAIL);
    await redactCustomer(SHOP, EMAIL);
    expect(await queued()).toHaveLength(2);
  });

  it("queues nothing and keeps the photos if the anonymising fails", async () => {
    const shop = await makeShop();
    await makeReview(shop.id, EMAIL, [{ url: publicUrl(`${SHOP}/a.jpg`) }]);
    failInTransaction("review", "updateMany");
    await expect(redactCustomer(SHOP, EMAIL)).rejects.toThrow();
    expect(await queued()).toHaveLength(0);
    expect(await db.reviewPhoto.count()).toBe(1);
  });
});
