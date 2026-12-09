import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import db from "../app/db.server";
import { action as submitAction } from "../app/routes/apps.proxy.submit";
import {
  PhotoUploadError,
  uploadLimit,
  uploadReviewPhotos,
} from "../app/services/storage.server";
import { PRODUCT_A, SHOP_DOMAIN, resetDatabase, signedProxyUrl } from "./helpers";

const STORAGE = "https://storage.example.com";
const dataUrl = (text: string) =>
  `data:image/png;base64,${Buffer.from(text).toString("base64")}`;

/** Storage behind `fetch`: the Nth upload (1-based) can be made to answer
 *  with a status or to hang until its signal aborts; deletes are recorded. */
function fakeUploads() {
  const control = {
    refuse: new Map<number, number>(),
    hang: new Set<number>(),
    failDelete: false,
    hangDelete: false,
  };
  const uploaded: string[] = [];
  /** Every path an upload was started for, answered or not. */
  const attempted: string[] = [];
  const deleted: string[][] = [];
  let uploads = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      if (init.method === "DELETE") {
        deleted.push(JSON.parse(init.body as string).prefixes);
        if (control.hangDelete) {
          return new Promise<Response>((_, reject) =>
            init.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
          );
        }
        if (control.failDelete) return new Response("secret detail", { status: 503 });
        return Response.json([]);
      }
      uploads += 1;
      attempted.push(url.slice(`${STORAGE}/storage/v1/object/review-photos/`.length));
      if (control.hang.has(uploads)) {
        return new Promise<Response>((_, reject) =>
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
        );
      }
      const status = control.refuse.get(uploads);
      if (status) return new Response("raw body from storage: secret", { status });
      uploaded.push(url.slice(`${STORAGE}/storage/v1/object/review-photos/`.length));
      return new Response("{}");
    }),
  );
  return { control, uploaded, attempted, deleted };
}

let errorSpy: ReturnType<typeof vi.spyOn>;

/** Prisma's model delegates answer through a proxy, so vi.spyOn would leave
 *  an undefined property behind when restored. This overrides only the first
 *  call of one method; later calls reach the real method, and the original
 *  is put back after the test. */
const overridden: Array<() => void> = [];
function overrideOnce<T extends object>(
  delegate: T,
  name: string,
  make: (real: (...args: unknown[]) => Promise<unknown>) => (...args: unknown[]) => Promise<unknown>,
) {
  const holder = delegate as Record<string, unknown>;
  const original = holder[name];
  const real = (original as (...a: unknown[]) => Promise<unknown>).bind(delegate);
  const replacement = make(real);
  let used = false;
  Object.defineProperty(delegate, name, {
    configurable: true,
    writable: true,
    enumerable: true,
    value: (...args: unknown[]) => {
      if (used) return real(...args);
      used = true;
      return replacement(...args);
    },
  });
  overridden.push(() => {
    Object.defineProperty(delegate, name, { configurable: true, writable: true, enumerable: true, value: original });
  });
}

beforeEach(async () => {
  await resetDatabase();
  await db.storageUsage.deleteMany();
  vi.stubEnv("SUPABASE_URL", STORAGE);
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-key");
  vi.stubEnv("SUPABASE_STORAGE_BUCKET", "");
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  while (overridden.length) overridden.pop()?.();
  uploadLimit.ms = 30_000;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await resetDatabase();
  await db.storageUsage.deleteMany();
  await db.$disconnect();
});

describe("uploadReviewPhotos", () => {
  it("gives the whole upload one deadline, not one per photo", async () => {
    const storage = fakeUploads();
    storage.control.hang.add(2);
    uploadLimit.ms = 150;
    const started = Date.now();

    // The first answers at once; the second hangs until the shared deadline.
    const error = await uploadReviewPhotos(
      [dataUrl("a"), dataUrl("b"), dataUrl("c")],
      SHOP_DOMAIN,
    ).catch((e) => e);

    expect(error).toBeInstanceOf(PhotoUploadError);
    expect(error.message).toBe("Photo storage did not answer in time.");
    expect(Date.now() - started).toBeLessThan(1500);
    // The third was never tried.
    expect(storage.uploaded).toHaveLength(1);
  });

  it("does not restart the clock for each photo", async () => {
    // Each photo takes 100 ms, three take 300 ms; the limit is 250 ms. A
    // deadline per photo would let all three finish.
    uploadLimit.ms = 250;
    const slow = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(new Response("{}")), 100);
          init.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(init.signal?.reason);
          });
        }),
    );
    vi.stubGlobal("fetch", slow);

    const error = await uploadReviewPhotos(
      [dataUrl("a"), dataUrl("b"), dataUrl("c")],
      SHOP_DOMAIN,
    ).catch((e) => e);

    expect(error).toBeInstanceOf(PhotoUploadError);
    expect(error.message).toBe("Photo storage did not answer in time.");
  });

  it("removes the photos already uploaded when a later one fails", async () => {
    const storage = fakeUploads();
    storage.control.refuse.set(3, 400);

    const error = await uploadReviewPhotos(
      [dataUrl("a"), dataUrl("b"), dataUrl("c")],
      SHOP_DOMAIN,
    ).catch((e) => e);

    expect(error).toBeInstanceOf(PhotoUploadError);
    expect(storage.uploaded).toHaveLength(2);
    // Those two, and the one that was refused, which may still have landed.
    expect(storage.attempted).toHaveLength(3);
    await vi.waitFor(() => expect(storage.deleted).toEqual([storage.attempted]));
  });

  it("removes the photo in flight when the deadline passes", async () => {
    const storage = fakeUploads();
    storage.control.hang.add(2);
    uploadLimit.ms = 100;

    await expect(
      uploadReviewPhotos([dataUrl("a"), dataUrl("b"), dataUrl("c")], SHOP_DOMAIN),
    ).rejects.toThrow("Photo storage did not answer in time.");

    expect(storage.attempted).toHaveLength(2);
    await vi.waitFor(() => expect(storage.deleted).toEqual([storage.attempted]));
  });

  it("removes the one photo that was refused, since it may have landed", async () => {
    const storage = fakeUploads();
    storage.control.refuse.set(1, 500);

    await expect(uploadReviewPhotos([dataUrl("a")], SHOP_DOMAIN)).rejects.toThrow();

    await vi.waitFor(() => expect(storage.deleted).toEqual([storage.attempted]));
    expect(storage.attempted).toHaveLength(1);
  });

  it("removes nothing when the first photo is rejected before any upload", async () => {
    const storage = fakeUploads();

    await expect(
      uploadReviewPhotos(["data:text/plain;base64,YQ=="], SHOP_DOMAIN),
    ).rejects.toThrow("Unsupported image type");

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(storage.deleted).toEqual([]);
  });

  it("rethrows the upload's error, not the cleanup's, and logs the cleanup by class and status", async () => {
    const storage = fakeUploads();
    storage.control.refuse.set(2, 400);
    storage.control.failDelete = true;

    const error = await uploadReviewPhotos(
      [dataUrl("a"), dataUrl("b")],
      SHOP_DOMAIN,
    ).catch((e) => e);

    expect(error).toBeInstanceOf(PhotoUploadError);
    expect(error.message).toBe("Photo storage refused the upload.");
    await vi.waitFor(() => expect(errorSpy).toHaveBeenCalled());
    const logged = errorSpy.mock.calls.map((args) => args.join(" ")).join("\n");
    expect(logged).toContain("StorageUnavailableError");
    expect(logged).not.toContain("secret");
    expect(logged).not.toContain(SHOP_DOMAIN);
  });

  it("answers a refused upload with a fixed message, without Storage's text", async () => {
    const storage = fakeUploads();
    storage.control.refuse.set(1, 413);

    const error = await uploadReviewPhotos([dataUrl("a")], SHOP_DOMAIN).catch((e) => e);

    expect(error).toBeInstanceOf(PhotoUploadError);
    expect(error.message).toBe("Photo storage refused the upload.");
  });
});

describe("the storefront submit route with photos", () => {
  async function submit(payload: Record<string, unknown>) {
    const response = await submitAction({
      request: new Request(signedProxyUrl("/apps/proxy/submit", {}), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
      params: {},
      context: {},
    } as never);
    return { status: response.status, body: (await response.json()) as any };
  }
  const usage = async () =>
    (await db.storageUsage.findUnique({ where: { id: "global" } }))?.totalBytes ?? 0n;
  const review = (extra: Record<string, unknown> = {}) => ({
    productId: PRODUCT_A.numericId,
    rating: 5,
    authorName: "Ana",
    body: "Great",
    photos: [dataUrl("aaaa"), dataUrl("bb")],
    ...extra,
  });

  beforeEach(async () => {
    await db.shop.create({ data: { domain: SHOP_DOMAIN, plan: "PRO" } });
  });

  it("keeps the photos and counts their bytes once the review is stored", async () => {
    const storage = fakeUploads();

    const result = await submit(review());

    expect(result.status).toBe(200);
    expect(storage.deleted).toEqual([]);
    expect(await db.reviewPhoto.count()).toBe(2);
    expect(await usage()).toBe(6n);
  });

  it("removes the uploaded photos, and counts none, when the review is refused", async () => {
    const storage = fakeUploads();

    const result = await submit(review({ body: "" }));

    expect(result.status).toBe(400);
    expect(storage.uploaded).toHaveLength(2);
    await vi.waitFor(() => expect(storage.deleted).toEqual([storage.uploaded]));
    expect(await usage()).toBe(0n);
    expect(await db.review.count()).toBe(0);
  });

  it("answers a refused review without waiting for a Storage that hangs on the cleanup", async () => {
    const storage = fakeUploads();
    storage.control.hangDelete = true;
    const started = Date.now();

    const result = await submit(review({ body: "" }));

    expect(result.status).toBe(400);
    expect(Date.now() - started).toBeLessThan(2000);
    await vi.waitFor(() => expect(storage.deleted).toHaveLength(1));
  });

  it("removes the uploaded photos when saving the review fails unexpectedly", async () => {
    const storage = fakeUploads();
    overrideOnce(db.review, "create", () => async () => {
      throw new Error("database is down");
    });

    await expect(submit(review())).rejects.toThrow("database is down");
    await vi.waitFor(() => expect(storage.deleted).toEqual([storage.uploaded]));
    expect(await usage()).toBe(0n);
  });

  it("answers a failed upload with the fixed text and leaves no photo or count", async () => {
    const storage = fakeUploads();
    storage.control.refuse.set(2, 400);

    const result = await submit(review());

    expect(result).toEqual({
      status: 400,
      body: { error: "Photo storage refused the upload." },
    });
    await vi.waitFor(() => expect(storage.deleted).toEqual([storage.attempted]));
    expect(await usage()).toBe(0n);
  });

  /** The review is stored, then the connection drops: submitReview throws. */
  function failAfterCommit(afterwards?: () => Promise<void>) {
    overrideOnce(db.review, "create", (real) => async (...args) => {
      await real(...args);
      await afterwards?.();
      throw new Error("connection lost");
    });
  }

  it("keeps the photos of a review that was stored although submitReview threw", async () => {
    const storage = fakeUploads();
    failAfterCommit();

    await expect(submit(review())).rejects.toThrow("connection lost");

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(storage.deleted).toEqual([]);
    expect(await db.reviewPhoto.count()).toBe(2);
  });

  it("removes only the photos no review uses", async () => {
    const storage = fakeUploads();
    // The stored review ends up pointing at the first photo only.
    failAfterCommit(async () => {
      await db.reviewPhoto.deleteMany({
        where: { url: { endsWith: storage.uploaded[1] } },
      });
    });

    await expect(submit(review())).rejects.toThrow("connection lost");

    await vi.waitFor(() => expect(storage.deleted).toEqual([[storage.uploaded[1]]]));
    expect(await db.reviewPhoto.count()).toBe(1);
  });

  it("looks only at the submitting shop's photos, not other shops'", async () => {
    const storage = fakeUploads();
    // Another shop's review happens to use the same URL; it must not decide
    // what this shop's cleanup keeps (nor be read by it).
    failAfterCommit(async () => {
      const other = await db.shop.create({ data: { domain: "other.myshopify.com" } });
      await db.reviewPhoto.deleteMany();
      await db.review.deleteMany();
      const review = await db.review.create({
        data: {
          shopId: other.id,
          productId: "1",
          rating: 5,
          authorName: "Ben",
          body: "x",
        },
      });
      await db.reviewPhoto.create({
        data: {
          reviewId: review.id,
          shopId: other.id,
          url: `${STORAGE}/storage/v1/object/public/review-photos/${storage.uploaded[0]}`,
        },
      });
    });

    await expect(submit(review())).rejects.toThrow("connection lost");

    await vi.waitFor(() => expect(storage.deleted).toEqual([storage.uploaded]));
  });

  it("removes nothing when it cannot tell which photos are in use", async () => {
    const storage = fakeUploads();
    failAfterCommit();
    overrideOnce(db.reviewPhoto, "findMany", () => async () => {
      throw new Error("database is down: secret");
    });

    await expect(submit(review())).rejects.toThrow("connection lost");

    await vi.waitFor(() => expect(errorSpy).toHaveBeenCalled());
    expect(storage.deleted).toEqual([]);
    const logged = errorSpy.mock.calls.map((args) => args.join(" ")).join("\n");
    expect(logged).toContain("Could not check which photos are in use: Error");
    expect(logged).not.toContain("secret");
  });

  it("does not remove the photos of a stored review when the counter fails", async () => {
    const storage = fakeUploads();
    overrideOnce(db.storageUsage, "upsert", () => async () => {
      throw new Error("down");
    });

    const result = await submit(review());

    expect(result.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(storage.deleted).toEqual([]);
    expect(await db.reviewPhoto.count()).toBe(2);
  });
});
