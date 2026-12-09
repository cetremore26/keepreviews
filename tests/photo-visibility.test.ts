import type { PhotoCopyStatus } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import db from "../app/db.server";
import { setShopPlan } from "../app/models/shop.server";
import { isPhotoVisible } from "../app/services/photo-visibility.server";
import { PRODUCT_A, SHOP_DOMAIN, resetDatabase, widgetFetch } from "./helpers";

describe("isPhotoVisible", () => {
  const STATUSES: PhotoCopyStatus[] = ["NONE", "PENDING", "SUBMITTED", "COPIED", "FAILED"];
  const photo = (copyStatus: PhotoCopyStatus, keepVisible: boolean, legacyVisible: boolean) => ({
    copyStatus,
    keepVisible,
    legacyVisible,
  });

  // [status, keepVisible, legacyVisible, FREE, PRO]
  const TABLE: [PhotoCopyStatus, boolean, boolean, boolean, boolean][] = [
    ["NONE", false, false, true, true],
    ["NONE", true, false, true, true],
    ["NONE", false, true, true, true],
    ["PENDING", false, false, false, false],
    ["PENDING", true, false, false, false],
    ["PENDING", false, true, true, true],
    ["SUBMITTED", false, false, false, false],
    ["SUBMITTED", true, false, false, false],
    ["SUBMITTED", false, true, true, true],
    ["COPIED", false, false, false, true],
    ["COPIED", true, false, true, true],
    ["COPIED", false, true, true, true],
    ["FAILED", false, false, false, false],
    ["FAILED", true, false, false, false],
    ["FAILED", false, true, true, true],
  ];

  it.each(TABLE)("%s keep=%s legacy=%s: FREE=%s PRO=%s", (status, keep, legacy, free, pro) => {
    expect(isPhotoVisible(photo(status, keep, legacy), "FREE")).toBe(free);
    expect(isPhotoVisible(photo(status, keep, legacy), "PRO")).toBe(pro);
  });

  it("covers all five statuses", () => {
    expect(new Set(TABLE.map((row) => row[0]))).toEqual(new Set(STATUSES));
  });
});

describe("photos on the storefront across plan changes", () => {
  let reviewId: string;
  let shopId: string;

  async function addPhoto(data: {
    url: string;
    copyStatus?: PhotoCopyStatus;
    legacyVisible?: boolean;
    createdAt?: Date;
  }) {
    return db.reviewPhoto.create({ data: { reviewId, shopId, ...data } });
  }
  const photoUrls = async () => (await widgetFetch(PRODUCT_A.numericId)).reviews[0].photoUrls;

  async function startOn(plan: "FREE" | "PRO") {
    await setShopPlan(SHOP_DOMAIN, plan);
    const shop = await db.shop.findUniqueOrThrow({ where: { domain: SHOP_DOMAIN } });
    const review = await db.review.create({
      data: {
        shopId: shop.id,
        productId: PRODUCT_A.numericId,
        rating: 5,
        authorName: "Ana",
        body: "Great",
        status: "APPROVED",
      },
    });
    reviewId = review.id;
    shopId = shop.id;
  }

  beforeEach(resetDatabase);
  afterAll(async () => {
    await resetDatabase();
    await db.$disconnect();
  });

  it("keeps photos on the storefront after a downgrade", async () => {
    await startOn("PRO");
    await addPhoto({ url: "https://cdn.example.com/a.jpg", copyStatus: "COPIED" });
    expect(await photoUrls()).toEqual(["https://cdn.example.com/a.jpg"]);

    await setShopPlan(SHOP_DOMAIN, "FREE");

    expect(await photoUrls()).toEqual(["https://cdn.example.com/a.jpg"]);
  });

  it("does not reveal photos copied while on Free", async () => {
    await startOn("FREE");
    await addPhoto({ url: "https://cdn.example.com/a.jpg", copyStatus: "COPIED" });
    expect(await photoUrls()).toEqual([]);

    await setShopPlan(SHOP_DOMAIN, "PRO");

    expect(await photoUrls()).toEqual(["https://cdn.example.com/a.jpg"]);
  });

  it("a repeated FREE sync changes nothing", async () => {
    await startOn("FREE");
    const photo = await addPhoto({ url: "https://cdn.example.com/a.jpg", copyStatus: "COPIED" });

    await setShopPlan(SHOP_DOMAIN, "FREE");
    await setShopPlan(SHOP_DOMAIN, "FREE");

    const after = await db.reviewPhoto.findUniqueOrThrow({ where: { id: photo.id } });
    expect(after.keepVisible).toBe(false);
    expect(await photoUrls()).toEqual([]);
  });

  it("only marks the downgrading shop's copied photos", async () => {
    await startOn("PRO");
    const copied = await addPhoto({ url: "https://cdn.example.com/a.jpg", copyStatus: "COPIED" });
    const pending = await addPhoto({ url: "https://cdn.example.com/b.jpg", copyStatus: "PENDING" });
    const other = await db.shop.create({ data: { domain: "other.myshopify.com", plan: "PRO" } });
    const otherReview = await db.review.create({
      data: { shopId: other.id, productId: "1", rating: 5, authorName: "Bo", body: "x" },
    });
    const otherPhoto = await db.reviewPhoto.create({
      data: {
        reviewId: otherReview.id,
        shopId: other.id,
        url: "https://cdn.example.com/c.jpg",
        copyStatus: "COPIED",
      },
    });

    await setShopPlan(SHOP_DOMAIN, "FREE");

    const flag = async (id: string) =>
      (await db.reviewPhoto.findUniqueOrThrow({ where: { id } })).keepVisible;
    expect(await flag(copied.id)).toBe(true);
    expect(await flag(pending.id)).toBe(false);
    expect(await flag(otherPhoto.id)).toBe(false);
  });

  it("creates the shop when the plan arrives first", async () => {
    expect(await db.shop.count()).toBe(0);

    const shop = await setShopPlan(SHOP_DOMAIN, "PRO", { subscriptionId: "sub_1" });

    expect(await db.shop.count()).toBe(1);
    expect(shop).toMatchObject({ domain: SHOP_DOMAIN, plan: "PRO", subscriptionId: "sub_1" });
  });

  it("two concurrent downgrades neither fail nor deadlock", async () => {
    await startOn("PRO");
    const photo = await addPhoto({ url: "https://cdn.example.com/a.jpg", copyStatus: "COPIED" });

    const results = await Promise.allSettled([
      setShopPlan(SHOP_DOMAIN, "FREE"),
      setShopPlan(SHOP_DOMAIN, "FREE"),
    ]);

    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect((await db.shop.findUniqueOrThrow({ where: { domain: SHOP_DOMAIN } })).plan).toBe("FREE");
    expect(
      (await db.reviewPhoto.findUniqueOrThrow({ where: { id: photo.id } })).keepVisible,
    ).toBe(true);
    expect(await photoUrls()).toEqual(["https://cdn.example.com/a.jpg"]);
  });

  it("reads the plan only after taking the shop row lock", async () => {
    await startOn("PRO");
    const photo = await addPhoto({ url: "https://cdn.example.com/a.jpg", copyStatus: "COPIED" });
    let pending: Promise<unknown> = Promise.resolve();

    // Another request holds the row and is mid-way through the downgrade.
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Shop" WHERE "domain" = ${SHOP_DOMAIN} FOR NO KEY UPDATE`;
      pending = setShopPlan(SHOP_DOMAIN, "FREE");
      await new Promise((resolve) => setTimeout(resolve, 500));
      await tx.shop.update({ where: { domain: SHOP_DOMAIN }, data: { plan: "FREE" } });
    });
    await pending;

    // It saw FREE once the lock was released, so it was not a PRO to FREE
    // transition and marked nothing.
    expect(
      (await db.reviewPhoto.findUniqueOrThrow({ where: { id: photo.id } })).keepVisible,
    ).toBe(false);
  });

  it("a FREE write is not blocked by a review being inserted for the shop", async () => {
    await startOn("PRO");
    const photo = await addPhoto({ url: "https://cdn.example.com/a.jpg", copyStatus: "COPIED" });
    const shop = await db.shop.findUniqueOrThrow({ where: { domain: SHOP_DOMAIN } });
    let outcome: string | undefined;

    // An import or a storefront submission in flight: the uncommitted insert
    // holds a KEY SHARE lock on the shop row until it commits.
    await db.$transaction(async (tx) => {
      await tx.review.create({
        data: { shopId: shop.id, productId: PRODUCT_A.numericId, rating: 4, authorName: "Bo", body: "x" },
      });
      outcome = await Promise.race([
        setShopPlan(SHOP_DOMAIN, "FREE").then(() => "done"),
        new Promise<string>((resolve) => setTimeout(() => resolve("blocked"), 3000)),
      ]);
    });

    expect(outcome).toBe("done");
    expect(
      (await db.reviewPhoto.findUniqueOrThrow({ where: { id: photo.id } })).keepVisible,
    ).toBe(true);
  });

  it("two first-ever FREE calls create exactly one shop", async () => {
    const results = await Promise.allSettled([
      setShopPlan(SHOP_DOMAIN, "FREE"),
      setShopPlan(SHOP_DOMAIN, "FREE"),
    ]);

    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(await db.shop.count()).toBe(1);
  });

  it("keeps a review's photos in the order they were added after one is updated", async () => {
    await startOn("PRO");
    const at = (n: number) => new Date(2026, 0, 1, 0, 0, n);
    const first = await addPhoto({ url: "https://cdn.example.com/1.jpg", createdAt: at(1) });
    await addPhoto({ url: "https://cdn.example.com/2.jpg", createdAt: at(2) });
    await addPhoto({ url: "https://cdn.example.com/3.jpg", createdAt: at(3) });

    // Updating a row moves it in the table, which is where an unordered read
    // would start returning it last.
    await db.reviewPhoto.update({ where: { id: first.id }, data: { copyStatus: "COPIED" } });

    expect(await photoUrls()).toEqual([
      "https://cdn.example.com/1.jpg",
      "https://cdn.example.com/2.jpg",
      "https://cdn.example.com/3.jpg",
    ]);
  });

  it("a pending photo is not served", async () => {
    await startOn("PRO");
    await addPhoto({ url: "https://cdn.example.com/a.jpg", copyStatus: "PENDING" });
    expect(await photoUrls()).toEqual([]);
  });

  it("a legacy photo is served from its source until copied", async () => {
    await startOn("FREE");
    await addPhoto({
      url: "https://cdn.example.com/a.jpg",
      copyStatus: "PENDING",
      legacyVisible: true,
    });
    expect(await photoUrls()).toEqual(["https://cdn.example.com/a.jpg"]);
  });

  it("asks Shopify's CDN for a 256px version", async () => {
    await startOn("PRO");
    await addPhoto({ url: "https://cdn.shopify.com/s/files/1/a.jpg", copyStatus: "COPIED" });
    expect(await photoUrls()).toEqual(["https://cdn.shopify.com/s/files/1/a.jpg?width=256"]);
  });
});
