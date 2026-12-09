import type { PhotoCopyStatus, Prisma } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import db from "../app/db.server";
import { action, loader } from "../app/routes/app.reviews_.import.photos";
import { photoIntent, photoStatus, readFilesGrant } from "../app/services/photo-status.server";
import { SHOP_DOMAIN, resetDatabase } from "./helpers";

// The route reaches Shopify through shopify.server, and the copies through the
// runner: the tests stand in for both, so nothing here calls Shopify.
const mocks = vi.hoisted(() => ({ admin: vi.fn(), startPhotoCopies: vi.fn() }));
vi.mock("../app/shopify.server", () => ({
  authenticate: { admin: mocks.admin },
}));
vi.mock("../app/services/photo-copy-runner.server", () => ({
  startPhotoCopies: mocks.startPhotoCopies,
}));

const OTHER_DOMAIN = "other.myshopify.com";
const GONE_REASON = "The photo no longer exists at its original address.";

let shopId: string;
let otherShopId: string;
let sequence = 0;

async function review(shop = shopId, data: Partial<Prisma.ReviewUncheckedCreateInput> = {}) {
  const created = await db.review.create({
    data: {
      shopId: shop,
      productId: "1",
      productTitle: "Linen Shirt",
      rating: 5,
      authorName: "Ana",
      body: "Lovely",
      source: "IMPORTED",
      importMarketplace: "LOOX",
      ...data,
    },
  });
  return created.id;
}

async function photo(
  reviewId: string,
  copyStatus: PhotoCopyStatus,
  lastError?: string,
  data: Partial<Prisma.ReviewPhotoUncheckedCreateInput> = {},
) {
  const url = `https://example.com/photo-${++sequence}.jpg`;
  const { shopId: shop } = await db.review.findUniqueOrThrow({
    where: { id: reviewId },
    select: { shopId: true },
  });
  const created = await db.reviewPhoto.create({
    data: {
      reviewId,
      shopId: shop,
      url,
      sourceUrl: url,
      copyStatus,
      lastError: lastError ?? null,
      attempts: copyStatus === "FAILED" ? 5 : 0,
      createdAt: new Date(Date.UTC(2026, 11, 1, 10, 0, sequence)),
      ...data,
    },
  });
  return created.id;
}

/** What authenticate.admin hands the route: the session's shop, and the
 *  scopes API whose query() says what the shop has granted. */
function signedIn(
  query: () => Promise<{
    granted: string[];
    required: string[];
    optional: string[];
  }>,
  shop = SHOP_DOMAIN,
) {
  mocks.admin.mockResolvedValue({ session: { shop }, scopes: { query } });
}

const granted = (scopes: string[]) => async () => ({
  granted: scopes,
  required: ["read_products", "read_orders"],
  optional: ["write_files"],
});

const get = (search = "") =>
  loader({
    request: new Request(`https://keepreviews.test/app/reviews/import/photos${search}`),
    params: {},
    context: {},
  } as never);

const post = (intent: string) =>
  action({
    request: new Request("https://keepreviews.test/app/reviews/import/photos", {
      method: "POST",
      body: new URLSearchParams({ intent }),
    }),
    params: {},
    context: {},
  } as never);

beforeEach(async () => {
  await resetDatabase();
  shopId = (await db.shop.create({ data: { domain: SHOP_DOMAIN } })).id;
  otherShopId = (await db.shop.create({ data: { domain: OTHER_DOMAIN } })).id;
  mocks.admin.mockReset();
  mocks.startPhotoCopies.mockReset();
});

afterEach(() => vi.restoreAllMocks());

/** The session's shop as the status needs it, on Pro unless asked otherwise. */
const pro = (id = shopId) => ({ id, plan: "PRO" as const });

afterAll(async () => {
  await resetDatabase();
  await db.$disconnect();
});

describe("photoStatus", () => {
  it("gives the shop's progress and its card, naming the app the photos come from", async () => {
    const id = await review();
    await photo(id, "COPIED");
    await photo(id, "PENDING");
    await photo(id, "SUBMITTED");
    await photo(id, "FAILED", GONE_REASON);
    // Another shop's photos count for nothing here.
    await photo(await review(otherShopId), "PENDING");

    const status = await photoStatus(pro(), true);
    expect(status.progress).toEqual({
      total: 4,
      saved: 1,
      waiting: 2,
      failed: 1,
      failedRecoverable: 0,
      proOnly: 1,
      sources: ["LOOX"],
    });
    expect(status.card).toEqual({
      kind: "saving",
      title: "1 of 4 photos saved to your Shopify Files",
      warning: "Don't uninstall Loox yet: 2 photos still live there.",
      note: null,
    });
    expect(status.failures).toBeUndefined();
  });

  it("warns about failed photos that may still exist only in the previous app", async () => {
    const id = await review();
    await photo(id, "COPIED");
    await photo(id, "FAILED", "Shopify couldn't download the photo.");
    await photo(id, "FAILED", GONE_REASON);

    const status = await photoStatus(pro(), true);
    expect(status.progress).toMatchObject({
      failed: 2,
      failedRecoverable: 1,
      sources: ["LOOX"],
    });
    expect(status.card).toMatchObject({
      kind: "problems",
      warning:
        "Don't uninstall Loox yet: 1 photo couldn't be saved and may still exist only there.",
    });
  });

  it("names no app when the photos come from more than one", async () => {
    await photo(await review(), "PENDING");
    await photo(await review(shopId, { importMarketplace: "JUDGE_ME" }), "PENDING");

    const { card } = await photoStatus(pro(), true);
    expect(card.warning).toBe("Don't uninstall your previous app yet: 2 photos still live there.");
  });

  it("asks for the permission when it is not known to be granted", async () => {
    await photo(await review(), "PENDING");
    expect((await photoStatus(pro(), false)).card.kind).toBe("needs-permission");
    expect((await photoStatus(pro(), null)).card.kind).toBe("needs-permission");
  });

  it("lists the shop's failures only when asked, without a single URL", async () => {
    const id = await review();
    await photo(id, "FAILED", GONE_REASON);
    await photo(id, "COPIED");
    await photo(await review(otherShopId, { authorName: "Bea" }), "FAILED", GONE_REASON);

    const status = await photoStatus(pro(), true, { failures: true });
    expect(status.card.kind).toBe("problems");
    expect(status.failures).toEqual({
      rows: [
        {
          id: expect.any(String),
          author: "Ana",
          productTitle: "Linen Shirt",
          reason: GONE_REASON,
        },
      ],
      more: false,
    });
    expect(JSON.stringify(status)).not.toMatch(/https?:/);
  });
});

describe("photoIntent", () => {
  it("retries only the shop's own failed photos, and starts copying them", async () => {
    const mine = await photo(await review(), "FAILED", GONE_REASON);
    const theirs = await photo(await review(otherShopId), "FAILED", GONE_REASON);

    expect(await photoIntent(shopId, SHOP_DOMAIN, "retry")).toEqual({
      retried: 1,
    });

    expect(await db.reviewPhoto.findUniqueOrThrow({ where: { id: mine } })).toMatchObject({
      copyStatus: "PENDING",
      attempts: 0,
      lastError: null,
    });
    expect(await db.reviewPhoto.findUniqueOrThrow({ where: { id: theirs } })).toMatchObject({
      copyStatus: "FAILED",
      attempts: 5,
      lastError: GONE_REASON,
    });
    expect(mocks.startPhotoCopies).toHaveBeenCalledTimes(1);
    expect(mocks.startPhotoCopies).toHaveBeenCalledWith(SHOP_DOMAIN);
  });

  it("starts nothing when there was nothing to retry", async () => {
    await photo(await review(otherShopId), "FAILED", GONE_REASON);
    expect(await photoIntent(shopId, SHOP_DOMAIN, "retry")).toEqual({
      retried: 0,
    });
    expect(mocks.startPhotoCopies).not.toHaveBeenCalled();
  });

  it("starts the shop's copies when asked to", async () => {
    expect(await photoIntent(shopId, SHOP_DOMAIN, "start")).toEqual({
      started: true,
    });
    expect(mocks.startPhotoCopies).toHaveBeenCalledWith(SHOP_DOMAIN);
  });

  it("refuses anything else", async () => {
    expect(await photoIntent(shopId, SHOP_DOMAIN, "delete")).toBeNull();
    expect(mocks.startPhotoCopies).not.toHaveBeenCalled();
  });
});

describe("readFilesGrant", () => {
  it("says whether write_files is granted", async () => {
    expect(
      await readFilesGrant({
        query: granted(["read_products", "write_files"]),
      }),
    ).toBe(true);
    expect(await readFilesGrant({ query: granted(["read_products"]) })).toBe(false);
  });

  it("does not know when the query fails, and logs only the error's class", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    class GraphqlQueryError extends Error {}
    const failing = async () => {
      throw new GraphqlQueryError("https://example.com/secret-photo.jpg");
    };
    expect(await readFilesGrant({ query: failing })).toBeNull();
    expect(logged).toHaveBeenCalledTimes(1);
    const line = logged.mock.calls.flat().join(" ");
    expect(line).toContain("GraphqlQueryError");
    expect(line).not.toContain("example.com");
  });

  it("lets the library's redirects through", async () => {
    const redirect = new Response(null, {
      status: 302,
      headers: { Location: "/auth/login" },
    });
    await expect(
      readFilesGrant({
        query: async () => {
          throw redirect;
        },
      }),
    ).rejects.toBe(redirect);
  });

  it("lets a 401 with the reauthorize header through, untouched", async () => {
    const reauth = new Response(null, {
      status: 401,
      headers: { "X-Shopify-API-Request-Failure-Reauthorize-Url": "/auth/session-token" },
    });
    await expect(
      readFilesGrant({
        query: async () => {
          throw reauth;
        },
      }),
    ).rejects.toBe(reauth);
  });

  it("still answers null for a 401 without the header", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(
      await readFilesGrant({
        query: async () => {
          throw new Response(null, { status: 401 });
        },
      }),
    ).toBeNull();
  });
});

describe("the progress route", () => {
  it("polls the session's shop and starts its copies while photos wait", async () => {
    signedIn(granted(["read_products", "read_orders", "write_files"]));
    await photo(await review(), "PENDING");
    await photo(await review(otherShopId), "COPIED");

    const status = await get();
    expect(status.progress).toMatchObject({ total: 1, waiting: 1 });
    expect(status.card.kind).toBe("saving");
    expect(status.failures).toBeUndefined();
    expect(mocks.startPhotoCopies).toHaveBeenCalledWith(SHOP_DOMAIN);
  });

  it("starts nothing when nothing is waiting, or the permission is known to be missing", async () => {
    signedIn(granted(["read_products", "read_orders", "write_files"]));
    await photo(await review(), "COPIED");
    expect((await get()).card.kind).toBe("done");

    signedIn(granted(["read_products", "read_orders"]));
    await photo(await review(), "PENDING");
    expect((await get()).card.kind).toBe("needs-permission");
    expect(mocks.startPhotoCopies).not.toHaveBeenCalled();
  });

  it("shows waiting photos as needing the permission when it cannot be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    signedIn(async () => {
      throw new TypeError("fetch failed");
    });
    await photo(await review(), "PENDING");
    await photo(await review(), "COPIED");

    const status = await get();
    expect(status.card.kind).toBe("needs-permission");
    expect(status.card.title).not.toMatch(/^All /);
    // Unknown is not "no": the runner checks for itself before copying.
    expect(mocks.startPhotoCopies).toHaveBeenCalledWith(SHOP_DOMAIN);
  });

  it("speaks of the previous app for photos from an unnamed review app", async () => {
    signedIn(granted(["write_files"]));
    await photo(await review(shopId, { importMarketplace: "OTHER" }), "PENDING");
    await photo(await review(shopId, { importMarketplace: "OTHER" }), "PENDING");

    expect((await get()).card.warning).toBe(
      "Don't uninstall your previous app yet: 2 photos still live there.",
    );
  });

  it("says nothing of uninstalling for photos from a marketplace", async () => {
    signedIn(granted(["write_files"]));
    await photo(await review(shopId, { importMarketplace: "ALIEXPRESS" }), "PENDING");

    expect((await get()).card.warning).toBe("1 photo still lives only at its original address.");
  });

  it("tells a shop on Free that the photos it saved appear on the Pro plan", async () => {
    signedIn(granted(["write_files"]));
    const id = await review();
    // Kept from a downgrade, and shown before copying existed: both on show.
    await photo(id, "COPIED", undefined, { keepVisible: true });
    await photo(id, "COPIED", undefined, { legacyVisible: true });
    expect((await get()).card).toMatchObject({ kind: "done", note: null });

    // Copied while on Free: on show only once the shop is on Pro.
    await photo(id, "COPIED");
    const status = await get();
    expect(status.progress.proOnly).toBe(1);
    expect(status.card).toMatchObject({
      kind: "done",
      title: "All 3 photos are saved in your Shopify Files.",
      note: "Photos saved while on the Free plan appear on your storefront on Pro.",
    });

    await db.shop.update({ where: { id: shopId }, data: { plan: "PRO" } });
    expect((await get()).card.note).toBeNull();
  });

  it("lists the failures when asked for them", async () => {
    signedIn(granted(["write_files"]));
    await photo(await review(), "FAILED", GONE_REASON);
    const status = await get("?failures=1");
    expect(status.failures?.rows).toHaveLength(1);
    expect(status.failures?.more).toBe(false);
  });

  it("says there are more failures only past the 200 it lists", async () => {
    signedIn(granted(["write_files"]));
    const id = await review();
    const fail = (count: number) =>
      db.reviewPhoto.createMany({
        data: Array.from({ length: count }, () => {
          const url = `https://example.com/photo-${++sequence}.jpg`;
          return { reviewId: id, shopId, url, sourceUrl: url, copyStatus: "FAILED" as const };
        }),
      });

    await fail(200);
    const exactly = await get("?failures=1");
    expect(exactly.failures?.rows).toHaveLength(200);
    expect(exactly.failures?.more).toBe(false);

    await fail(1);
    const past = await get("?failures=1");
    expect(past.failures?.rows).toHaveLength(200);
    expect(past.failures?.more).toBe(true);
  });

  it("answers what the import page's loader used to give the card", async () => {
    // The page's loader no longer reads the progress or the permission: the
    // card asks this route on mount, and must get what it got before.
    const id = await review();
    await photo(id, "COPIED");
    await photo(id, "PENDING");
    await photo(id, "FAILED", "Shopify couldn't download the photo.");
    await photo(await review(otherShopId), "PENDING");
    const shop = await db.shop.findUniqueOrThrow({ where: { id: shopId } });
    expect(shop.plan).toBe("FREE");

    signedIn(granted(["read_products", "write_files"]));
    expect(await get()).toEqual(await photoStatus(shop, true));
    signedIn(granted(["read_products"]));
    expect(await get()).toEqual(await photoStatus(shop, false));
    vi.spyOn(console, "error").mockImplementation(() => {});
    signedIn(async () => {
      throw new TypeError("fetch failed");
    });
    expect(await get()).toEqual(await photoStatus(shop, null));
  });

  it("retries the session's shop only", async () => {
    signedIn(granted(["write_files"]), OTHER_DOMAIN);
    const mine = await photo(await review(), "FAILED", GONE_REASON);
    const theirs = await photo(await review(otherShopId), "FAILED", GONE_REASON);

    expect(await post("retry")).toEqual({ retried: 1 });
    expect((await db.reviewPhoto.findUniqueOrThrow({ where: { id: theirs } })).copyStatus).toBe(
      "PENDING",
    );
    expect((await db.reviewPhoto.findUniqueOrThrow({ where: { id: mine } })).copyStatus).toBe(
      "FAILED",
    );
    expect(mocks.startPhotoCopies).toHaveBeenCalledWith(OTHER_DOMAIN);
  });

  it("answers an unknown intent with 400", async () => {
    signedIn(granted(["write_files"]));
    const response = (await post("delete")) as unknown as Response;
    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(400);
  });
});
