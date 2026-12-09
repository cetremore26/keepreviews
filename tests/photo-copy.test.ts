import type { ImportMarketplace, Prisma } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import db from "../app/db.server";
import {
  classifyCopyFailure,
  copyPhotosForShop,
  listPhotoFailures,
  photoProgress,
  retryFailedPhotos,
} from "../app/services/photo-copy.server";
import { listAllReviewsForExport } from "../app/services/reviews.server";
import { FilesError } from "../app/services/shopify-files.server";
import { SHOP_DOMAIN, fakeFilesAdmin, leaveHonestStatistics, resetDatabase } from "./helpers";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const T0 = new Date("2026-12-02T10:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

const GONE_REASON = "The photo no longer exists at its original address.";
const UNSUPPORTED_REASON = "The file isn't a supported image.";
const TOO_LARGE_REASON = "The image is too large for Shopify.";
const REFUSED_REASON = "The original site refused the download.";
const OTHER_REASON = "Shopify couldn't download the photo.";

type Fake = ReturnType<typeof fakeFilesAdmin>;
type Pass = Awaited<ReturnType<typeof copyPhotosForShop>>;

let shopId: string;
let otherShopId: string;
let sequence = 0;

const source = (n: number | string) => `https://example.com/photo-${n}.jpg`;
const cdn = (n: number | string) => `https://cdn.shopify.com/s/files/1/photo-${n}.jpg?v=1`;

async function review(
  shop = shopId,
  data: Partial<Prisma.ReviewUncheckedCreateInput> = {},
) {
  const created = await db.review.create({
    data: {
      shopId: shop,
      productId: "1",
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

/** An imported photo waiting to be copied, unless `data` says otherwise. Each
 *  one is a second newer than the one before, so "oldest first" is testable. */
async function photo(
  reviewId: string,
  n: number | string,
  data: Partial<Prisma.ReviewPhotoUncheckedCreateInput> = {},
) {
  const { shopId: shop } = await db.review.findUniqueOrThrow({
    where: { id: reviewId },
    select: { shopId: true },
  });
  const created = await db.reviewPhoto.create({
    data: {
      reviewId,
      shopId: shop,
      url: source(n),
      sourceUrl: source(n),
      copyStatus: "PENDING",
      createdAt: at(-24 * HOUR + ++sequence * SECOND),
      ...data,
    },
  });
  return created.id;
}

const row = (id: string) => db.reviewPhoto.findUniqueOrThrow({ where: { id } });
const allRows = () => db.reviewPhoto.findMany({ orderBy: { id: "asc" } });

const ready = (admin: Fake, n: number | string) =>
  admin.setState(source(n), { fileStatus: "READY", imageUrl: cdn(n) });
const httpFailure = (admin: Fake, n: number | string, status: number) =>
  admin.setState(source(n), {
    fileStatus: "FAILED",
    errors: [
      {
        code: "UNKNOWN",
        details: `The file could not be read (Unsuccessful HTTP response code: ${status}, reason: Nope) - ${source(n)}`,
        message: "Media processing failed",
      },
    ],
  });

/** Puts a step before or after Shopify handles each call of one kind. A
 *  Response returned by the step replaces Shopify's answer. */
function intercept(
  admin: Fake,
  operation: "accessScopes" | "fileCreate" | "fileDelete" | "nodes(",
  step: (call: number) => Response | void | Promise<Response | void>,
  when: "before" | "after" = "before",
) {
  let call = 0;
  return {
    graphql: async (
      query: string,
      opts?: { variables?: Record<string, unknown> },
    ) => {
      if (!query.includes(operation)) return admin.graphql(query, opts);
      const n = ++call;
      if (when === "before") return (await step(n)) ?? admin.graphql(query, opts);
      const answer = await admin.graphql(query, opts);
      return (await step(n)) ?? answer;
    },
  };
}

const serverError = () => new Response("oops", { status: 500 });
const graphqlError = (code: "THROTTLED" | "ACCESS_DENIED") =>
  Response.json({ errors: [{ message: code, extensions: { code } }] });

beforeEach(async () => {
  await resetDatabase();
  shopId = (await db.shop.create({ data: { domain: SHOP_DOMAIN } })).id;
  otherShopId = (await db.shop.create({ data: { domain: "other.myshopify.com" } })).id;
});

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  await resetDatabase();
  // The large-shop test's bloat and statistics would mislead whatever runs
  // next.
  await db.$executeRaw`REINDEX TABLE "Review"`;
  await db.$executeRaw`REINDEX TABLE "ReviewPhoto"`;
  // Then a few rows of mixed copyStatus are analysed and deleted, so the
  // statistics do not say "one status only".
  await leaveHonestStatistics();
  await db.$disconnect();
});

describe("classifyCopyFailure", () => {
  const http = (status: number, url = "https://example.com/a.jpg") =>
    `The file does not exist (Unsuccessful HTTP response code: ${status}, reason: Not Found) - ${url}`;

  it.each([
    ["UNKNOWN", http(404), true, GONE_REASON],
    ["UNKNOWN", http(410), true, GONE_REASON],
    ["UNKNOWN", http(401), false, REFUSED_REASON],
    ["UNKNOWN", http(403), false, REFUSED_REASON],
    ["UNKNOWN", http(429), false, OTHER_REASON],
    ["UNKNOWN", http(503), false, OTHER_REASON],
    [null, null, false, OTHER_REASON],
    ["UNKNOWN", null, false, OTHER_REASON],
    ["SOMETHING_NEW", "no idea", false, OTHER_REASON],
    ["FILE_STORAGE_LIMIT_EXCEEDED", null, false, OTHER_REASON],
    ["MEDIA_TIMEOUT_ERROR", null, false, OTHER_REASON],
    ["UNSUPPORTED_IMAGE_FILE_TYPE", "(text/html) is not a recognized format", true, UNSUPPORTED_REASON],
    ["INVALID_IMAGE_FILE_SIZE", null, true, TOO_LARGE_REASON],
    ["INVALID_IMAGE_RESOLUTION", null, true, TOO_LARGE_REASON],
    ["INVALID_IMAGE_ASPECT_RATIO", null, true, TOO_LARGE_REASON],
  ])("%s, %s -> final %s", (code, details, final, reason) => {
    expect(classifyCopyFailure(code, details)).toEqual({ final, reason });
  });

  it("reads the HTTP code from Shopify's words, not from a number in the URL", () => {
    expect(
      classifyCopyFailure("UNKNOWN", http(503, "https://example.com/404/410.jpg")),
    ).toEqual({ final: false, reason: OTHER_REASON });
    expect(
      classifyCopyFailure("UNKNOWN", "Timed out - https://example.com/404.jpg"),
    ).toEqual({ final: false, reason: OTHER_REASON });
    expect(
      classifyCopyFailure("UNKNOWN", http(404, "https://example.com/503.jpg")),
    ).toEqual({ final: true, reason: GONE_REASON });
  });
});

describe("a copy pass", () => {
  it("copies a photo", async () => {
    const admin = fakeFilesAdmin();
    const id = await photo(await review(), 1);

    expect(await copyPhotosForShop(shopId, admin, T0)).toEqual({
      blocked: false,
      submitted: 1,
      copied: 0,
      failed: 0,
      waiting: 1,
      nextAt: at(5 * SECOND),
    });
    expect(await row(id)).toMatchObject({
      copyStatus: "SUBMITTED",
      url: source(1),
      sourceUrl: source(1),
      shopifyFileId: admin.idsFor(source(1))[0],
      submittedAt: T0,
      nextAttemptAt: at(5 * SECOND),
      attempts: 0,
    });

    ready(admin, 1);
    // Not before its first check is due.
    await copyPhotosForShop(shopId, admin, at(5 * SECOND - 1));
    expect(admin.calls.read).toBe(0);

    expect(await copyPhotosForShop(shopId, admin, at(5 * SECOND))).toEqual({
      blocked: false,
      submitted: 0,
      copied: 1,
      failed: 0,
      waiting: 0,
      nextAt: null,
    });
    expect(await row(id)).toMatchObject({
      copyStatus: "COPIED",
      url: cdn(1),
      sourceUrl: source(1),
      nextAttemptAt: null,
      lastError: null,
    });
    expect(admin.deletedIds).toEqual([]);
  });

  it("never counts an uploaded file as saved", async () => {
    const admin = fakeFilesAdmin();
    await photo(await review(), 1);

    await copyPhotosForShop(shopId, admin, T0);
    expect(await photoProgress(shopId)).toMatchObject({ total: 1, saved: 0, waiting: 1 });

    admin.setState(source(1), { fileStatus: "PROCESSING" });
    await copyPhotosForShop(shopId, admin, at(5 * SECOND));
    expect(await photoProgress(shopId)).toMatchObject({ total: 1, saved: 0, waiting: 1 });
  });

  it("has nothing to do, and says so, when no photo is waiting", async () => {
    const admin = fakeFilesAdmin();
    await photo(await review(), 1, { copyStatus: "COPIED" });
    await photo(await review(), 2, { copyStatus: "FAILED" });

    expect(await copyPhotosForShop(shopId, admin, T0)).toEqual({
      blocked: false,
      submitted: 0,
      copied: 0,
      failed: 0,
      waiting: 0,
      nextAt: null,
    });
    expect(admin.calls.create + admin.calls.read).toBe(0);
  });

  it("sends 50 photos a pass, oldest first, and checks 100", async () => {
    const admin = fakeFilesAdmin();
    const reviewId = await review();
    const read: number[] = [];
    const counting = {
      graphql: async (query: string, opts?: { variables?: Record<string, unknown> }) => {
        if (query.includes("nodes(")) read.push((opts!.variables!.ids as string[]).length);
        return admin.graphql(query, opts);
      },
    };
    // Newest first in insertion order, so only createdAt can put them right.
    await db.reviewPhoto.createMany({
      data: Array.from({ length: 51 }, (_, i) => ({
        reviewId,
        shopId,
        url: source(i),
        sourceUrl: source(i),
        copyStatus: "PENDING" as const,
        createdAt: at(-i * SECOND),
      })),
    });
    await db.reviewPhoto.createMany({
      data: Array.from({ length: 101 }, (_, i) => ({
        reviewId,
        shopId,
        url: source(`s${i}`),
        sourceUrl: source(`s${i}`),
        copyStatus: "SUBMITTED" as const,
        shopifyFileId: `gid://shopify/MediaImage/9${i}`,
        submittedAt: T0,
        nextAttemptAt: T0,
      })),
    });

    await copyPhotosForShop(shopId, counting, T0);

    expect(admin.createBatches).toEqual([50]);
    expect([...admin.files.values()].map((f) => f.sourceUrl)).toEqual(
      Array.from({ length: 50 }, (_, i) => source(50 - i)),
    );
    expect(read).toEqual([100]);
  });

  it("keeps checking a slow file, less and less often", async () => {
    const admin = fakeFilesAdmin();
    const id = await photo(await review(), 1);
    await copyPhotosForShop(shopId, admin, T0);

    await copyPhotosForShop(shopId, admin, at(5 * SECOND));
    expect((await row(id)).nextAttemptAt).toEqual(at(10 * SECOND));
    await copyPhotosForShop(shopId, admin, at(40 * SECOND));
    expect((await row(id)).nextAttemptAt).toEqual(at(80 * SECOND));
    await copyPhotosForShop(shopId, admin, at(HOUR));
    expect(await row(id)).toMatchObject({
      copyStatus: "SUBMITTED",
      attempts: 0,
      nextAttemptAt: at(HOUR + 10 * MINUTE),
    });
  });

  it("reports when the next photo is due", async () => {
    const admin = fakeFilesAdmin();
    const reviewId = await review();
    await photo(reviewId, 1, { nextAttemptAt: at(HOUR) });
    await photo(reviewId, 2, {
      copyStatus: "SUBMITTED",
      shopifyFileId: "gid://shopify/MediaImage/1",
      nextAttemptAt: at(MINUTE),
    });
    expect(await copyPhotosForShop(shopId, admin, T0)).toMatchObject({
      waiting: 2,
      nextAt: at(MINUTE),
    });

    // Photos nobody has tried yet are due now, not "never".
    await db.reviewPhoto.createMany({
      data: Array.from({ length: 51 }, (_, i) => ({
        reviewId,
        shopId,
        url: source(`n${i}`),
        sourceUrl: source(`n${i}`),
        copyStatus: "PENDING" as const,
      })),
    });
    expect(await copyPhotosForShop(shopId, admin, T0)).toMatchObject({
      waiting: 53,
      nextAt: T0,
    });
  });

  it("ignores photos that have no original URL", async () => {
    const admin = fakeFilesAdmin();
    const reviewId = await review();
    await photo(reviewId, 1, { sourceUrl: null });
    await photo(reviewId, 2, { sourceUrl: null, copyStatus: "SUBMITTED" });
    await photo(reviewId, 3, { sourceUrl: null, copyStatus: "FAILED" });
    const before = await allRows();

    expect(await copyPhotosForShop(shopId, admin, T0)).toMatchObject({
      submitted: 0,
      waiting: 0,
      nextAt: null,
    });
    expect(await photoProgress(shopId)).toEqual({
      total: 0,
      saved: 0,
      waiting: 0,
      failed: 0,
      failedRecoverable: 0,
      proOnly: 0,
      sources: [],
    });
    expect(await listPhotoFailures(shopId)).toEqual({ rows: [], more: false });
    expect(await retryFailedPhotos(shopId)).toBe(0);
    expect(await allRows()).toEqual(before);
  });

  it("never touches the original URL, whatever happens", async () => {
    const admin = fakeFilesAdmin();
    const reviewId = await review();
    const ids: string[] = [];
    for (const n of [1, 2, 3, 4]) ids.push(await photo(reviewId, n));
    admin.refuseSource(source(4));
    ready(admin, 1);
    httpFailure(admin, 2, 404);
    httpFailure(admin, 3, 503);
    await copyPhotosForShop(shopId, admin, T0);
    await copyPhotosForShop(shopId, admin, at(5 * SECOND));

    const rows = await Promise.all(ids.map(row));
    expect(rows.map((p) => p.copyStatus)).toEqual(["COPIED", "FAILED", "PENDING", "FAILED"]);
    expect(rows.map((p) => p.sourceUrl)).toEqual([1, 2, 3, 4].map(source));
    // `url` moves only together with COPIED.
    expect(rows.map((p) => p.url)).toEqual([cdn(1), source(2), source(3), source(4)]);
  });
});

describe("two passes", () => {
  it("at once submit each photo once", async () => {
    const admin = fakeFilesAdmin();
    const reviewId = await review();
    await db.reviewPhoto.createMany({
      data: Array.from({ length: 60 }, (_, i) => ({
        reviewId,
        shopId,
        url: source(i),
        sourceUrl: source(i),
        copyStatus: "PENDING" as const,
      })),
    });
    let inner: Pass | undefined;
    admin.control.onFileCreate = async () => {
      admin.control.onFileCreate = undefined;
      inner = await copyPhotosForShop(shopId, admin, T0);
    };

    const outer = await copyPhotosForShop(shopId, admin, T0);

    expect([outer.submitted, inner?.submitted]).toEqual([50, 10]);
    expect([...admin.createBatches].sort()).toEqual([10, 50]);
    for (let i = 0; i < 60; i++) expect(admin.idsFor(source(i))).toHaveLength(1);
    expect(await db.reviewPhoto.count({ where: { copyStatus: "SUBMITTED" } })).toBe(60);
  });

  // Waiting would last until the transaction below times out, and fail it. The
  // time allowed is generous because opening a connection can take seconds.
  it("skip a photo another transaction has locked instead of waiting for it", async () => {
    const admin = fakeFilesAdmin();
    const reviewId = await review();
    const locked = await photo(reviewId, 1);
    const free = await photo(reviewId, 2);

    const pass = await db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "ReviewPhoto" WHERE "id" = ${locked} FOR UPDATE`;
        return copyPhotosForShop(shopId, admin, T0);
      },
      { timeout: 8000 },
    );

    expect(pass.submitted).toBe(1);
    expect((await row(free)).copyStatus).toBe("SUBMITTED");
    expect((await row(locked)).copyStatus).toBe("PENDING");
  }, 15_000);

  it("a claimed photo is left to its pass for 10 minutes", async () => {
    const admin = fakeFilesAdmin();
    await photo(await review(), 1);
    const passes: Pass[] = [];
    admin.control.onFileCreate = async () => {
      admin.control.onFileCreate = undefined;
      passes.push(await copyPhotosForShop(shopId, admin, at(10 * MINUTE - 1)));
      passes.push(await copyPhotosForShop(shopId, admin, at(10 * MINUTE)));
    };

    await copyPhotosForShop(shopId, admin, T0);

    expect(passes[0]).toMatchObject({ submitted: 0, waiting: 1, nextAt: at(10 * MINUTE) });
    expect(passes[1]).toMatchObject({ submitted: 1 });
  });

  it("a slow submission does not replace what a later pass submitted", async () => {
    const admin = fakeFilesAdmin();
    const id = await photo(await review(), 1);
    admin.control.onFileCreate = async () => {
      admin.control.onFileCreate = undefined;
      await copyPhotosForShop(shopId, admin, at(11 * MINUTE));
    };

    const slow = await copyPhotosForShop(shopId, admin, T0);

    expect(slow.submitted).toBe(0);
    // The photo still exists, so its file is not one to erase.
    expect(await db.storageDeletion.count()).toBe(0);
    // The inner pass created its file first.
    expect(await row(id)).toMatchObject({
      copyStatus: "SUBMITTED",
      shopifyFileId: admin.idsFor(source(1))[0],
      submittedAt: at(11 * MINUTE),
    });
  });

  it("a slow submission does not undo a later pass's failed attempt", async () => {
    const fake = fakeFilesAdmin();
    const id = await photo(await review(), 1);
    const broken = intercept(fake, "fileCreate", serverError);
    fake.control.onFileCreate = async () => {
      fake.control.onFileCreate = undefined;
      await copyPhotosForShop(shopId, broken, at(11 * MINUTE));
    };

    const slow = await copyPhotosForShop(shopId, fake, T0);

    expect(slow.submitted).toBe(0);
    expect(await row(id)).toMatchObject({
      copyStatus: "PENDING",
      attempts: 1,
      shopifyFileId: null,
      nextAttemptAt: at(12 * MINUTE),
    });
  });

  it.each([
    ["rejected", undefined],
    ["throttled", () => graphqlError("THROTTLED")],
    ["denied", () => graphqlError("ACCESS_DENIED")],
    ["broken", serverError],
  ])("a slow submission that is %s does not touch what a later pass did", async (_, answer) => {
    const admin = fakeFilesAdmin();
    const id = await photo(await review(), 1);
    const slowAdmin = intercept(admin, "fileCreate", async () => {
      await copyPhotosForShop(shopId, admin, at(11 * MINUTE));
      admin.refuseSource(source(1));
      return answer?.();
    });

    expect(await copyPhotosForShop(shopId, slowAdmin, T0)).toMatchObject({ failed: 0 });

    expect(await row(id)).toMatchObject({
      copyStatus: "SUBMITTED",
      attempts: 0,
      lastError: null,
      submittedAt: at(11 * MINUTE),
      nextAttemptAt: at(11 * MINUTE + 5 * SECOND),
    });
  });

  it("a slow check does not undo a copy a later pass finished", async () => {
    const admin = fakeFilesAdmin();
    const id = await photo(await review(), 1);
    await copyPhotosForShop(shopId, admin, T0);
    httpFailure(admin, 1, 404);
    const slowAdmin = intercept(
      admin,
      "nodes(",
      async () => {
        ready(admin, 1);
        await copyPhotosForShop(shopId, admin, at(11 * MINUTE));
      },
      "after",
    );

    const slow = await copyPhotosForShop(shopId, slowAdmin, at(5 * SECOND));

    expect(slow).toMatchObject({ copied: 0, failed: 0 });
    expect(await row(id)).toMatchObject({ copyStatus: "COPIED", url: cdn(1) });
    // And it must not delete the file the photo now lives in.
    expect(admin.deletedIds).toEqual([]);
  });

  it("a slow check does not overrule a later check of the same file", async () => {
    const admin = fakeFilesAdmin();
    const id = await photo(await review(), 1);
    await copyPhotosForShop(shopId, admin, T0);
    httpFailure(admin, 1, 404);
    const slowAdmin = intercept(
      admin,
      "nodes(",
      async () => {
        admin.setState(source(1), { fileStatus: "PROCESSING", errors: [] });
        await copyPhotosForShop(shopId, admin, at(11 * MINUTE));
      },
      "after",
    );

    await copyPhotosForShop(shopId, slowAdmin, at(5 * SECOND));

    expect(await row(id)).toMatchObject({ copyStatus: "SUBMITTED", attempts: 0 });
  });

  // Each of the lease, the status and the file id is checked on its own, so
  // that none of them depends on the others to protect a newer result.
  it("writes a result only while the photo has the status it was claimed with", async () => {
    const admin = fakeFilesAdmin();
    const id = await photo(await review(), 1);
    admin.control.onFileCreate = async () => {
      await db.reviewPhoto.update({ where: { id }, data: { copyStatus: "FAILED" } });
    };

    expect(await copyPhotosForShop(shopId, admin, T0)).toMatchObject({ submitted: 0 });
    expect(await row(id)).toMatchObject({ copyStatus: "FAILED", shopifyFileId: null });
  });

  it("writes a check only while the photo has the file it was claimed with", async () => {
    const fake = fakeFilesAdmin();
    const id = await photo(await review(), 1);
    await copyPhotosForShop(shopId, fake, T0);
    ready(fake, 1);
    const admin = intercept(
      fake,
      "nodes(",
      async () => {
        await db.reviewPhoto.update({
          where: { id },
          data: { shopifyFileId: "gid://shopify/MediaImage/other" },
        });
      },
      "after",
    );

    expect(await copyPhotosForShop(shopId, admin, at(5 * SECOND))).toMatchObject({ copied: 0 });
    expect(await row(id)).toMatchObject({ copyStatus: "SUBMITTED", url: source(1) });
  });

  it("a slow check does not mark a photo copied from a file it was replaced by", async () => {
    const admin = fakeFilesAdmin();
    const id = await photo(await review(), 1);
    await copyPhotosForShop(shopId, admin, T0);
    const [firstFile] = admin.idsFor(source(1));
    ready(admin, 1);
    const slowAdmin = intercept(
      admin,
      "nodes(",
      async () => {
        admin.removeFile(firstFile);
        admin.setState(source(1), { fileStatus: "UPLOADED", imageUrl: null });
        await copyPhotosForShop(shopId, admin, at(11 * MINUTE)); // gone
        await copyPhotosForShop(shopId, admin, at(13 * MINUTE)); // sent again
      },
      "after",
    );

    await copyPhotosForShop(shopId, slowAdmin, at(5 * SECOND));

    expect(await row(id)).toMatchObject({
      copyStatus: "SUBMITTED",
      url: source(1),
      shopifyFileId: admin.idsFor(source(1))[0],
    });
  });
});

describe("permission", () => {
  const seed = async () => {
    const reviewId = await review();
    await photo(reviewId, 1);
    await photo(reviewId, 2, {
      copyStatus: "SUBMITTED",
      shopifyFileId: "gid://shopify/MediaImage/1",
      submittedAt: at(-48 * HOUR),
      nextAttemptAt: at(-HOUR),
    });
    // What the old version of the app imports during a deploy.
    await photo(reviewId, 3, { copyStatus: "NONE", sourceUrl: null });
    return allRows();
  };

  it("without the permission nothing changes", async () => {
    const admin = fakeFilesAdmin({ scopes: ["read_files"] });
    const before = await seed();

    expect(await copyPhotosForShop(shopId, admin, T0)).toMatchObject({
      blocked: true,
      submitted: 0,
      copied: 0,
      failed: 0,
      waiting: 2,
    });

    expect(await allRows()).toEqual(before);
    expect(admin.calls.total).toBe(1);
  });

  it("is blocked when Shopify refuses to say what the permissions are", async () => {
    const before = await seed();
    const admin = intercept(fakeFilesAdmin(), "accessScopes", () =>
      graphqlError("ACCESS_DENIED"),
    );

    expect(await copyPhotosForShop(shopId, admin, T0)).toMatchObject({
      blocked: true,
      waiting: 2,
    });
    expect(await allRows()).toEqual(before);
  });

  it("does nothing yet, and says when to come back, when that question is throttled", async () => {
    const admin = fakeFilesAdmin();
    const before = await seed();
    admin.throttleCall(1);

    expect(await copyPhotosForShop(shopId, admin, T0)).toEqual({
      blocked: false,
      submitted: 0,
      copied: 0,
      failed: 0,
      waiting: 2,
      nextAt: at(MINUTE),
    });
    expect(await allRows()).toEqual(before);
    expect(admin.calls.total).toBe(1);
  });

  it("changes nothing when that question fails for any other reason", async () => {
    const before = await seed();
    const admin = intercept(fakeFilesAdmin(), "accessScopes", serverError);

    await expect(copyPhotosForShop(shopId, admin, T0)).rejects.toBeInstanceOf(FilesError);
    expect(await allRows()).toEqual(before);
  });

  it("losing the permission mid-pass spends no attempts", async () => {
    const fake = fakeFilesAdmin();
    const id = await photo(await review(), 1);
    const admin = intercept(fake, "fileCreate", () => {
      fake.control.scopes = [];
    });

    expect(await copyPhotosForShop(shopId, admin, T0)).toMatchObject({
      blocked: true,
      submitted: 0,
      failed: 0,
      waiting: 1,
    });
    expect(await row(id)).toMatchObject({
      copyStatus: "PENDING",
      attempts: 0,
      lastError: null,
    });

    // Granted again: the photo is due at once, not when the lease runs out.
    fake.control.scopes = ["write_files"];
    expect(await copyPhotosForShop(shopId, fake, at(SECOND))).toMatchObject({ submitted: 1 });
  });

  it("keeps what Shopify accepted before the permission was lost", async () => {
    const admin = fakeFilesAdmin();
    const reviewId = await review();
    const ids: string[] = [];
    for (const n of [1, 2, 3]) ids.push(await photo(reviewId, n));
    admin.refuseSource(source(3)); // makes the batch go one by one
    admin.control.onFileCreate = () => {
      // The batch is call 1, photo 1 alone is call 2, photo 2 is denied.
      if (admin.calls.create === 2) admin.control.scopes = [];
    };

    expect(await copyPhotosForShop(shopId, admin, T0)).toMatchObject({
      blocked: true,
      submitted: 1,
      failed: 0,
      waiting: 3,
    });
    expect(await row(ids[0])).toMatchObject({
      copyStatus: "SUBMITTED",
      shopifyFileId: admin.idsFor(source(1))[0],
    });
    for (const id of ids.slice(1)) {
      expect(await row(id)).toMatchObject({
        copyStatus: "PENDING",
        attempts: 0,
        nextAttemptAt: null,
      });
    }
  });

  it("losing the permission while checking spends no attempts", async () => {
    const fake = fakeFilesAdmin();
    const id = await photo(await review(), 1);
    await copyPhotosForShop(shopId, fake, T0);
    const admin = intercept(fake, "nodes(", () => graphqlError("ACCESS_DENIED"));
    const late = at(25 * HOUR); // even for a photo that has waited a day

    expect(await copyPhotosForShop(shopId, admin, late)).toMatchObject({
      blocked: true,
      waiting: 1,
    });
    expect(await row(id)).toMatchObject({
      copyStatus: "SUBMITTED",
      attempts: 0,
      shopifyFileId: fake.idsFor(source(1))[0],
      submittedAt: T0,
      nextAttemptAt: null,
    });

    ready(fake, 1);
    expect(await copyPhotosForShop(shopId, fake, late)).toMatchObject({ copied: 1 });
  });

  it("lets a request to sign in again through, without spending an attempt", async () => {
    const fake = fakeFilesAdmin();
    const id = await photo(await review(), 1);
    const redirect = new Response(null, { status: 302 });
    const admin = intercept(fake, "fileCreate", () => {
      throw redirect;
    });

    await expect(copyPhotosForShop(shopId, admin, T0)).rejects.toBe(redirect);
    expect(await row(id)).toMatchObject({ copyStatus: "PENDING", attempts: 0 });
  });
});

describe("throttling", () => {
  it("spends no attempts and sets a wait", async () => {
    const admin = fakeFilesAdmin();
    const id = await photo(await review(), 1, { attempts: 4 });
    admin.throttleCall(2);

    expect(await copyPhotosForShop(shopId, admin, T0)).toMatchObject({
      blocked: false,
      submitted: 0,
      failed: 0,
      waiting: 1,
      nextAt: at(MINUTE),
    });
    expect(await row(id)).toMatchObject({
      copyStatus: "PENDING",
      attempts: 4,
      lastError: null,
      nextAttemptAt: at(MINUTE),
    });
  });

  it("mid-batch keeps what Shopify accepted and retries only the rest", async () => {
    const admin = fakeFilesAdmin();
    const reviewId = await review();
    const ids: string[] = [];
    for (const n of [1, 2, 3, 4]) ids.push(await photo(reviewId, n));
    admin.refuseSource(source(2)); // makes the batch go one by one
    // 1 scopes, 2 the batch, 3 photo 1, 4 photo 2, 5 photo 3: throttled.
    admin.throttleCall(5);

    expect(await copyPhotosForShop(shopId, admin, T0)).toMatchObject({
      blocked: false,
      submitted: 1,
      failed: 1,
      waiting: 3,
    });
    expect(await row(ids[0])).toMatchObject({
      copyStatus: "SUBMITTED",
      shopifyFileId: admin.idsFor(source(1))[0],
    });
    expect(await row(ids[1])).toMatchObject({ copyStatus: "FAILED" });
    for (const id of ids.slice(2)) {
      expect(await row(id)).toMatchObject({
        copyStatus: "PENDING",
        attempts: 0,
        nextAttemptAt: at(MINUTE),
        shopifyFileId: null,
      });
    }

    await copyPhotosForShop(shopId, admin, at(MINUTE));
    for (const n of [1, 3, 4]) expect(admin.idsFor(source(n))).toHaveLength(1);
  });

  it("while checking spends no attempts and leaves the photo submitted", async () => {
    const admin = fakeFilesAdmin();
    const id = await photo(await review(), 1);
    await copyPhotosForShop(shopId, admin, T0);
    admin.throttleCall(admin.calls.total + 2);

    expect(await copyPhotosForShop(shopId, admin, at(25 * HOUR))).toMatchObject({
      blocked: false,
      waiting: 1,
      nextAt: at(25 * HOUR + MINUTE),
    });
    expect(await row(id)).toMatchObject({
      copyStatus: "SUBMITTED",
      attempts: 0,
      shopifyFileId: admin.idsFor(source(1))[0],
      submittedAt: T0,
    });
  });
});

describe("failures", () => {
  const WAITS = [MINUTE, 10 * MINUTE, HOUR, 6 * HOUR];

  it("stops after 5 attempts when Shopify cannot fetch the photo, and can be retried", async () => {
    const admin = fakeFilesAdmin();
    const id = await photo(await review(), 1);
    httpFailure(admin, 1, 403);

    let now = 0;
    for (let attempt = 1; attempt <= 4; attempt++) {
      expect(await copyPhotosForShop(shopId, admin, at(now))).toMatchObject({ submitted: 1 });
      now += 5 * SECOND;
      const wait = WAITS[attempt - 1];
      expect(await copyPhotosForShop(shopId, admin, at(now))).toMatchObject({
        failed: 0,
        waiting: 1,
        nextAt: at(now + wait),
      });
      expect(await row(id)).toMatchObject({
        copyStatus: "PENDING",
        attempts: attempt,
        lastError: REFUSED_REASON,
        shopifyFileId: null,
        submittedAt: null,
      });
      now += wait;
      // Not a moment before its wait is over.
      expect(await copyPhotosForShop(shopId, admin, at(now - 1))).toMatchObject({ submitted: 0 });
    }
    expect(await copyPhotosForShop(shopId, admin, at(now))).toMatchObject({ submitted: 1 });
    expect(await copyPhotosForShop(shopId, admin, at(now + 5 * SECOND))).toMatchObject({
      failed: 1,
      waiting: 0,
      nextAt: null,
    });

    expect(await row(id)).toMatchObject({
      copyStatus: "FAILED",
      attempts: 5,
      lastError: REFUSED_REASON,
      shopifyFileId: null,
      nextAttemptAt: null,
    });
    await copyPhotosForShop(shopId, admin, at(365 * 24 * HOUR));
    expect(admin.calls.create).toBe(5);

    expect(await retryFailedPhotos(shopId)).toBe(1);
    expect(await row(id)).toMatchObject({
      copyStatus: "PENDING",
      attempts: 0,
      lastError: null,
      nextAttemptAt: null,
    });
    expect(await copyPhotosForShop(shopId, admin, at(now))).toMatchObject({ submitted: 1 });
  });

  it("stops after 5 attempts when sending itself keeps failing, so files cannot pile up", async () => {
    const fake = fakeFilesAdmin();
    const id = await photo(await review(), 1);
    // The worst kind: Shopify creates the file and the answer is lost.
    const admin = intercept(fake, "fileCreate", serverError, "after");

    let now = 0;
    for (const wait of [...WAITS, 0]) {
      await copyPhotosForShop(shopId, admin, at(now));
      now += wait;
    }
    expect(await row(id)).toMatchObject({
      copyStatus: "FAILED",
      attempts: 5,
      lastError: OTHER_REASON,
    });
    await copyPhotosForShop(shopId, admin, at(365 * 24 * HOUR));
    expect(fake.idsFor(source(1))).toHaveLength(5);
  });

  it("a plain failure mid-batch charges only the photos that were not decided", async () => {
    const fake = fakeFilesAdmin();
    const reviewId = await review();
    const ids: string[] = [];
    for (const n of [1, 2, 3]) ids.push(await photo(reviewId, n));
    fake.refuseSource(source(3));
    // Call 1 is the batch, call 2 photo 1, call 3 photo 2.
    const admin = intercept(fake, "fileCreate", (call) =>
      call === 3 ? serverError() : undefined,
    );

    expect(await copyPhotosForShop(shopId, admin, T0)).toMatchObject({
      blocked: false,
      submitted: 1,
      failed: 0,
      waiting: 3,
    });
    expect(await row(ids[0])).toMatchObject({
      copyStatus: "SUBMITTED",
      attempts: 0,
      shopifyFileId: fake.idsFor(source(1))[0],
    });
    for (const id of ids.slice(1)) {
      expect(await row(id)).toMatchObject({
        copyStatus: "PENDING",
        attempts: 1,
        lastError: OTHER_REASON,
        nextAttemptAt: at(MINUTE),
      });
    }
  });

  it("a photo whose file cannot be read for two days is sent again", async () => {
    const fake = fakeFilesAdmin();
    const id = await photo(await review(), 1);
    await copyPhotosForShop(shopId, fake, T0);
    const broken = intercept(fake, "nodes(", serverError);
    const throttled = intercept(fake, "nodes(", () => graphqlError("THROTTLED"));

    await copyPhotosForShop(shopId, broken, at(48 * HOUR));
    expect(await row(id)).toMatchObject({ copyStatus: "SUBMITTED", attempts: 0 });
    // Throttling says nothing about the file, however long it lasts.
    await copyPhotosForShop(shopId, throttled, at(49 * HOUR));
    expect(await row(id)).toMatchObject({ copyStatus: "SUBMITTED", attempts: 0 });

    const late = 50 * HOUR;
    await copyPhotosForShop(shopId, broken, at(late));
    expect(await row(id)).toMatchObject({
      copyStatus: "PENDING",
      attempts: 1,
      lastError: OTHER_REASON,
      shopifyFileId: null,
      submittedAt: null,
      nextAttemptAt: at(late + MINUTE),
    });
    // Its state is unknown, so it is not deleted.
    expect(fake.calls.delete).toBe(0);
  });

  it("a plain failure while checking leaves the photo submitted", async () => {
    const fake = fakeFilesAdmin();
    const id = await photo(await review(), 1);
    await copyPhotosForShop(shopId, fake, T0);
    const admin = intercept(fake, "nodes(", serverError);

    await copyPhotosForShop(shopId, admin, at(5 * SECOND));

    // Nothing is known about the file, so nothing is decided about it.
    expect(await row(id)).toMatchObject({
      copyStatus: "SUBMITTED",
      attempts: 0,
      shopifyFileId: fake.idsFor(source(1))[0],
      nextAttemptAt: at(5 * SECOND + MINUTE),
    });
  });

  it("still checks submitted photos in a pass whose sending failed", async () => {
    const fake = fakeFilesAdmin();
    const reviewId = await review();
    const sent = await photo(reviewId, 1);
    await copyPhotosForShop(shopId, fake, T0);
    ready(fake, 1);
    await photo(reviewId, 2);
    const admin = intercept(fake, "fileCreate", serverError);

    expect(await copyPhotosForShop(shopId, admin, at(5 * SECOND))).toMatchObject({ copied: 1 });

    expect((await row(sent)).copyStatus).toBe("COPIED");
  });

  it.each([
    ["a missing photo", "UNKNOWN", `x (Unsuccessful HTTP response code: 404, reason: Not Found) - ${source(1)}`, GONE_REASON],
    ["a file that is not an image", "UNSUPPORTED_IMAGE_FILE_TYPE", "(text/html) is not a recognized format", UNSUPPORTED_REASON],
    ["an image that is too large", "INVALID_IMAGE_FILE_SIZE", null, TOO_LARGE_REASON],
  ])("gives up at once on %s", async (_, code, details, reason) => {
    const admin = fakeFilesAdmin();
    const id = await photo(await review(), 1);
    admin.setState(source(1), {
      fileStatus: "FAILED",
      errors: [{ code, details, message: "Media processing failed" }],
    });
    await copyPhotosForShop(shopId, admin, T0);

    expect(await copyPhotosForShop(shopId, admin, at(5 * SECOND))).toMatchObject({
      failed: 1,
      waiting: 0,
    });
    expect(await row(id)).toMatchObject({
      copyStatus: "FAILED",
      attempts: 1,
      lastError: reason,
      shopifyFileId: null,
      submittedAt: null,
    });
    expect(await listPhotoFailures(shopId)).toEqual({
      rows: [{ id, author: "Ana", productTitle: null, reason }],
      more: false,
    });
  });

  it("an error it does not know is tried again", async () => {
    const admin = fakeFilesAdmin();
    const id = await photo(await review(), 1);
    admin.setState(source(1), {
      fileStatus: "FAILED",
      errors: [{ code: "BRAND_NEW_CODE", details: null, message: "?" }],
    });
    await copyPhotosForShop(shopId, admin, T0);
    await copyPhotosForShop(shopId, admin, at(5 * SECOND));

    expect(await row(id)).toMatchObject({
      copyStatus: "PENDING",
      attempts: 1,
      lastError: OTHER_REASON,
      nextAttemptAt: at(5 * SECOND + MINUTE),
    });
  });

  it("gives up at once on a URL Shopify refuses, and sends the rest of the batch", async () => {
    const admin = fakeFilesAdmin();
    const reviewId = await review();
    const bad = await photo(reviewId, 1);
    const good = await photo(reviewId, 2);
    admin.refuseSource(source(1), `Image URL is invalid: ${source(1)}`);

    expect(await copyPhotosForShop(shopId, admin, T0)).toMatchObject({
      submitted: 1,
      failed: 1,
      waiting: 1,
    });
    expect(await row(bad)).toMatchObject({
      copyStatus: "FAILED",
      attempts: 1,
      lastError: OTHER_REASON,
      nextAttemptAt: null,
    });
    expect((await row(good)).copyStatus).toBe("SUBMITTED");
  });

  it("uses a better reason for a refused URL when Shopify's answer has one", async () => {
    const admin = fakeFilesAdmin();
    const id = await photo(await review(), 1);
    admin.refuseSource(source(1), `Unsuccessful HTTP response code: 403 - ${source(1)}`);

    await copyPhotosForShop(shopId, admin, T0);

    // Final even though a 403 met later would not be: Shopify refused the URL.
    expect(await row(id)).toMatchObject({ copyStatus: "FAILED", lastError: REFUSED_REASON });
  });

  it("a failed file is deleted from the merchant's Files, and only that one", async () => {
    const admin = fakeFilesAdmin();
    const reviewId = await review();
    for (const n of [1, 2, 3, 4]) await photo(reviewId, n);
    await copyPhotosForShop(shopId, admin, T0);
    const [final] = admin.idsFor(source(1));
    const [temporary] = admin.idsFor(source(2));
    httpFailure(admin, 1, 404);
    httpFailure(admin, 2, 503);
    ready(admin, 3);

    await copyPhotosForShop(shopId, admin, at(5 * SECOND));

    expect([...admin.deletedIds].sort()).toEqual([final, temporary].sort());
    expect(admin.idsFor(source(3))).toHaveLength(1);
    expect(admin.idsFor(source(4))).toHaveLength(1);
  });

  it.each([
    ["fails", serverError],
    ["is throttled", () => graphqlError("THROTTLED")],
    ["is denied", () => graphqlError("ACCESS_DENIED")],
    [
      "asks to sign in again",
      () => {
        throw new Response(null, { status: 302 });
      },
    ],
  ])("carries on when deleting a failed file %s", async (_, answer) => {
    const fake = fakeFilesAdmin();
    const reviewId = await review();
    const bad = await photo(reviewId, 1);
    const good = await photo(reviewId, 2);
    await copyPhotosForShop(shopId, fake, T0);
    httpFailure(fake, 1, 404);
    ready(fake, 2);
    let deletes = 0;
    const admin = intercept(fake, "fileDelete", () => {
      deletes += 1;
      return answer();
    });

    expect(await copyPhotosForShop(shopId, admin, at(5 * SECOND))).toEqual({
      blocked: false,
      submitted: 0,
      copied: 1,
      failed: 1,
      waiting: 0,
      nextAt: null,
    });
    expect(deletes).toBe(1);
    expect((await row(bad)).copyStatus).toBe("FAILED");
    expect((await row(good)).copyStatus).toBe("COPIED");
  });

  it("a file the merchant deleted before it was ready is sent again", async () => {
    const admin = fakeFilesAdmin();
    const id = await photo(await review(), 1);
    await copyPhotosForShop(shopId, admin, T0);
    admin.removeFile(admin.idsFor(source(1))[0]);

    await copyPhotosForShop(shopId, admin, at(5 * SECOND));
    expect(await row(id)).toMatchObject({
      copyStatus: "PENDING",
      attempts: 1,
      lastError: OTHER_REASON,
      shopifyFileId: null,
      submittedAt: null,
      nextAttemptAt: at(5 * SECOND + MINUTE),
    });
    // Nothing of Shopify's is there to delete.
    expect(admin.calls.delete).toBe(0);

    await copyPhotosForShop(shopId, admin, at(5 * SECOND + MINUTE));
    expect(await row(id)).toMatchObject({
      copyStatus: "SUBMITTED",
      shopifyFileId: admin.idsFor(source(1))[0],
    });
  });

  it("a photo stuck in SUBMITTED for a day is retried", async () => {
    const admin = fakeFilesAdmin();
    const id = await photo(await review(), 1);
    await copyPhotosForShop(shopId, admin, T0);

    await copyPhotosForShop(shopId, admin, at(24 * HOUR));
    expect(await row(id)).toMatchObject({ copyStatus: "SUBMITTED", attempts: 0 });

    const after = 24 * HOUR + 10 * MINUTE;
    await copyPhotosForShop(shopId, admin, at(after));
    expect(await row(id)).toMatchObject({
      copyStatus: "PENDING",
      attempts: 1,
      lastError: OTHER_REASON,
      shopifyFileId: null,
      submittedAt: null,
      nextAttemptAt: at(after + MINUTE),
    });
    // Its file may still be processing: only failed files are deleted.
    expect(admin.calls.delete).toBe(0);
  });

  it("a photo that became ready after more than a day is copied, not retried", async () => {
    const admin = fakeFilesAdmin();
    const id = await photo(await review(), 1);
    await copyPhotosForShop(shopId, admin, T0);
    ready(admin, 1);

    await copyPhotosForShop(shopId, admin, at(48 * HOUR));
    expect(await row(id)).toMatchObject({ copyStatus: "COPIED", url: cdn(1) });
  });

  it("clears the last error once the photo is copied", async () => {
    const admin = fakeFilesAdmin();
    const id = await photo(await review(), 1, { attempts: 1, lastError: OTHER_REASON });
    await copyPhotosForShop(shopId, admin, T0);
    ready(admin, 1);
    await copyPhotosForShop(shopId, admin, at(5 * SECOND));
    expect(await row(id)).toMatchObject({ copyStatus: "COPIED", lastError: null });
  });

  it("stores and logs none of Shopify's text", async () => {
    const admin = fakeFilesAdmin();
    const logs = (["log", "info", "warn", "error"] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => {}),
    );
    const reviewId = await review();
    for (const n of [1, 2, 3]) await photo(reviewId, n);
    admin.refuseSource(source(1), `Image URL is invalid: ${source(1)}`);
    httpFailure(admin, 2, 404);
    httpFailure(admin, 3, 503);
    await copyPhotosForShop(shopId, admin, T0);
    await copyPhotosForShop(shopId, admin, at(5 * SECOND));

    const reasons = (await allRows()).map((p) => p.lastError);
    expect(reasons.sort()).toEqual([OTHER_REASON, OTHER_REASON, GONE_REASON].sort());
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });
});

describe("things that disappear during a pass", () => {
  it.each(["review", "shop"] as const)("a %s deleted while sending does not break it", async (what) => {
    const admin = fakeFilesAdmin();
    const doomed = await review();
    await photo(doomed, 1);
    const kept = await photo(await review(), 2);
    admin.control.onFileCreate = async () => {
      if (what === "review") await db.review.delete({ where: { id: doomed } });
      else await db.shop.delete({ where: { id: shopId } });
    };

    const pass = await copyPhotosForShop(shopId, admin, T0);

    if (what === "review") {
      expect(pass).toMatchObject({ submitted: 1, failed: 0, waiting: 1 });
      expect((await row(kept)).copyStatus).toBe("SUBMITTED");
    } else {
      expect(pass).toMatchObject({ submitted: 0, failed: 0, waiting: 0, nextAt: null });
      expect(await allRows()).toEqual([]);
    }
  });

  it("a photo deleted while its file is created has the file queued for deletion", async () => {
    // customers/redact found the photo still pending, without a file to queue.
    const admin = fakeFilesAdmin();
    const doomed = await photo(await review(), 1);
    const kept = await photo(await review(), 2);
    admin.control.onFileCreate = async () => {
      await db.reviewPhoto.delete({ where: { id: doomed } });
    };

    const pass = await copyPhotosForShop(shopId, admin, T0);

    expect(pass).toMatchObject({ submitted: 1, failed: 0 });
    expect((await row(kept)).copyStatus).toBe("SUBMITTED");
    const queued = await db.storageDeletion.findMany();
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      kind: "SHOPIFY_FILES",
      shopDomain: SHOP_DOMAIN,
      prefix: null,
      paths: [],
      fileIds: admin.idsFor(source(1)),
      doneAt: null,
    });
    expect(admin.idsFor(source(1))).toHaveLength(1);
  });

  it("a shop deleted while its files are created queues nothing", async () => {
    // shop/redact comes after the uninstall: the files are out of reach, and
    // no row should name the shop.
    const admin = fakeFilesAdmin();
    await photo(await review(), 1);
    admin.control.onFileCreate = async () => {
      await db.shop.delete({ where: { id: shopId } });
    };

    await copyPhotosForShop(shopId, admin, T0);

    expect(await db.storageDeletion.count()).toBe(0);
  });

  it.each(["review", "shop"] as const)("a %s deleted while checking does not break it", async (what) => {
    const fake = fakeFilesAdmin();
    const first = await review();
    await photo(first, 1);
    await photo(first, 2);
    const kept = await photo(await review(), 3);
    await copyPhotosForShop(shopId, fake, T0);
    ready(fake, 1);
    httpFailure(fake, 2, 404);
    ready(fake, 3);
    const admin = intercept(fake, "nodes(", async () => {
      if (what === "review") await db.review.delete({ where: { id: first } });
      else await db.shop.delete({ where: { id: shopId } });
    });

    const pass = await copyPhotosForShop(shopId, admin, at(5 * SECOND));

    if (what === "review") {
      expect(pass).toMatchObject({ copied: 1, failed: 0, waiting: 0 });
      expect((await row(kept)).copyStatus).toBe("COPIED");
    } else {
      expect(pass).toMatchObject({ copied: 0, failed: 0, waiting: 0 });
    }
  });
});

describe("another shop's photos", () => {
  it("are never touched by a pass, the progress, the failures or a retry", async () => {
    const admin = fakeFilesAdmin();
    const mine = await photo(await review(), 1);
    const theirs = await review(otherShopId, { importMarketplace: "YOTPO" });
    await photo(theirs, "a");
    await photo(theirs, "b", {
      copyStatus: "SUBMITTED",
      shopifyFileId: "gid://shopify/MediaImage/777",
      submittedAt: at(-48 * HOUR),
      nextAttemptAt: at(-HOUR),
    });
    await photo(theirs, "c", { copyStatus: "FAILED", lastError: GONE_REASON });
    await photo(theirs, "d", { copyStatus: "COPIED" });
    await photo(theirs, "e", { copyStatus: "NONE", sourceUrl: null });
    const others = () =>
      db.reviewPhoto.findMany({ where: { reviewId: theirs }, orderBy: { id: "asc" } });
    const before = await others();

    expect(await copyPhotosForShop(shopId, admin, T0)).toMatchObject({
      submitted: 1,
      waiting: 1,
      nextAt: at(5 * SECOND),
    });
    expect(admin.calls.read).toBe(0);
    expect(admin.files.size).toBe(1);
    expect(await photoProgress(shopId)).toEqual({
      total: 1,
      saved: 0,
      waiting: 1,
      failed: 0,
      failedRecoverable: 0,
      proOnly: 0,
      sources: ["LOOX"],
    });
    expect(await listPhotoFailures(shopId)).toEqual({ rows: [], more: false });
    expect(await retryFailedPhotos(shopId)).toBe(0);
    expect(await others()).toEqual(before);
    expect((await row(mine)).copyStatus).toBe("SUBMITTED");
  });
});

describe("photos the previous version imported during a deploy", () => {
  // As that version stores them: no status, no original URL.
  const old = { copyStatus: "NONE", sourceUrl: null } as const;

  // Dropped in finally so a failing test cannot leave the trigger behind, and
  // replaced rather than created so a run killed halfway cannot break the next.
  async function withTrigger(body: string, work: () => Promise<void>) {
    try {
      await db.$executeRawUnsafe(
        `CREATE OR REPLACE FUNCTION kr_test_adoption() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body} RETURN NEW; END $$`,
      );
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS kr_test_adoption ON "ReviewPhoto"`);
      await db.$executeRawUnsafe(
        `CREATE TRIGGER kr_test_adoption BEFORE UPDATE ON "ReviewPhoto" FOR EACH ROW
         WHEN (OLD."copyStatus" = 'NONE' AND NEW."copyStatus" = 'PENDING' AND NEW."url" LIKE '%secret%')
         EXECUTE FUNCTION kr_test_adoption()`,
      );
      await work();
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS kr_test_adoption ON "ReviewPhoto"`);
      await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS kr_test_adoption()`);
    }
  }
  const logSpies = () =>
    (["log", "info", "warn", "error"] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => {}),
    );
  const mentions = (calls: unknown[][], text: string) =>
    calls.some((args) => args.some((arg) => String(arg).includes(text)));

  it("survive the same photo being queued under them, and say nothing of its URL", async () => {
    const admin = fakeFilesAdmin();
    const racing = await photo(await review(), "secret", old);
    const other = await photo(await review(), 2, old);
    const before = [await row(racing), await row(other)];
    const logs = logSpies();

    // Another process queues the same photo between the check and the write.
    // The failed statement takes that row back with it, which is fine: here
    // it only exists to make the write collide.
    await withTrigger(
      `INSERT INTO "ReviewPhoto" ("id", "reviewId", "url", "sourceUrl", "copyStatus")
       VALUES ('raced', NEW."reviewId", NEW."url", NEW."url", 'PENDING');`,
      async () => {
        expect(await copyPhotosForShop(shopId, admin, T0)).toMatchObject({
          blocked: false,
          submitted: 0,
        });
      },
    );

    expect([await row(racing), await row(other)]).toEqual(before);
    for (const log of logs) expect(mentions(log.mock.calls, "secret")).toBe(false);

    // The next pass queues them.
    await copyPhotosForShop(shopId, admin, at(MINUTE));
    for (const id of [racing, other]) {
      expect(await row(id)).toMatchObject({ copyStatus: "SUBMITTED", legacyVisible: true });
    }
  });

  it("report any other database failure without its details", async () => {
    const admin = fakeFilesAdmin();
    await photo(await review(), "secret", old);
    const logs = logSpies();

    let thrown: unknown;
    await withTrigger(`RAISE EXCEPTION 'refused %', NEW."url";`, async () => {
      thrown = await copyPhotosForShop(shopId, admin, T0).catch((error) => error);
    });

    expect(thrown).toBeInstanceOf(Error);
    const error = thrown as Error & { cause?: unknown; meta?: unknown };
    expect(error.message).not.toContain("secret");
    expect(error.message).not.toContain("refused");
    expect(error.cause).toBeUndefined();
    expect(error.meta).toBeUndefined();
    // The runner logs this, so it must be able to tell what kind of failure it was.
    expect((error as Error & { code?: unknown }).code).toMatch(/^P\d{4}$/);
    expect(JSON.stringify(error)).not.toContain("secret");
    for (const log of logs) expect(mentions(log.mock.calls, "secret")).toBe(false);
  });

  it("are only looked for among photos of the last 7 days", async () => {
    const admin = fakeFilesAdmin();
    const reviewId = await review();
    const recent = await photo(reviewId, 1, { ...old, createdAt: at(-7 * 24 * HOUR) });
    const older = await photo(reviewId, 2, { ...old, createdAt: at(-7 * 24 * HOUR - 1) });
    const before = await row(older);

    await copyPhotosForShop(shopId, admin, T0);

    expect(await row(recent)).toMatchObject({ copyStatus: "SUBMITTED", legacyVisible: true });
    expect(await row(older)).toEqual(before);
  });

  it("are queued like the data migration does, and sent", async () => {
    const admin = fakeFilesAdmin();
    const id = await photo(await review(), 1, old);

    expect(await copyPhotosForShop(shopId, admin, T0)).toMatchObject({ submitted: 1, waiting: 1 });

    expect(await row(id)).toMatchObject({
      url: source(1),
      sourceUrl: source(1),
      copyStatus: "SUBMITTED",
      legacyVisible: true,
    });
  });

  it("lose exact repeats first, keeping the oldest", async () => {
    const admin = fakeFilesAdmin();
    const reviewId = await review();
    const oldest = await photo(reviewId, 1, old);
    const repeat = await photo(reviewId, 1, old);
    const elsewhere = await photo(await review(), 1, old);

    await copyPhotosForShop(shopId, admin, T0);

    expect((await allRows()).map((p) => p.id).sort()).toEqual([oldest, elsewhere].sort());
    expect(await db.reviewPhoto.findUnique({ where: { id: repeat } })).toBeNull();
    expect(await db.reviewPhoto.count({ where: { copyStatus: "SUBMITTED" } })).toBe(2);
  });

  it("are left alone when the review already has that original URL", async () => {
    const admin = fakeFilesAdmin();
    const reviewId = await review();
    const copied = await photo(reviewId, 1, { copyStatus: "COPIED", url: cdn(1) });
    const clash = await photo(reviewId, 1, old);
    const fine = await photo(reviewId, 2, old);
    const before = [await row(copied), await row(clash)];

    expect(await copyPhotosForShop(shopId, admin, T0)).toMatchObject({ submitted: 1 });

    expect([await row(copied), await row(clash)]).toEqual(before);
    expect(await row(fine)).toMatchObject({ copyStatus: "SUBMITTED", legacyVisible: true });
  });

  it("are left alone when their URL is too long for the index", async () => {
    const admin = fakeFilesAdmin();
    const reviewId = await review();
    const fits = "https://example.com/" + "a".repeat(2048 - 20);
    const tooLong = "https://example.com/" + "\u5199".repeat(700); // 2,120 bytes
    const a = await photo(reviewId, "x", { ...old, url: fits });
    const b = await photo(reviewId, "y", { ...old, url: tooLong });
    const before = await row(b);

    await copyPhotosForShop(shopId, admin, T0);

    expect(await row(a)).toMatchObject({ copyStatus: "SUBMITTED", sourceUrl: fits });
    expect(await row(b)).toEqual(before);
  });

  it.each(["STOREFRONT", "EMAIL_REQUEST"] as const)(
    "are not %s photos, not even repeated ones",
    async (reviewSource) => {
      const admin = fakeFilesAdmin();
      const reviewId = await review(shopId, { source: reviewSource, importMarketplace: null });
      await photo(reviewId, 1, old);
      await photo(reviewId, 1, old);
      const before = await allRows();

      expect(await copyPhotosForShop(shopId, admin, T0)).toMatchObject({ submitted: 0, waiting: 0 });
      expect(await allRows()).toEqual(before);
    },
  );

  it("are adopted once: a photo that has moved on is not queued again", async () => {
    const admin = fakeFilesAdmin();
    const id = await photo(await review(), 1, old);
    await copyPhotosForShop(shopId, admin, T0);
    ready(admin, 1);
    await copyPhotosForShop(shopId, admin, at(5 * SECOND));
    const copied = await row(id);
    expect(copied.copyStatus).toBe("COPIED");

    await copyPhotosForShop(shopId, admin, at(HOUR));
    expect(await row(id)).toEqual(copied);
    expect(admin.calls.create).toBe(1);
  });
});

describe("photoProgress", () => {
  it("counts each state, and only photos that came from an import", async () => {
    const loox = await review();
    const judgeMe = await review(shopId, { importMarketplace: "JUDGE_ME" });
    const yotpo = await review(shopId, { importMarketplace: "YOTPO" });
    const unknown = await review(shopId, { importMarketplace: null });
    await photo(loox, 1);
    await photo(loox, 2, { copyStatus: "SUBMITTED" });
    await photo(judgeMe, 3, { copyStatus: "FAILED" });
    await photo(judgeMe, 4, { copyStatus: "FAILED" });
    await photo(yotpo, 5, { copyStatus: "COPIED" });
    // Saved and on show on every plan: kept from a downgrade, or shown before
    // copying existed.
    await photo(yotpo, 8, { copyStatus: "COPIED", keepVisible: true });
    await photo(yotpo, 9, { copyStatus: "COPIED", legacyVisible: true });
    await photo(unknown, 6, { copyStatus: "FAILED" });
    await photo(await review(shopId, { source: "STOREFRONT", importMarketplace: null }), 7, {
      copyStatus: "NONE",
      sourceUrl: null,
    });

    const progress = await photoProgress(shopId);

    expect({ ...progress, sources: [...progress.sources].sort() }).toEqual({
      total: 8,
      saved: 3,
      waiting: 2,
      failed: 3,
      // No reason stored on any of them, so none is known to be gone.
      failedRecoverable: 3,
      // Only the photo copied while on Free.
      proOnly: 1,
      // Not YOTPO: everything from there is saved.
      sources: ["JUDGE_ME", "LOOX"] satisfies ImportMarketplace[],
    });
  });
  it("counts as recoverable only failures that are not gone, within the shop", async () => {
    const loox = await review();
    const judgeMe = await review(shopId, { importMarketplace: "JUDGE_ME" });
    const theirs = await review(otherShopId);
    const COULDNT = "Shopify couldn't download the photo.";
    await photo(loox, 1, { copyStatus: "FAILED", lastError: GONE_REASON });
    await photo(loox, 2, { copyStatus: "FAILED", lastError: COULDNT });
    await photo(judgeMe, 3, { copyStatus: "FAILED", lastError: GONE_REASON });
    await photo(judgeMe, 4, { copyStatus: "PENDING", lastError: COULDNT });
    await photo(theirs, 5, { copyStatus: "FAILED", lastError: COULDNT });

    expect(await photoProgress(shopId)).toMatchObject({
      failed: 3,
      waiting: 1,
      failedRecoverable: 1,
    });
  });

  it("bases the sources on the recoverable failures once nothing is waiting", async () => {
    const loox = await review();
    const judgeMe = await review(shopId, { importMarketplace: "JUDGE_ME" });
    await photo(loox, 1, { copyStatus: "FAILED", lastError: "Shopify couldn't download the photo." });
    await photo(judgeMe, 2, { copyStatus: "FAILED", lastError: GONE_REASON });

    expect(await photoProgress(shopId)).toMatchObject({ failedRecoverable: 1, sources: ["LOOX"] });
  });
});

describe("listPhotoFailures", () => {
  it("gives the newest first, up to the limit", async () => {
    const reviewId = await review(shopId, { authorName: "Bo", productTitle: "Linen Shirt" });
    const ids: string[] = [];
    for (const n of [1, 2, 3]) {
      ids.push(await photo(reviewId, n, { copyStatus: "FAILED", lastError: GONE_REASON }));
    }
    await photo(reviewId, 4);

    expect(await listPhotoFailures(shopId)).toEqual({
      rows: [ids[2], ids[1], ids[0]].map((id) => ({
        id,
        author: "Bo",
        productTitle: "Linen Shirt",
        reason: GONE_REASON,
      })),
      more: false,
    });
    const limited = await listPhotoFailures(shopId, 2);
    expect(limited.rows.map((f) => f.id)).toEqual([ids[2], ids[1]]);
    expect(limited.more).toBe(true);
  });

  it("does not let another shop's newer failures use up the limit", async () => {
    const mine = await photo(await review(), 1, { copyStatus: "FAILED", lastError: GONE_REASON });
    await photo(await review(otherShopId), 2, { copyStatus: "FAILED", lastError: GONE_REASON });

    expect(await listPhotoFailures(shopId, 1)).toEqual({
      rows: [expect.objectContaining({ id: mine })],
      more: false,
    });
  });

  const failMany = async (count: number) => {
    const reviewId = await review();
    await db.reviewPhoto.createMany({
      data: Array.from({ length: count }, (_, i) => ({
        reviewId,
        shopId,
        url: source(i),
        sourceUrl: source(i),
        copyStatus: "FAILED" as const,
        lastError: OTHER_REASON,
      })),
    });
  };

  it("gives all 200 and says there are no more when there are exactly 200", async () => {
    await failMany(200);
    const failures = await listPhotoFailures(shopId);
    expect(failures.rows).toHaveLength(200);
    expect(failures.more).toBe(false);
  });

  it("stops at 200 and says there are more when there are 201", async () => {
    await failMany(201);
    const failures = await listPhotoFailures(shopId);
    expect(failures.rows).toHaveLength(200);
    expect(failures.more).toBe(true);
    const all = await listPhotoFailures(shopId, 500);
    expect(all.rows).toHaveLength(201);
    expect(all.more).toBe(false);
  });
});

describe("retryFailedPhotos", () => {
  it("queues the failed photos again and leaves the others as they are", async () => {
    const reviewId = await review();
    const failed: string[] = [];
    for (const n of [1, 2]) {
      failed.push(
        await photo(reviewId, n, { copyStatus: "FAILED", attempts: 5, lastError: GONE_REASON }),
      );
    }
    await photo(reviewId, 3, { copyStatus: "COPIED", attempts: 2, url: cdn(3) });
    await photo(reviewId, 4, { attempts: 3, nextAttemptAt: at(HOUR), lastError: OTHER_REASON });
    await photo(reviewId, 5, { copyStatus: "SUBMITTED", shopifyFileId: "gid://shopify/MediaImage/1" });
    const others = () =>
      db.reviewPhoto.findMany({ where: { id: { notIn: failed } }, orderBy: { id: "asc" } });
    const before = await others();

    expect(await retryFailedPhotos(shopId)).toBe(2);

    for (const id of failed) {
      expect(await row(id)).toMatchObject({
        copyStatus: "PENDING",
        attempts: 0,
        lastError: null,
        nextAttemptAt: null,
      });
    }
    expect(await others()).toEqual(before);
  });
});

describe("a shop with many photos", () => {
  // Statistics taken before a big import say the shop has no photos to copy.
  // Joining photos to reviews then makes the planner rescan the shop's reviews
  // for every photo: at 50,000 photos, a claim written as a join and without
  // the (copyStatus, createdAt, id) index took over 90 s, and a shop-driven
  // count over 30 s; the queries need under 0.6 s each here.
  //
  // The bound is loose on purpose and catches a quadratic plan, not a slower
  // shape. Repeated large loads bloat the indexes, and on bloated indexes with
  // stale statistics even primary-key lookups lose to a sequential scan (runs
  // took up to 18 s), so the tables are reindexed before and after.
  it(
    "is handled quickly when the statistics are stale",
    async () => {
      const admin = fakeFilesAdmin();
      await db.$executeRaw`REINDEX TABLE "Review"`;
      await db.$executeRaw`REINDEX TABLE "ReviewPhoto"`;
      const otherReview = await review(otherShopId, { source: "STOREFRONT" });
      await db.$executeRaw`
        INSERT INTO "ReviewPhoto" ("id", "reviewId", "url")
        SELECT 'o' || g, ${otherReview}, 'https://example.com/o' || g FROM generate_series(1, 5000) g`;
      await db.$executeRaw`ANALYZE "Review"`;
      await db.$executeRaw`ANALYZE "ReviewPhoto"`;
      await db.$executeRaw`
        INSERT INTO "Review" ("id", "shopId", "productId", "rating", "authorName", "body", "source", "importMarketplace", "updatedAt")
        SELECT 'r' || g, ${shopId}, '1', 5, 'Ana', 'x', 'IMPORTED', 'LOOX', now() FROM generate_series(1, 8000) g`;
      await db.$executeRaw`
        INSERT INTO "ReviewPhoto" ("id", "reviewId", "url", "sourceUrl", "copyStatus")
        SELECT 'p' || r || '_' || k, 'r' || r, 'https://example.com/' || r || '_' || k,
               'https://example.com/' || r || '_' || k, 'PENDING'
        FROM generate_series(1, 8000) r, generate_series(1, 2) k`;

      const timed = async <T>(work: () => Promise<T>) => {
        const started = Date.now();
        const result = await work();
        return { result, elapsed: Date.now() - started };
      };
      const pass = await timed(() => copyPhotosForShop(shopId, admin, T0));
      const progress = await timed(() => photoProgress(shopId));
      await db.reviewPhoto.updateMany({ where: { copyStatus: "PENDING" }, data: { copyStatus: "FAILED" } });
      const failures = await timed(() => listPhotoFailures(shopId));
      const retry = await timed(() => retryFailedPhotos(shopId));

      expect(pass.result).toMatchObject({ submitted: 50, waiting: 16_000 });
      expect(progress.result).toMatchObject({ total: 16_000, waiting: 16_000, sources: ["LOOX"] });
      expect(failures.result.rows).toHaveLength(200);
      expect(failures.result.more).toBe(true);
      expect(retry.result).toBe(15_950);
      for (const { elapsed } of [pass, progress, failures, retry]) {
        expect(elapsed).toBeLessThan(10_000);
      }
    },
    60_000,
  );
});

describe("CSV export", () => {
  it("gives the copied URL, or the original while there is no copy", async () => {
    const admin = fakeFilesAdmin();
    const reviewId = await review();
    for (const n of [1, 2, 3]) await photo(reviewId, n);
    ready(admin, 1);
    httpFailure(admin, 2, 404);
    const exported = async () =>
      (await listAllReviewsForExport(shopId))[0].photos.map((p) => p.url);

    expect(await exported()).toEqual([source(1), source(2), source(3)]);
    await copyPhotosForShop(shopId, admin, T0);
    expect(await exported()).toEqual([source(1), source(2), source(3)]);
    await copyPhotosForShop(shopId, admin, at(5 * SECOND));
    expect(await exported()).toEqual([cdn(1), source(2), source(3)]);
  });
});
