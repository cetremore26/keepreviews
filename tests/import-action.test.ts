import { SessionNotFoundError } from "@shopify/shopify-app-remix/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import db from "../app/db.server";
import { setShopPlan } from "../app/models/shop.server";
import { action, loader } from "../app/routes/app.reviews_.import";
import { whenPhotoCopiesIdle } from "../app/services/photo-copy-runner.server";
import { copyPhotosForShop } from "../app/services/photo-copy.server";
import type { ImportResult } from "../app/services/review-import.server";
import { queuedLine } from "../app/utils/photo-card";
import {
  PRODUCT_A,
  SHOP_DOMAIN,
  csv,
  fakeAdmin,
  fakeFilesAdmin,
  resetDatabase,
  widgetFetch,
} from "./helpers";

/**
 * The import page, with only Shopify stood in for: the session, billing and
 * the Admin API behind authenticate.admin, and the offline session the photo
 * runner asks for. The database, the importer, the copy pass, the plan change
 * and the storefront's app proxy are the real ones.
 */
const mocks = vi.hoisted(() => ({ admin: vi.fn(), offline: vi.fn(), scopesQuery: vi.fn() }));
vi.mock("../app/shopify.server", () => ({
  authenticate: { admin: mocks.admin },
  unauthenticated: { admin: mocks.offline },
}));

const HEADER = ["product_handle", "rating", "author_name", "review_text", "photo_urls"];
const photoUrl = (n: number) => `https://example.com/photo-${n}.jpg`;
const cdn = (n: number) => `https://cdn.shopify.com/s/files/1/photo-${n}.jpg?v=1`;

/** A shop on Free as far as Shopify's billing knows. */
const freeBilling = {
  check: async () => ({ hasActivePayment: false, oneTimePurchases: [], appSubscriptions: [] }),
};

function signedIn() {
  mocks.admin.mockResolvedValue({
    session: { shop: SHOP_DOMAIN },
    billing: freeBilling,
    admin: fakeAdmin(),
    scopes: { query: mocks.scopesQuery },
  });
}

function importFile(photos: string, author = "ana") {
  const fileText = csv(HEADER, [[PRODUCT_A.handle, "5", author, "perfect fit", photos]]);
  return action({
    request: new Request("https://keepreviews.test/app/reviews/import", {
      method: "POST",
      body: new URLSearchParams({ marketplace: "LOOX", filename: "reviews.csv", fileText }),
    }),
    params: {},
    context: {},
  } as never) as Promise<{ result?: ImportResult; error?: string }>;
}

beforeEach(async () => {
  await resetDatabase();
  mocks.admin.mockReset();
  mocks.scopesQuery.mockReset();
  mocks.scopesQuery.mockResolvedValue({ granted: ["write_files"], required: [], optional: [] });
  // No offline session: a runner started by the action stops at once, after
  // asking for the session of the shop it was started for.
  mocks.offline.mockReset();
  mocks.offline.mockRejectedValue(new SessionNotFoundError("No session"));
  signedIn();
});

afterAll(async () => {
  await whenPhotoCopiesIdle();
  await resetDatabase();
  await db.$disconnect();
});

describe("the import page's loader", () => {
  it("leaves the photos to the card: no progress, no permission check", async () => {
    const data = (await loader({
      request: new Request("https://keepreviews.test/app/reviews/import"),
      params: {},
      context: {},
    } as never)) as Record<string, unknown>;

    expect(Object.keys(data).sort()).toEqual(["batches", "plan"]);
    expect(mocks.scopesQuery).not.toHaveBeenCalled();
  });
});

describe("the import action", () => {
  it("starts the session's shop's copies when the import queued photos", async () => {
    const { result } = await importFile(`${photoUrl(1)}|${photoUrl(2)}`);
    await whenPhotoCopiesIdle();

    expect(result?.photosQueued).toBe(2);
    expect(queuedLine(result!.photosQueued)).toBe(
      "2 photos were queued to be saved to your Shopify Files.",
    );
    expect(mocks.offline).toHaveBeenCalledTimes(1);
    expect(mocks.offline).toHaveBeenCalledWith(SHOP_DOMAIN);
  });

  it("starts nothing when the import queued no photos", async () => {
    const { result } = await importFile("");
    await whenPhotoCopiesIdle();

    expect(result?.importedCount).toBe(1);
    expect(result?.photosQueued).toBe(0);
    expect(queuedLine(result!.photosQueued)).toBeNull();
    expect(mocks.offline).not.toHaveBeenCalled();
  });
});

describe("an imported photo from Free to Pro", () => {
  it("is copied on Free, hidden there, and shown from Shopify's CDN on Pro", async () => {
    const { result } = await importFile(photoUrl(1));
    await whenPhotoCopiesIdle();
    expect(result?.photosQueued).toBe(1);
    const shop = await db.shop.findUniqueOrThrow({ where: { domain: SHOP_DOMAIN } });
    expect(shop.plan).toBe("FREE");

    // Shopify takes the file, then reports it ready on the next pass.
    const files = fakeFilesAdmin();
    files.setState(photoUrl(1), { fileStatus: "READY", imageUrl: cdn(1) });
    const now = new Date();
    await copyPhotosForShop(shop.id, files, now);
    await copyPhotosForShop(shop.id, files, new Date(now.getTime() + 60 * 60 * 1000));
    expect(await db.reviewPhoto.findFirstOrThrow()).toMatchObject({
      copyStatus: "COPIED",
      url: cdn(1),
    });

    const onFree = await widgetFetch(PRODUCT_A.numericId);
    expect(onFree.reviews).toHaveLength(1);
    expect(onFree.reviews[0].photoUrls).toEqual([]);

    await setShopPlan(SHOP_DOMAIN, "PRO");
    const onPro = await widgetFetch(PRODUCT_A.numericId);
    expect(onPro.reviews[0].photoUrls).toEqual([
      "https://cdn.shopify.com/s/files/1/photo-1.jpg?v=1&width=256",
    ]);
  });
});
