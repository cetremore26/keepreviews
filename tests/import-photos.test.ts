import { afterAll, beforeEach, describe, expect, it } from "vitest";
import db from "../app/db.server";
import { importReviewsFromCsv } from "../app/services/review-import.server";
import { PRODUCT_A, SHOP_DOMAIN, csv, fakeAdmin, resetDatabase } from "./helpers";

let shopId: string;

const HEADER = ["product_handle", "rating", "author_name", "review_text", "photo_urls"];

function importFile(
  fileText: string,
  planId: "FREE" | "PRO" = "FREE",
  targetShopId?: string,
) {
  return importReviewsFromCsv({
    shopId: targetShopId ?? shopId,
    planId,
    marketplace: "LOOX",
    fileText,
    filename: "reviews.csv",
    actor: "test@example.com",
    admin: fakeAdmin(),
  });
}

function file(photos: string, author = "ana", text = "perfect fit") {
  return csv(HEADER, [[PRODUCT_A.handle, "5", author, text, photos]]);
}

const photoUrl = (n: number) => `https://example.com/photo-${n}.jpg`;

function storedPhotos() {
  return db.reviewPhoto.findMany({ orderBy: { createdAt: "asc" } });
}

beforeEach(async () => {
  await resetDatabase();
  shopId = (await db.shop.create({ data: { domain: SHOP_DOMAIN } })).id;
});

afterAll(async () => {
  await resetDatabase();
  await db.$disconnect();
});

describe("importing photos", () => {
  it("stores photos on Free as pending", async () => {
    const result = await importFile(file(`${photoUrl(1)}|${photoUrl(2)}`), "FREE");

    expect(result.photosQueued).toBe(2);
    const photos = await storedPhotos();
    expect(photos).toHaveLength(2);
    for (const photo of photos) {
      expect(photo.copyStatus).toBe("PENDING");
      expect(photo.sourceUrl).toBe(photo.url);
      expect(photo.keepVisible).toBe(false);
      expect(photo.legacyVisible).toBe(false);
    }
  });

  it("re-uploading the file adds photos that were missing", async () => {
    await importFile(file(""));
    expect(await storedPhotos()).toHaveLength(0);

    const again = await importFile(file(`${photoUrl(1)}|${photoUrl(2)}`));

    expect(again.importedCount).toBe(0);
    expect(again.skippedDuplicateCount).toBe(1);
    expect(again.photosQueued).toBe(2);
    expect(await storedPhotos()).toHaveLength(2);
  });

  it("re-uploading twice adds nothing", async () => {
    const photos = `${photoUrl(1)}|${photoUrl(2)}`;
    await importFile(file(photos));
    const second = await importFile(file(photos));
    const third = await importFile(file(photos));

    expect(second.photosQueued).toBe(0);
    expect(third.photosQueued).toBe(0);
    expect(await storedPhotos()).toHaveLength(2);
  });

  it("an exported file does not duplicate a copied photo", async () => {
    await importFile(file(""));
    const review = await db.review.findFirstOrThrow();
    await db.reviewPhoto.create({
      data: {
        reviewId: review.id,
        url: "https://cdn.shopify.com/a.jpg?v=1",
        sourceUrl: "https://example.com/original.jpg",
        copyStatus: "COPIED",
      },
    });

    const result = await importFile(file("https://cdn.shopify.com/a.jpg?v=2"));

    expect(result.photosQueued).toBe(0);
    expect(await storedPhotos()).toHaveLength(1);
  });

  it("recognises a copied photo by the original URL the file still carries", async () => {
    await importFile(file(""));
    const review = await db.review.findFirstOrThrow();
    await db.reviewPhoto.create({
      data: {
        reviewId: review.id,
        url: "https://cdn.shopify.com/a.jpg",
        sourceUrl: photoUrl(1),
        copyStatus: "COPIED",
      },
    });

    const result = await importFile(file(photoUrl(1)));

    expect(result.photosQueued).toBe(0);
    expect(await storedPhotos()).toHaveLength(1);
  });

  it("ignores the v parameter when matching the original URL", async () => {
    await importFile(file(""));
    const review = await db.review.findFirstOrThrow();
    await db.reviewPhoto.create({
      data: {
        reviewId: review.id,
        url: "https://cdn.shopify.com/a.jpg",
        sourceUrl: "https://photos.example.com/a.jpg?v=1",
        copyStatus: "COPIED",
      },
    });

    const result = await importFile(file("https://photos.example.com/a.jpg?v=2"));

    expect(result.photosQueued).toBe(0);
    expect(await storedPhotos()).toHaveLength(1);
  });

  it("counts a stored photo the file brings back toward the cap", async () => {
    await importFile(file(""));
    const review = await db.review.findFirstOrThrow();
    await db.reviewPhoto.createMany({
      data: [
        {
          reviewId: review.id,
          url: "https://cdn.shopify.com/a.jpg",
          sourceUrl: "https://photos.example.com/a.jpg?v=1",
          copyStatus: "COPIED" as const,
        },
        ...[1, 2, 3, 4].map((n) => ({
          reviewId: review.id,
          url: photoUrl(n),
          sourceUrl: photoUrl(n),
          copyStatus: "PENDING" as const,
        })),
      ],
    });

    const result = await importFile(
      file(`https://photos.example.com/a.jpg?v=2|${photoUrl(8)}|${photoUrl(9)}`),
    );

    expect(result.photosQueued).toBe(1);
    const photos = await storedPhotos();
    expect(photos).toHaveLength(6);
    expect(photos.some((p) => p.url === photoUrl(8))).toBe(true);
    expect(photos.some((p) => p.url === photoUrl(9))).toBe(false);
  });

  it("never reads or writes another shop's review", async () => {
    // The dedupe key hashes the shop id, so two shops never share one in
    // practice; the key is forced equal here to prove the query is scoped by
    // shop on its own.
    await importFile(file(""));
    const mine = await db.review.findFirstOrThrow();
    const other = await db.shop.create({ data: { domain: "other.myshopify.com" } });
    const theirs = await db.review.create({
      data: {
        shopId: other.id,
        productId: mine.productId,
        rating: 5,
        authorName: "bob",
        body: "unrelated",
        status: "APPROVED",
        source: "IMPORTED",
        importDedupeKey: mine.importDedupeKey,
      },
    });

    const result = await importFile(file(photoUrl(1)));

    expect(result.photosQueued).toBe(1);
    expect(await db.reviewPhoto.count({ where: { reviewId: theirs.id } })).toBe(0);
    expect(await db.reviewPhoto.count({ where: { reviewId: mine.id } })).toBe(1);
  });

  it("does not duplicate or change a photo stored by the old app version", async () => {
    await importFile(file(""));
    const review = await db.review.findFirstOrThrow();
    await db.reviewPhoto.create({
      data: { reviewId: review.id, url: photoUrl(1) },
    });

    const result = await importFile(file(`${photoUrl(1)}|${photoUrl(2)}`));

    expect(result.photosQueued).toBe(1);
    const photos = await storedPhotos();
    expect(photos).toHaveLength(2);
    const old = photos.find((p) => p.url === photoUrl(1))!;
    expect(old.sourceUrl).toBeNull();
    expect(old.copyStatus).toBe("NONE");
  });

  it("never stores more than 6 photos per review across uploads", async () => {
    const first = [1, 2, 3, 4].map(photoUrl).join("|");
    await importFile(file(first));
    const second = [3, 4, 5, 6, 7, 8].map(photoUrl).join("|");
    const result = await importFile(file(second));

    expect(result.photosQueued).toBe(2);
    expect(await storedPhotos()).toHaveLength(6);

    const third = await importFile(file([9, 10].map(photoUrl).join("|")));
    expect(third.photosQueued).toBe(0);
    expect(await storedPhotos()).toHaveLength(6);
  });

  it("merges photos when the same review repeats inside one file", async () => {
    const text = csv(HEADER, [
      [PRODUCT_A.handle, "5", "ana", "perfect fit", `${photoUrl(1)}|${photoUrl(2)}`],
      [PRODUCT_A.handle, "5", "ana", "perfect fit", `${photoUrl(2)}|${photoUrl(3)}`],
    ]);

    const result = await importFile(text);

    expect(result.importedCount).toBe(1);
    expect(result.skippedDuplicateCount).toBe(1);
    expect(result.photosQueued).toBe(3);
    expect(await db.review.count()).toBe(1);
    expect(await storedPhotos()).toHaveLength(3);
  });

  it("a photo problem never blocks the review", async () => {
    const result = await importFile(file("not a url|ftp://example.com/a.jpg"));

    expect(result.importedCount).toBe(1);
    expect(result.photosQueued).toBe(0);
    expect(await storedPhotos()).toHaveLength(0);
  });

  it("keeps the review and the good photos when a photo cell has an unstorable URL", async () => {
    const hugeCjk = "https://example.com/" + "写".repeat(2000);
    const withNul = "https://example.com/a b.jpg";
    const result = await importFile(
      file(`${hugeCjk}|${withNul}|${photoUrl(1)}`),
    );

    expect(result.importedCount).toBe(1);
    expect(result.photosQueued).toBe(1);
    expect((await storedPhotos()).map((p) => p.url)).toEqual([photoUrl(1)]);

    // And a re-upload does not fail either.
    const again = await importFile(file(`${hugeCjk}|${photoUrl(1)}`));
    expect(again.photosQueued).toBe(0);
  });

  it("does not lose a new photo when the repeated row also lists stored ones", async () => {
    await importFile(file(""));
    const review = await db.review.findFirstOrThrow();
    await db.reviewPhoto.createMany({
      data: [1, 2, 3].map((n) => ({
        reviewId: review.id,
        url: `https://cdn.shopify.com/${n}.jpg`,
        sourceUrl: photoUrl(n),
        copyStatus: "COPIED" as const,
      })),
    });

    const text = csv(HEADER, [
      [PRODUCT_A.handle, "5", "ana", "perfect fit", [1, 2, 3].map(photoUrl).join("|")],
      [
        PRODUCT_A.handle,
        "5",
        "ana",
        "perfect fit",
        [1, 2, 3].map((n) => `https://cdn.shopify.com/${n}.jpg`).join("|") +
          `|${photoUrl(9)}`,
      ],
    ]);
    const result = await importFile(text);

    expect(result.photosQueued).toBe(1);
    expect((await storedPhotos()).some((p) => p.url === photoUrl(9))).toBe(true);
  });

  it("merges more than 6 photos across repeated rows, then caps at 6", async () => {
    const text = csv(HEADER, [
      [PRODUCT_A.handle, "5", "ana", "perfect fit", [1, 2, 3, 4].map(photoUrl).join("|")],
      [PRODUCT_A.handle, "5", "ana", "perfect fit", [5, 6, 7, 8].map(photoUrl).join("|")],
    ]);

    const result = await importFile(text);

    expect(result.photosQueued).toBe(6);
    expect(await storedPhotos()).toHaveLength(6);
  });

  it("treats ?v= variants across repeated rows as one photo", async () => {
    const text = csv(HEADER, [
      [PRODUCT_A.handle, "5", "ana", "perfect fit", "https://cdn.shopify.com/a.jpg?v=1"],
      [PRODUCT_A.handle, "5", "ana", "perfect fit", "https://cdn.shopify.com/a.jpg?v=2"],
    ]);

    const result = await importFile(text);

    expect(result.photosQueued).toBe(1);
    expect(await storedPhotos()).toHaveLength(1);
  });

  it("counts photos across chunks", async () => {
    const rows = Array.from({ length: 120 }, (_, i) => [
      PRODUCT_A.handle,
      "5",
      `author ${i}`,
      `text ${i}`,
      photoUrl(i),
    ]);

    const result = await importFile(csv(HEADER, rows));

    expect(result.importedCount).toBe(120);
    expect(result.photosQueued).toBe(120);
  });
});
