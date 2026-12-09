import { afterAll, beforeEach, describe, expect, it } from "vitest";
import db from "../app/db.server";
import {
  PRODUCT_A,
  SHOP_DOMAIN,
  readQueueImportedPhotosMigration,
  resetDatabase,
  runStatements,
} from "./helpers";

let shopId: string;

async function reviewWithPhotos(source: "IMPORTED" | "STOREFRONT", urls: string[]) {
  const review = await db.review.create({
    data: {
      shopId,
      productId: PRODUCT_A.numericId,
      rating: 5,
      authorName: "Ana",
      body: "Great",
      source,
    },
  });
  // Distinct, ordered creation times so "keep the oldest" is unambiguous.
  for (const [i, url] of urls.entries()) {
    await db.reviewPhoto.create({
      data: { reviewId: review.id, shopId, url, createdAt: new Date(2026, 0, 1, 0, 0, i) },
    });
  }
  return review.id;
}

const rows = (reviewId: string) =>
  db.reviewPhoto.findMany({ where: { reviewId }, orderBy: { url: "asc" } });

beforeEach(async () => {
  await resetDatabase();
  shopId = (await db.shop.create({ data: { domain: SHOP_DOMAIN } })).id;
});

afterAll(async () => {
  await resetDatabase();
  await db.$disconnect();
});

describe("queue_imported_photos data migration", () => {
  it("queues imported photos, drops exact repeats, and leaves storefront photos alone", async () => {
    const importedId = await reviewWithPhotos("IMPORTED", ["u1", "u1", "u2"]);
    const storefrontId = await reviewWithPhotos("STOREFRONT", ["u3"]);

    await runStatements(readQueueImportedPhotosMigration());

    const imported = await rows(importedId);
    const storefront = (await rows(storefrontId))[0];
    expect(imported.map((p) => [p.url, p.sourceUrl, p.copyStatus, p.legacyVisible])).toEqual([
      ["u1", "u1", "PENDING", true],
      ["u2", "u2", "PENDING", true],
    ]);
    expect(storefront).toMatchObject({
      url: "u3",
      sourceUrl: null,
      copyStatus: "NONE",
      legacyVisible: false,
    });
  });

  it("keeps the oldest of a repeated photo", async () => {
    const id = await reviewWithPhotos("IMPORTED", ["u1", "u1"]);
    const [oldest] = await db.reviewPhoto.findMany({
      where: { reviewId: id },
      orderBy: { createdAt: "asc" },
    });

    await runStatements(readQueueImportedPhotosMigration());

    expect((await rows(id)).map((p) => p.id)).toEqual([oldest.id]);
  });

  it("leaves a url over 2,048 bytes as it is, so the unique index cannot reject the migration", async () => {
    const huge = "https://example.com/" + "写".repeat(700);
    const id = await reviewWithPhotos("IMPORTED", [huge, "u1"]);

    await runStatements(readQueueImportedPhotosMigration());

    const stored = await rows(id);
    const hugeRow = stored.find((p) => p.url === huge)!;
    expect(hugeRow).toMatchObject({ sourceUrl: null, copyStatus: "NONE", legacyVisible: false });
    expect(stored.find((p) => p.url === "u1")).toMatchObject({ copyStatus: "PENDING" });

    // Idempotent: a second run changes nothing.
    await runStatements(readQueueImportedPhotosMigration());
    expect(await rows(id)).toHaveLength(2);
  });

  it("does not delete repeats on reviews that were not imported", async () => {
    const id = await reviewWithPhotos("STOREFRONT", ["u3", "u3"]);

    await runStatements(readQueueImportedPhotosMigration());

    expect((await rows(id)).map((p) => p.url)).toEqual(["u3", "u3"]);
  });

  it("is idempotent, and does not requeue a photo that has moved on", async () => {
    const id = await reviewWithPhotos("IMPORTED", ["u1", "u2"]);
    const migrate = readQueueImportedPhotosMigration();

    await runStatements(migrate);
    await db.reviewPhoto.updateMany({
      where: { reviewId: id, url: "u1" },
      data: { copyStatus: "COPIED", attempts: 2 },
    });
    const afterFirst = await rows(id);
    await runStatements(migrate);

    expect(await rows(id)).toEqual(afterFirst);
  });
});
