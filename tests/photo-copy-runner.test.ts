import { Prisma } from "@prisma/client";
import { SessionNotFoundError } from "@shopify/shopify-app-remix/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import db from "../app/db.server";
import { action as cronAction } from "../app/routes/cron.copy-review-photos";
import { action as scopesUpdateAction } from "../app/routes/webhooks.app.scopes_update";
import {
  describeFailure,
  runAllPhotoCopies,
  runPhotoCopies,
  startPhotoCopies,
  whenPhotoCopiesIdle,
  type AdminForShop,
} from "../app/services/photo-copy-runner.server";
import type { AdminClient } from "../app/services/shopify-files.server";
import { SHOP_DOMAIN, fakeFilesAdmin, resetDatabase } from "./helpers";

// The routes and the runner's default adminFor reach Shopify through
// shopify.server; the tests stand in for the two functions they use.
const shopify = vi.hoisted(() => ({ webhook: vi.fn(), admin: vi.fn() }));
vi.mock("../app/shopify.server", () => ({
  authenticate: { webhook: shopify.webhook },
  unauthenticated: { admin: shopify.admin },
}));

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const T0 = new Date("2026-12-02T10:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

const OTHER_DOMAIN = "other.myshopify.com";
const SECRET_URL = "https://example.com/secret-photo.jpg";

type Fake = ReturnType<typeof fakeFilesAdmin>;

let shopId: string;
let otherShopId: string;
let sequence = 0;

const source = (n: number | string) => `https://example.com/photo-${n}.jpg`;
const cdn = (n: number | string) => `https://cdn.shopify.com/s/files/1/photo-${n}.jpg?v=1`;

async function review(shop = shopId, data: Partial<Prisma.ReviewUncheckedCreateInput> = {}) {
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

/** An imported photo waiting to be copied, unless `data` says otherwise. */
async function photo(
  reviewId: string,
  n: number | string,
  data: Partial<Prisma.ReviewPhotoUncheckedCreateInput> = {},
) {
  const created = await db.reviewPhoto.create({
    data: {
      reviewId,
      url: source(n),
      sourceUrl: source(n),
      copyStatus: "PENDING",
      createdAt: at(-DAY + ++sequence * SECOND),
      ...data,
    },
  });
  return created.id;
}

async function photos(shop: string, count: number) {
  const reviewId = await review(shop);
  await db.reviewPhoto.createMany({
    data: Array.from({ length: count }, (_, i) => ({
      reviewId,
      url: source(`${shop}-${i}`),
      sourceUrl: source(`${shop}-${i}`),
      copyStatus: "PENDING" as const,
      createdAt: at(-DAY + i * SECOND),
    })),
  });
}

const statuses = async (shop: string) => {
  const rows = await db.reviewPhoto.findMany({
    where: { review: { shopId: shop } },
    select: { copyStatus: true },
  });
  const counts: Record<string, number> = {};
  for (const { copyStatus } of rows) counts[copyStatus] = (counts[copyStatus] ?? 0) + 1;
  return counts;
};

const ready = (admin: Fake, n: number | string) =>
  admin.setState(source(n), { fileStatus: "READY", imageUrl: cdn(n) });

/** A clock that only moves when the runner sleeps, unless a test moves it. */
function fakeTime(start = T0) {
  let current = start;
  const sleeps: number[] = [];
  return {
    now: () => current,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      current = new Date(current.getTime() + ms);
    },
    advance(ms: number) {
      current = new Date(current.getTime() + ms);
    },
    sleeps,
    get current() {
      return current;
    },
  };
}

/** An admin whose every call takes `ms` of the fake clock: a slow Shopify. */
function slow(admin: AdminClient, time: ReturnType<typeof fakeTime>, ms = SECOND): AdminClient {
  return {
    graphql: async (query, opts) => {
      time.advance(ms);
      return admin.graphql(query, opts);
    },
  };
}

const logSpies = () =>
  (["log", "info", "warn", "error"] as const).map((name) =>
    vi.spyOn(console, name).mockImplementation(() => {}),
  );
const logged = (spies: ReturnType<typeof logSpies>) =>
  spies.flatMap((spy) => spy.mock.calls.map((args) => args.map(String).join(" ")));

beforeEach(async () => {
  await resetDatabase();
  shopify.webhook.mockReset();
  shopify.admin.mockReset();
  shopId = (await db.shop.create({ data: { domain: SHOP_DOMAIN } })).id;
  otherShopId = (await db.shop.create({ data: { domain: OTHER_DOMAIN } })).id;
});

afterEach(async () => {
  await whenPhotoCopiesIdle();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await db.session.deleteMany({ where: { shop: { in: [SHOP_DOMAIN, OTHER_DOMAIN] } } });
});

afterAll(async () => {
  await resetDatabase();
  await db.$executeRaw`REINDEX TABLE "Review"`;
  await db.$executeRaw`REINDEX TABLE "ReviewPhoto"`;
  await db.$executeRaw`ANALYZE "Review"`;
  await db.$executeRaw`ANALYZE "ReviewPhoto"`;
  await db.$disconnect();
});

describe("describeFailure", () => {
  it("gives the class, a Prisma code and an HTTP status, never the message", () => {
    const known = new Prisma.PrismaClientKnownRequestError(`Unique failed on ${SECRET_URL}`, {
      code: "P2002",
      clientVersion: "6",
      meta: { target: SECRET_URL },
    });
    const cases: [unknown, string][] = [
      [new Error(`could not fetch ${SECRET_URL}`), "Error"],
      [new TypeError(SECRET_URL), "TypeError"],
      [known, "PrismaClientKnownRequestError, code P2002"],
      [Object.assign(new Error(SECRET_URL), { code: "P2010" }), "Error, code P2010"],
      // Only Prisma's own codes: anything else in `code` could be anything.
      [Object.assign(new Error("x"), { code: SECRET_URL }), "Error"],
      [new Response(SECRET_URL, { status: 302 }), "Response, HTTP 302"],
      [{ response: { code: 401, body: SECRET_URL } }, "Object, HTTP 401"],
      [SECRET_URL, "string"],
      [null, "null"],
    ];
    for (const [error, expected] of cases) {
      expect(describeFailure(error)).toBe(expected);
    }
  });
});

describe("runPhotoCopies", () => {
  it("runs passes until nothing is waiting", async () => {
    const admin = fakeFilesAdmin();
    const time = fakeTime();
    const reviewId = await review();
    for (const n of [1, 2, 3]) {
      await photo(reviewId, n);
      ready(admin, n);
    }

    await runPhotoCopies(SHOP_DOMAIN, at(10 * MINUTE), {
      adminFor: async () => admin,
      ...time,
    });

    expect(await statuses(shopId)).toEqual({ COPIED: 3 });
    // Submitted, then checked once Shopify has had the first 5 s.
    expect(time.sleeps).toEqual([5 * SECOND]);
    expect(admin.calls.scopes).toBe(2);
  });

  it("stops at the deadline with photos still waiting", async () => {
    const time = fakeTime();
    const admin = slow(fakeFilesAdmin(), time);
    await photos(shopId, 120);

    await runPhotoCopies(SHOP_DOMAIN, at(3 * SECOND), { adminFor: async () => admin, ...time });

    // Each pass sends 50 and takes 2 s of Shopify's time: the second one
    // ends past the deadline, so there is no third.
    expect(await statuses(shopId)).toEqual({ SUBMITTED: 100, PENDING: 20 });
    expect(time.sleeps).toEqual([]);
  });

  it("waits for the next photo due, at most 10 s, and never past the deadline", async () => {
    const admin = fakeFilesAdmin();
    const time = fakeTime();
    await photo(await review(), 1);
    admin.setState(source(1), { fileStatus: "PROCESSING" });

    const deadline = at(65 * SECOND);
    await runPhotoCopies(SHOP_DOMAIN, deadline, { adminFor: async () => admin, ...time });

    // Checked at 5, 10, 20 and 40 s; the 20 s wait after the third check is
    // cut in two, and after the fourth the next check falls past the deadline.
    expect(time.sleeps).toEqual([5, 5, 10, 10, 10].map((s) => s * SECOND));
    expect(time.current.getTime()).toBeLessThanOrEqual(deadline.getTime());
    expect(await statuses(shopId)).toEqual({ SUBMITTED: 1 });
  });

  it("ends when the app may not use Shopify Files", async () => {
    const admin = fakeFilesAdmin({ scopes: ["read_files"] });
    const time = fakeTime();
    await photo(await review(), 1);

    await runPhotoCopies(SHOP_DOMAIN, at(10 * MINUTE), { adminFor: async () => admin, ...time });

    expect(admin.calls.scopes).toBe(1);
    expect(time.sleeps).toEqual([]);
    expect(await statuses(shopId)).toEqual({ PENDING: 1 });
  });

  it("ends on an unexpected error and logs only what is safe", async () => {
    const time = fakeTime();
    await photo(await review(), 1);
    const spies = logSpies();
    // A redirect is the one thing a Files call lets through untouched.
    const admin: AdminClient = {
      graphql: async () => {
        throw new Response(SECRET_URL, { status: 302, headers: { Location: SECRET_URL } });
      },
    };

    await runPhotoCopies(SHOP_DOMAIN, at(10 * MINUTE), { adminFor: async () => admin, ...time });

    expect(time.sleeps).toEqual([]);
    expect(logged(spies)).toEqual([
      `Photo copies for ${SHOP_DOMAIN} stopped: Response, HTTP 302`,
    ]);
  });

  it("does nothing for a shop without a session, or that does not exist", async () => {
    const time = fakeTime();
    await photo(await review(), 1);
    const spies = logSpies();
    const adminFor = vi.fn<AdminForShop>(async () => null);

    await runPhotoCopies(SHOP_DOMAIN, at(10 * MINUTE), { adminFor, ...time });
    await runPhotoCopies("missing.myshopify.com", at(10 * MINUTE), { adminFor, ...time });

    expect(adminFor).toHaveBeenCalledTimes(1);
    expect(await statuses(shopId)).toEqual({ PENDING: 1 });
    expect(logged(spies)).toEqual([]);
  });
});

describe("startPhotoCopies", () => {
  it("starting twice runs one loop per shop", async () => {
    const admins = new Map([
      [SHOP_DOMAIN, fakeFilesAdmin({ scopes: [] })],
      [OTHER_DOMAIN, fakeFilesAdmin({ scopes: [] })],
    ]);
    const adminFor = vi.fn(async (domain: string) => admins.get(domain) ?? null);

    startPhotoCopies(SHOP_DOMAIN, { adminFor });
    startPhotoCopies(SHOP_DOMAIN, { adminFor });
    startPhotoCopies(OTHER_DOMAIN, { adminFor });
    await whenPhotoCopiesIdle();

    expect(admins.get(SHOP_DOMAIN)!.calls.scopes).toBe(1);
    expect(admins.get(OTHER_DOMAIN)!.calls.scopes).toBe(1);

    // Once a loop is over, the next start runs a new one.
    startPhotoCopies(SHOP_DOMAIN, { adminFor });
    await whenPhotoCopiesIdle();
    expect(admins.get(SHOP_DOMAIN)!.calls.scopes).toBe(2);
  });

  it("never throws, even when adminFor does", async () => {
    const spies = logSpies();
    const adminFor = () => {
      throw new Error(`no admin for ${SECRET_URL}`);
    };

    expect(() => startPhotoCopies(SHOP_DOMAIN, { adminFor })).not.toThrow();
    await whenPhotoCopiesIdle();

    expect(logged(spies)).toEqual([`Photo copies for ${SHOP_DOMAIN} stopped: Error`]);
  });

  it("uses the shop's offline session, and a missing one means nothing to do", async () => {
    const admin = fakeFilesAdmin({ scopes: [] });
    const spies = logSpies();
    shopify.admin.mockResolvedValueOnce({ admin, session: {} });

    startPhotoCopies(SHOP_DOMAIN);
    await whenPhotoCopiesIdle();
    expect(shopify.admin).toHaveBeenCalledWith(SHOP_DOMAIN);
    expect(admin.calls.scopes).toBe(1);

    shopify.admin.mockRejectedValueOnce(new SessionNotFoundError(`no session for ${SHOP_DOMAIN}`));
    startPhotoCopies(SHOP_DOMAIN);
    await whenPhotoCopiesIdle();
    expect(logged(spies)).toEqual([]);

    shopify.admin.mockRejectedValueOnce(new Error(`refresh failed for ${SECRET_URL}`));
    startPhotoCopies(SHOP_DOMAIN);
    await whenPhotoCopiesIdle();
    expect(logged(spies)).toEqual([`Photo copies for ${SHOP_DOMAIN} stopped: Error`]);
  });
});

describe("runAllPhotoCopies", () => {
  it("a shop with no session is skipped and the next one runs", async () => {
    const admin = fakeFilesAdmin();
    const time = fakeTime();
    await photo(await review(), 1);
    await photo(await review(otherShopId), 2);

    const result = await runAllPhotoCopies(at(MINUTE), {
      adminFor: async (domain) => (domain === OTHER_DOMAIN ? admin : null),
      ...time,
    });

    expect(result).toEqual({ shops: 2 });
    expect(await statuses(shopId)).toEqual({ PENDING: 1 });
    expect(await statuses(otherShopId)).toEqual({ SUBMITTED: 1 });
  });

  it("a shop whose admin throws is skipped, without its details, and the next one runs", async () => {
    const admin = fakeFilesAdmin();
    const time = fakeTime();
    await photo(await review(), 1);
    await photo(await review(otherShopId), 2);
    const spies = logSpies();

    await runAllPhotoCopies(at(MINUTE), {
      adminFor: async (domain) => {
        if (domain === OTHER_DOMAIN) return admin;
        throw new TypeError(`fetch failed for ${SECRET_URL}`);
      },
      ...time,
    });

    expect(await statuses(otherShopId)).toEqual({ SUBMITTED: 1 });
    expect(logged(spies)).toEqual([`Photo copies for ${SHOP_DOMAIN} stopped: TypeError`]);
  });

  it("one large shop does not starve another", async () => {
    const time = fakeTime();
    const admin = slow(fakeFilesAdmin(), time);
    await photos(shopId, 500);
    await photos(otherShopId, 1);
    const turns: string[] = [];

    await runAllPhotoCopies(at(5 * SECOND), {
      adminFor: async (domain) => {
        turns.push(domain);
        return admin;
      },
      ...time,
    });

    // The large shop comes first by domain, then each shop gets one pass in
    // turn; at 2 s of Shopify's time a pass, there is room for three.
    expect(turns).toEqual([SHOP_DOMAIN, OTHER_DOMAIN, SHOP_DOMAIN]);
    expect(await statuses(otherShopId)).toEqual({ SUBMITTED: 1 });
    expect(await statuses(shopId)).toEqual({ SUBMITTED: 100, PENDING: 400 });
  });

  it("waits between turns for the first shop due, and lets finished shops go", async () => {
    const admin = fakeFilesAdmin();
    const time = fakeTime();
    await photo(await review(), 1);
    ready(admin, 1);
    await photo(await review(otherShopId), 2, { nextAttemptAt: at(-SECOND) });
    admin.refuseSource(source(2));
    const turns: string[] = [];

    await runAllPhotoCopies(at(MINUTE), {
      adminFor: async (domain) => {
        turns.push(domain);
        return admin;
      },
      ...time,
    });

    // The other shop's only photo fails for good in its first pass, so it
    // leaves; the first shop's photo is checked once its 5 s are up.
    expect(turns).toEqual([SHOP_DOMAIN, OTHER_DOMAIN, SHOP_DOMAIN]);
    expect(time.sleeps).toEqual([5 * SECOND]);
    expect(await statuses(shopId)).toEqual({ COPIED: 1 });
    expect(await statuses(otherShopId)).toEqual({ FAILED: 1 });
  });

  it("visits only shops with photos due or waiting to be adopted", async () => {
    const time = fakeTime();
    const domains = ["a", "b", "c", "d", "e", "f", "g"].map((s) => `${s}.myshopify.com`);
    const ids: Record<string, string> = {};
    for (const domain of domains) {
      ids[domain] = (await db.shop.create({ data: { domain } })).id;
    }
    const unadopted = (n: number, createdAt: Date) => ({
      sourceUrl: null,
      copyStatus: "NONE" as const,
      createdAt,
      url: source(n),
    });
    // Due: never tried, and tried before.
    await photo(await review(ids["a.myshopify.com"]), 1);
    await photo(await review(ids["b.myshopify.com"]), 2, {
      copyStatus: "SUBMITTED",
      shopifyFileId: "gid://shopify/MediaImage/1",
      nextAttemptAt: T0,
    });
    // Not due yet.
    await photo(await review(ids["c.myshopify.com"]), 3, { nextAttemptAt: at(SECOND) });
    // Imported by the previous version during a deploy, two days ago.
    await photo(await review(ids["d.myshopify.com"]), 4, unadopted(4, at(-2 * DAY)));
    // The same, but too old to adopt.
    await photo(await review(ids["e.myshopify.com"]), 5, unadopted(5, at(-8 * DAY)));
    // Uploaded from the storefront: nothing to copy.
    await photo(await review(ids["f.myshopify.com"], { source: "STOREFRONT" }), 6, unadopted(6, T0));
    // Done.
    await photo(await review(ids["g.myshopify.com"]), 7, { copyStatus: "COPIED" });
    const adminFor = vi.fn<AdminForShop>(async () => null);

    const result = await runAllPhotoCopies(at(MINUTE), { adminFor, ...time });

    expect(adminFor.mock.calls.map(([domain]) => domain).sort()).toEqual([
      "a.myshopify.com",
      "b.myshopify.com",
      "d.myshopify.com",
    ]);
    expect(result).toEqual({ shops: 3 });
  });

  it(
    "finds the shops to visit quickly among 50,000 photos",
    async () => {
      const time = fakeTime();
      await db.$executeRaw`REINDEX TABLE "Review"`;
      await db.$executeRaw`REINDEX TABLE "ReviewPhoto"`;
      await db.$executeRaw`ANALYZE "Review"`;
      await db.$executeRaw`ANALYZE "ReviewPhoto"`;
      // A shop whose copies are done, and a big import still queued, loaded
      // after the statistics were taken.
      await db.$executeRaw`
        INSERT INTO "Review" ("id", "shopId", "productId", "rating", "authorName", "body", "source", "importMarketplace", "updatedAt")
        SELECT 'r' || g, CASE WHEN g <= 10000 THEN ${otherShopId} ELSE ${shopId} END,
               '1', 5, 'Ana', 'x', 'IMPORTED', 'LOOX', now()
        FROM generate_series(1, 20000) g`;
      await db.$executeRaw`
        INSERT INTO "ReviewPhoto" ("id", "reviewId", "url", "sourceUrl", "copyStatus", "createdAt")
        SELECT 'p' || r || '_' || k, 'r' || r, 'https://example.com/' || r || '_' || k,
               'https://example.com/' || r || '_' || k,
               CASE WHEN r <= 10000 THEN 'COPIED' ELSE 'PENDING' END::"PhotoCopyStatus",
               ${at(-DAY)}::timestamp(3)
        FROM generate_series(1, 20000) r, generate_series(1, 2) k`;
      // And recent storefront photos, which are NONE too.
      const storefront = await review(otherShopId, { source: "STOREFRONT" });
      await db.$executeRaw`
        INSERT INTO "ReviewPhoto" ("id", "reviewId", "url", "createdAt")
        SELECT 's' || g, ${storefront}, 'https://example.com/s' || g, ${at(-DAY)}::timestamp(3)
        FROM generate_series(1, 10000) g`;
      const adminFor = vi.fn<AdminForShop>(async () => null);

      const started = Date.now();
      const result = await runAllPhotoCopies(at(MINUTE), { adminFor, ...time });
      const elapsed = Date.now() - started;

      expect(result).toEqual({ shops: 1 });
      expect(adminFor).toHaveBeenCalledWith(SHOP_DOMAIN);
      // Loose on purpose, like the queue's own test: it catches a plan that
      // grows with the square of the photos, not a slower shape.
      expect(elapsed).toBeLessThan(5_000);
    },
    60_000,
  );
});

describe("cron route", () => {
  const post = (headers: Record<string, string> = {}) =>
    cronAction({
      request: new Request("https://keepreviews.test/cron/copy-review-photos", {
        method: "POST",
        headers,
      }),
      params: {},
      context: {},
    } as never);

  it("refuses a call without the secret", async () => {
    vi.stubEnv("CRON_SECRET", "test-cron-secret");
    await photo(await review(), 1);

    expect((await post()).status).toBe(401);
    expect((await post({ "x-cron-secret": "wrong" })).status).toBe(401);
    expect(shopify.admin).not.toHaveBeenCalled();
  });

  it("gives every shop with photos due a pass and says how many", async () => {
    vi.stubEnv("CRON_SECRET", "test-cron-secret");
    const admin = fakeFilesAdmin({ scopes: [] });
    shopify.admin.mockResolvedValue({ admin, session: {} });
    await photo(await review(), 1);

    const response = await post({ "x-cron-secret": "test-cron-secret" });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ shops: 1 });
    expect(admin.calls.scopes).toBe(1);
  });
});

describe("scopes_update webhook", () => {
  const SESSION_ID = `offline_${SHOP_DOMAIN}`;

  async function deliver(current: string[]) {
    shopify.webhook.mockResolvedValue({
      payload: { current },
      session: { id: SESSION_ID },
      topic: "APP_SCOPES_UPDATE",
      shop: SHOP_DOMAIN,
    });
    return scopesUpdateAction({
      request: new Request("https://keepreviews.test/webhooks/app/scopes_update", { method: "POST" }),
      params: {},
      context: {},
    } as never);
  }

  beforeEach(async () => {
    await db.session.create({
      data: { id: SESSION_ID, shop: SHOP_DOMAIN, state: "", accessToken: "test-token", scope: "read_products" },
    });
    await photo(await review(), 1);
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("keeps the new scope and starts the copies without waiting for them", async () => {
    const files = fakeFilesAdmin({ scopes: [] });
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const admin: AdminClient = {
      graphql: async (query, opts) => {
        await released;
        return files.graphql(query, opts);
      },
    };
    shopify.admin.mockResolvedValue({ admin, session: {} });

    const response = await deliver(["read_products", "write_files"]);

    expect(response.status).toBe(200);
    const session = await db.session.findUniqueOrThrow({ where: { id: SESSION_ID } });
    expect(session.scope).toBe("read_products,write_files");
    expect(files.calls.scopes).toBe(0);

    release();
    await whenPhotoCopiesIdle();
    expect(files.calls.scopes).toBe(1);
  });

  it("does not start them when the new scopes do not include write_files", async () => {
    const response = await deliver(["read_products"]);
    await whenPhotoCopiesIdle();

    expect(response.status).toBe(200);
    const session = await db.session.findUniqueOrThrow({ where: { id: SESSION_ID } });
    expect(session.scope).toBe("read_products");
    expect(shopify.admin).not.toHaveBeenCalled();
  });
});
