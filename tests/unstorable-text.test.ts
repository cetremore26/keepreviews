import { afterAll, beforeEach, describe, expect, it } from "vitest";
import db from "../app/db.server";
import { importReviewsFromCsv } from "../app/services/review-import.server";
import { action as submitAction } from "../app/routes/apps.proxy.submit";
import {
  PRODUCT_A,
  SHOP_DOMAIN,
  csv,
  fakeAdmin,
  resetDatabase,
  signedProxyUrl,
} from "./helpers";

/**
 * Text Postgres cannot store (a lone surrogate left by truncation, or a NUL)
 * used to make the insert throw: the whole import chunk rolled back and the
 * storefront answered 500. Both paths must now save the review.
 */

const EMOJI = "\u{1F600}"; // two UTF-16 code units
let shopId: string;

beforeEach(async () => {
  await resetDatabase();
  shopId = (await db.shop.create({ data: { domain: SHOP_DOMAIN } })).id;
});

afterAll(async () => {
  await resetDatabase();
  await db.$disconnect();
});

describe("review text Postgres cannot store", () => {
  it("import: an emoji straddling the body limit is dropped, not left half-written", async () => {
    const text = "a".repeat(4999) + EMOJI;
    const result = await importReviewsFromCsv({
      shopId,
      planId: "FREE",
      marketplace: "LOOX",
      fileText: csv(
        ["product_handle", "rating", "author_name", "review_text", "review_date"],
        [
          [PRODUCT_A.handle, "5", "Ana\u0000", text, "2025-03-01"],
          [PRODUCT_A.handle, "4", "Luis", "ok\u0000 fine", "2025-03-02"],
        ],
      ),
      filename: "reviews.csv",
      actor: "test@example.com",
      admin: fakeAdmin(),
    });

    expect(result).toMatchObject({ importedCount: 2, errorCount: 0 });
    const stored = await db.review.findMany({ orderBy: { authorName: "asc" } });
    expect(stored.map((r) => r.authorName)).toEqual(["Ana", "Luis"]);
    expect(stored[0].body).toBe("a".repeat(4999));
    expect(stored[1].body).toBe("ok fine");
  });

  it("storefront: an emoji straddling the body limit is saved without it", async () => {
    const url = signedProxyUrl("/apps/proxy/submit", {});
    const response = await submitAction({
      request: new Request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          productId: PRODUCT_A.numericId,
          rating: 5,
          authorName: "Ana",
          body: "a".repeat(4999) + EMOJI,
        }),
      }),
      params: {},
      context: {},
    } as never);

    expect(response.status).toBe(200);
    const stored = await db.review.findMany();
    expect(stored).toHaveLength(1);
    expect(stored[0].body).toBe("a".repeat(4999));
  });
});
