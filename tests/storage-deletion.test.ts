import type { Prisma } from "@prisma/client";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import db from "../app/db.server";
import {
  isShopDomain,
  processStorageDeletions,
} from "../app/services/storage-deletion.server";
import type { AdminClient } from "../app/services/shopify-files.server";
import { action } from "../app/routes/cron.delete-stored-photos";
import { redactShop } from "../app/services/customer-redaction.server";
import { fakeFilesAdmin, resetDatabase } from "./helpers";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const T0 = new Date("2026-12-03T10:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

const PAGE_SIZE = 1000;
const SHOP = "shop-a.myshopify.com";
const OTHER = "shop-b.myshopify.com";
const STORAGE = "https://storage.example.com";

/** A clock the tests move by hand. */
let clock: Date;
const now = () => clock;
const FAR = at(DAY * 365);

type Fake = ReturnType<typeof fakeStorage>;

/**
 * Supabase Storage behind `fetch`, holding files in memory. Lists the files
 * directly under a prefix by name, or by when they were created and then by
 * name when asked, a page at a time, and deletes what exists,
 * answering with what it deleted. The Nth list or delete call (1-based) can be
 * made to fail with a 503, and `onList` runs inside every list call before it
 * answers.
 */
function fakeStorage() {
  const files = new Map<string, number>();
  /** When each file was created; a day before T0 unless a test says. */
  const created = new Map<string, Date>();
  /** Files Storage lists without a creation date. */
  const undated = new Set<string>();
  const createdAt = (path: string) => created.get(path) ?? at(-DAY);
  // Like Postgres, an undated file sorts after every dated one.
  const sortTime = (path: string) =>
    undated.has(path) ? Infinity : createdAt(path).getTime();
  const control = {
    failList: new Set<number>(),
    failRemove: new Set<number>(),
    /** Delete calls answer that nothing was deleted, and delete nothing. */
    removeNothing: false,
    onList: undefined as undefined | ((call: number) => void | Promise<void>),
  };
  /** Folder placeholders Storage lists, id null, ahead of every file and
   *  counted by limit and offset together with the files. */
  const folders: string[] = [];
  const listed: string[] = [];
  const removeBatches: string[][] = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      if (url === `${STORAGE}/storage/v1/object/list/review-photos`) {
        listed.push(body.prefix);
        const call = listed.length;
        await control.onList?.(call);
        if (control.failList.has(call))
          return new Response("down", { status: 503 });
        const byCreation = body.sortBy?.column === "created_at";
        const page = [...files.keys()]
          .filter((path) => path.startsWith(body.prefix))
          .map((path) => path.slice(body.prefix.length))
          .filter((name) => !name.includes("/"))
          .sort()
          .sort((a, b) =>
            byCreation
              ? sortTime(`${body.prefix}${a}`) - sortTime(`${body.prefix}${b}`) || 0
              : 0,
          )
          .map((name, i) => ({
            name,
            id: `object-${i}`,
            ...(undated.has(`${body.prefix}${name}`)
              ? {}
              : { created_at: createdAt(`${body.prefix}${name}`).toISOString() }),
            metadata: { size: files.get(`${body.prefix}${name}`) },
          }));
        const rows = [
          ...folders.map((name) => ({ name, id: null, metadata: null })),
          ...page,
        ];
        return Response.json(rows.slice(body.offset, body.offset + body.limit));
      }
      if (
        url === `${STORAGE}/storage/v1/object/review-photos` &&
        init.method === "DELETE"
      ) {
        removeBatches.push(body.prefixes);
        if (control.failRemove.has(removeBatches.length)) {
          return new Response("down", { status: 503 });
        }
        if (control.removeNothing) return Response.json([]);
        const removed = (body.prefixes as string[]).flatMap((path) => {
          const size = files.get(path);
          if (size === undefined) return [];
          files.delete(path);
          created.delete(path);
          return [{ name: path, metadata: { size } }];
        });
        return Response.json(removed);
      }
      throw new Error("fakeStorage: unexpected request");
    }),
  );

  return {
    files,
    created,
    undated,
    control,
    folders,
    listed,
    removeBatches,
    /** Puts `count` files of `size` bytes in the shop's folder, named
     *  `{name}-00000.jpg` on, created at `when` (by default a day before T0). */
    fill(domain: string, count: number, size = 10, when?: Date, name = "photo") {
      for (let i = 0; i < count; i++) {
        const path = `${domain}/${name}-${String(i).padStart(5, "0")}.jpg`;
        files.set(path, size);
        if (when) created.set(path, when);
      }
    },
    countIn(domain: string) {
      return [...files.keys()].filter((path) => path.startsWith(`${domain}/`))
        .length;
    },
  };
}

let storage: Fake;
let logSpies: MockInstance[];
const logged = () =>
  logSpies.flatMap((spy) => spy.mock.calls.map((args) => args.join(" ")));

beforeEach(async () => {
  await resetDatabase();
  await db.storageUsage.deleteMany();
  vi.stubEnv("SUPABASE_URL", STORAGE);
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-key");
  vi.stubEnv("SUPABASE_STORAGE_BUCKET", "");
  storage = fakeStorage();
  clock = T0;
  logSpies = (["log", "info", "warn", "error"] as const).map((name) =>
    vi.spyOn(console, name).mockImplementation(() => {}),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

afterAll(async () => {
  await resetDatabase();
  await db.storageUsage.deleteMany();
  await db.$disconnect();
});

async function deletion(
  data: Partial<Prisma.StorageDeletionUncheckedCreateInput> = {},
) {
  const created = await db.storageDeletion.create({
    data: {
      kind: "SUPABASE_PREFIX",
      shopDomain: SHOP,
      prefix: `${SHOP}/`,
      nextAttemptAt: at(-MINUTE),
      createdAt: at(-HOUR),
      ...data,
    },
  });
  return created.id;
}

const row = (id: string) =>
  db.storageDeletion.findUniqueOrThrow({ where: { id } });

const run = (
  deps: Parameters<typeof processStorageDeletions>[1] = {},
  deadline = FAR,
) =>
  processStorageDeletions(deadline, {
    now,
    adminFor: async () => null,
    ...deps,
  });

async function usage(totalBytes: bigint) {
  await db.storageUsage.create({ data: { id: "global", totalBytes } });
}
const totalBytes = async () =>
  (await db.storageUsage.findUniqueOrThrow({ where: { id: "global" } }))
    .totalBytes;

describe("isShopDomain", () => {
  it.each(["shop-a.myshopify.com", "0shop.myshopify.com", "a.myshopify.com"])(
    "accepts %s",
    (domain) => expect(isShopDomain(domain)).toBe(true),
  );

  it.each([
    "",
    "myshopify.com",
    ".myshopify.com",
    "-shop.myshopify.com",
    "Shop.myshopify.com",
    "shop.myshopify.com.example.com",
    "shop.example.com",
    "a.b.myshopify.com",
    "shop/..myshopify.com",
    "shop.myshopify.com/",
    " shop.myshopify.com",
  ])("rejects %j", (domain) => expect(isShopDomain(domain)).toBe(false));
});

describe("a shop's folder", () => {
  it("is deleted page by page until the listing comes back empty", async () => {
    storage.fill(SHOP, 2500);
    storage.fill(OTHER, 3);
    const id = await deletion();

    expect(await run()).toEqual({ done: 1, waiting: 0 });

    expect(storage.countIn(SHOP)).toBe(0);
    expect(storage.countIn(OTHER)).toBe(3);
    expect(storage.removeBatches.map((batch) => batch.length)).toEqual([
      1000, 1000, 500,
    ]);
    expect(storage.listed).toEqual([
      `${SHOP}/`,
      `${SHOP}/`,
      `${SHOP}/`,
      `${SHOP}/`,
    ]);
    const done = await row(id);
    expect(done.doneAt).toEqual(T0);
    expect(done.attempts).toBe(0);
  });

  it("never deletes a file uploaded after the deletion was asked for, and is done when only those are left", async () => {
    // The shop reinstalled while its folder's deletion was still pending, and
    // its new photos land in the same folder. By name the new ones come
    // first; by creation the old ones do, and a page has both.
    // Files from up to 5 minutes before it was asked for count as new too:
    // the two clocks may differ, and an old photo cannot be that recent.
    const asked = at(-HOUR);
    storage.fill(SHOP, 1500, 10, at(-2 * DAY), "photo");
    storage.fill(SHOP, 1, 10, at(-HOUR - 5 * MINUTE), "edge");
    storage.fill(SHOP, 1200, 10, at(-HOUR - 5 * MINUTE + SECOND), "new");
    const id = await deletion({ createdAt: asked });

    expect(await run()).toEqual({ done: 1, waiting: 0 });

    const left = [...storage.files.keys()];
    expect(left).toHaveLength(1200);
    expect(left.every((path) => path.startsWith(`${SHOP}/new-`))).toBe(true);
    // Every old file went, the one exactly 5 minutes before included, and no
    // delete ever named a new one.
    expect(storage.removeBatches.map((batch) => batch.length)).toEqual([1000, 501]);
    expect(storage.removeBatches.flat().some((path) => path.includes("/new-"))).toBe(false);
    // Two pages to delete, and one with only new files, which ends it.
    expect(storage.listed).toHaveLength(3);
    expect((await row(id)).doneAt).toEqual(T0);
  });

  it("deletes a file Storage gives no creation date for", async () => {
    storage.fill(SHOP, 3, 10, at(-2 * DAY), "photo");
    storage.fill(SHOP, 2, 10, at(-2 * DAY), "undated");
    for (const path of storage.files.keys()) {
      if (path.includes("/undated-")) storage.undated.add(path);
    }
    storage.fill(SHOP, 2, 10, at(-MINUTE), "new");
    const id = await deletion({ createdAt: at(-HOUR) });

    expect(await run()).toEqual({ done: 1, waiting: 0 });

    expect([...storage.files.keys()].sort()).toEqual([
      `${SHOP}/new-00000.jpg`,
      `${SHOP}/new-00001.jpg`,
    ]);
    expect((await row(id)).doneAt).toEqual(T0);
  });

  it("keeps listing past a full page of new files, and deletes an undated file behind them", async () => {
    // A full page holding only new files does not end the row: Storage sorts a
    // file with no date after every dated one, and that one counts as old.
    storage.fill(SHOP, PAGE_SIZE, 10, at(-MINUTE), "new");
    storage.fill(SHOP, 1, 10, at(-2 * DAY), "undated");
    storage.undated.add(`${SHOP}/undated-00000.jpg`);
    const id = await deletion({ createdAt: at(-HOUR) });

    expect(await run()).toEqual({ done: 1, waiting: 0 });

    expect(storage.files.has(`${SHOP}/undated-00000.jpg`)).toBe(false);
    expect(storage.countIn(SHOP)).toBe(PAGE_SIZE);
    expect(storage.removeBatches).toEqual([[`${SHOP}/undated-00000.jpg`]]);
    expect((await row(id)).doneAt).toEqual(T0);
  });

  it("counts folder rows in a full page, so an undated file behind new ones is still deleted", async () => {
    // Storage lists folder placeholders first and applies limit and offset to
    // them together with the files: 2 folders and 998 new files make a full
    // page of 1000 entries, though only 998 are files.
    storage.folders.push("sub-a", "sub-b");
    storage.fill(SHOP, PAGE_SIZE, 10, at(-MINUTE), "new");
    storage.fill(SHOP, 1, 10, at(-2 * DAY), "undated");
    storage.undated.add(`${SHOP}/undated-00000.jpg`);
    const id = await deletion({ createdAt: at(-HOUR) });

    expect(await run()).toEqual({ done: 1, waiting: 0 });

    expect(storage.files.has(`${SHOP}/undated-00000.jpg`)).toBe(false);
    expect(storage.countIn(SHOP)).toBe(PAGE_SIZE);
    expect((await row(id)).doneAt).toEqual(T0);
  });

  it("deletes what was uploaded between two shop redactions while the first was pending", async () => {
    // Redacted three days ago, with the folder's deletion stuck since. The
    // shop reinstalled, uploaded, uninstalled, and is redacted again now: the
    // pending row is reused, and must now cover the new upload too.
    const real = Date.now();
    const first = await deletion({
      createdAt: new Date(real - 3 * DAY),
      nextAttemptAt: new Date(real - MINUTE),
      attempts: 4,
    });
    storage.fill(SHOP, 1, 10, new Date(real - 4 * DAY), "old");
    storage.fill(SHOP, 1, 10, new Date(real - DAY), "between");

    await redactShop(SHOP);
    clock = new Date(Date.now() + MINUTE);
    expect(await run()).toEqual({ done: 1, waiting: 0 });

    expect((await db.storageDeletion.findMany()).map((r) => r.id)).toEqual([first]);
    expect(storage.countIn(SHOP)).toBe(0);
  });

  it("does not let a pass already running close a row that a second redaction has reused", async () => {
    const real = Date.now();
    const first = await deletion({
      createdAt: new Date(real - 3 * DAY),
      nextAttemptAt: new Date(real - MINUTE),
    });
    storage.fill(SHOP, 1, 10, new Date(real - 4 * DAY), "old");
    storage.fill(SHOP, 1, 10, new Date(real - DAY), "between");
    // The pass holds the lease with the old cutoff when the second redaction
    // arrives.
    storage.control.onList = async (call) => {
      if (call === 1) await redactShop(SHOP);
    };

    clock = new Date(real);
    expect(await run()).toEqual({ done: 0, waiting: 1 });
    expect((await row(first)).doneAt).toBeNull();
    expect(storage.countIn(SHOP)).toBe(1);

    clock = new Date(Date.now() + MINUTE);
    expect(await run()).toEqual({ done: 1, waiting: 0 });
    expect(storage.countIn(SHOP)).toBe(0);
  });

  it("keeps what is left after a failure, waits a minute, and finishes on the next pass", async () => {
    storage.fill(SHOP, 2500);
    storage.control.failRemove.add(2);
    const id = await deletion();

    expect(await run()).toEqual({ done: 0, waiting: 1 });

    expect(storage.countIn(SHOP)).toBe(1500);
    let pending = await row(id);
    expect(pending.doneAt).toBeNull();
    expect(pending.attempts).toBe(1);
    expect(pending.nextAttemptAt).toEqual(at(MINUTE));
    expect(logged()).toEqual([
      `Storage deletion ${id} (SUPABASE_PREFIX) failed: StorageUnavailableError`,
    ]);

    clock = at(MINUTE - SECOND);
    expect(await run()).toEqual({ done: 0, waiting: 1 });
    expect(storage.countIn(SHOP)).toBe(1500);

    clock = at(MINUTE);
    expect(await run()).toEqual({ done: 1, waiting: 0 });
    expect(storage.countIn(SHOP)).toBe(0);
    pending = await row(id);
    expect(pending.doneAt).toEqual(at(MINUTE));
    expect(pending.attempts).toBe(1);
  });

  it("waits 1 min, 10 min, 1 h, 6 h and then 24 h between attempts, without end", async () => {
    storage.fill(SHOP, 1);
    for (let call = 1; call <= 7; call++) storage.control.failList.add(call);
    const id = await deletion();

    const waits: number[] = [];
    for (let attempt = 1; attempt <= 7; attempt++) {
      await run();
      const pending = await row(id);
      expect(pending.attempts).toBe(attempt);
      waits.push(pending.nextAttemptAt.getTime() - clock.getTime());
      clock = pending.nextAttemptAt;
    }

    expect(waits).toEqual([MINUTE, 10 * MINUTE, HOUR, 6 * HOUR, DAY, DAY, DAY]);
    expect(await run()).toEqual({ done: 1, waiting: 0 });
  });

  it("counts a page that deletes nothing as a failed attempt instead of listing it again", async () => {
    storage.fill(SHOP, 5);
    storage.control.removeNothing = true;
    // Only so that a loop that keeps listing ends; one listing is all it may do.
    for (let call = 6; call <= 50; call++) storage.control.failList.add(call);
    const id = await deletion();

    expect(await run()).toEqual({ done: 0, waiting: 1 });

    expect(storage.listed).toHaveLength(1);
    expect(storage.countIn(SHOP)).toBe(5);
    const pending = await row(id);
    expect(pending.attempts).toBe(1);
    expect(pending.nextAttemptAt).toEqual(at(MINUTE));
    expect(logged()).toEqual([
      `Storage deletion ${id} (SUPABASE_PREFIX) failed: NothingDeletedError`,
    ]);
  });

  it("stops between pages at the deadline and is due again at once", async () => {
    storage.fill(SHOP, 2500);
    const id = await deletion();
    storage.control.onList = () => {
      clock = at(31 * SECOND);
    };

    expect(await run({}, at(30 * SECOND))).toEqual({ done: 0, waiting: 1 });

    expect(storage.countIn(SHOP)).toBe(1500);
    const pending = await row(id);
    expect(pending.attempts).toBe(0);
    expect(pending.nextAttemptAt).toEqual(at(31 * SECOND));

    storage.control.onList = undefined;
    expect(await run()).toEqual({ done: 1, waiting: 0 });
    expect(storage.countIn(SHOP)).toBe(0);
  });

  it.each([
    [
      "the domain is not a shop's",
      { shopDomain: "example.com", prefix: "example.com/" },
    ],
    ["the prefix is another shop's", { prefix: `${OTHER}/` }],
    ["the prefix is the shop's with more", { prefix: `${SHOP}/sub/` }],
    ["there is no prefix", { prefix: null }],
  ])(
    "deletes nothing when %s, and gives up with a line of log",
    async (_, data) => {
      storage.fill(SHOP, 2);
      storage.fill(OTHER, 2);
      const id = await deletion(data);

      expect(await run()).toEqual({ done: 1, waiting: 0 });

      expect(storage.listed).toEqual([]);
      expect(storage.removeBatches).toEqual([]);
      expect((await row(id)).doneAt).toEqual(T0);
      expect(logged()).toEqual([
        `Storage deletion ${id} (SUPABASE_PREFIX) can no longer be done: not the shop's own folder.`,
      ]);
    },
  );

  it("does nothing before it is due, and nothing that is done", async () => {
    storage.fill(SHOP, 2);
    await deletion({ nextAttemptAt: at(SECOND) });
    await deletion({ doneAt: at(-MINUTE) });

    expect(await run()).toEqual({ done: 0, waiting: 1 });
    expect(storage.listed).toEqual([]);
  });

  it("does nothing once the deadline has come", async () => {
    storage.fill(SHOP, 2);
    await deletion();

    expect(await run({}, T0)).toEqual({ done: 0, waiting: 1 });
    expect(storage.listed).toEqual([]);
  });
});

describe("a list of paths", () => {
  it("deletes them in calls of up to 1,000 and is done", async () => {
    storage.fill(SHOP, 1200);
    const paths = [...storage.files.keys()];
    const id = await deletion({ kind: "SUPABASE_PATHS", prefix: null, paths });

    expect(await run()).toEqual({ done: 1, waiting: 0 });

    expect(storage.removeBatches.map((batch) => batch.length)).toEqual([
      1000, 200,
    ]);
    expect(storage.countIn(SHOP)).toBe(0);
    expect((await row(id)).doneAt).toEqual(T0);
  });

  it("is done when the files are already gone", async () => {
    const id = await deletion({
      kind: "SUPABASE_PATHS",
      prefix: null,
      paths: [`${SHOP}/gone.jpg`],
    });

    expect(await run()).toEqual({ done: 1, waiting: 0 });
    expect((await row(id)).doneAt).toEqual(T0);
  });

  it("never sends a path outside the shop's own folder", async () => {
    storage.fill(SHOP, 1);
    storage.fill(OTHER, 1);
    const id = await deletion({
      kind: "SUPABASE_PATHS",
      prefix: null,
      paths: [
        `${SHOP}/photo-00000.jpg`,
        `${OTHER}/photo-00000.jpg`,
        `${SHOP}/../${OTHER}/photo-00000.jpg`,
        `${SHOP}//photo-00000.jpg`,
        `${SHOP}/`,
        `/${SHOP}/photo-00000.jpg`,
        "",
      ],
    });

    expect(await run()).toEqual({ done: 1, waiting: 0 });

    expect(storage.removeBatches).toEqual([[`${SHOP}/photo-00000.jpg`]]);
    expect(storage.countIn(OTHER)).toBe(1);
    expect(logged()).toEqual([
      `Storage deletion ${id} (SUPABASE_PATHS) skipped 6 paths outside the shop's folder.`,
    ]);
  });

  it("warns about paths outside the folder only on the first attempt", async () => {
    storage.fill(SHOP, 1);
    storage.control.failRemove.add(1);
    const id = await deletion({
      kind: "SUPABASE_PATHS",
      prefix: null,
      paths: [`${SHOP}/photo-00000.jpg`, `${OTHER}/photo-00000.jpg`],
    });

    expect(await run()).toEqual({ done: 0, waiting: 1 });
    clock = at(MINUTE);
    expect(await run()).toEqual({ done: 1, waiting: 0 });

    expect(logged()).toEqual([
      `Storage deletion ${id} (SUPABASE_PATHS) skipped 1 paths outside the shop's folder.`,
      `Storage deletion ${id} (SUPABASE_PATHS) failed: StorageUnavailableError`,
    ]);
    expect(storage.countIn(SHOP)).toBe(0);
  });

  it("retries after a failure", async () => {
    storage.fill(SHOP, 2);
    storage.control.failRemove.add(1);
    const id = await deletion({
      kind: "SUPABASE_PATHS",
      prefix: null,
      paths: [...storage.files.keys()],
    });

    expect(await run()).toEqual({ done: 0, waiting: 1 });
    expect((await row(id)).attempts).toBe(1);

    clock = at(MINUTE);
    expect(await run()).toEqual({ done: 1, waiting: 0 });
    expect(storage.countIn(SHOP)).toBe(0);
  });
});

describe("the storage counter", () => {
  it("goes down by what was deleted", async () => {
    await usage(100_000n);
    storage.fill(SHOP, 2500, 10);
    await deletion();

    await run();

    expect(await totalBytes()).toBe(75_000n);
  });

  it("goes down by the paths deleted, not by those already gone", async () => {
    await usage(1_000n);
    storage.fill(SHOP, 2, 100);
    await deletion({
      kind: "SUPABASE_PATHS",
      prefix: null,
      paths: [...storage.files.keys(), `${SHOP}/gone.jpg`],
    });

    await run();

    expect(await totalBytes()).toBe(800n);
  });

  it("never goes below zero", async () => {
    await usage(100n);
    storage.fill(SHOP, 30, 10);
    await deletion();

    await run();

    expect(await totalBytes()).toBe(0n);
  });

  it("is not created when it does not exist", async () => {
    storage.fill(SHOP, 3, 10);
    await deletion();

    expect(await run()).toEqual({ done: 1, waiting: 0 });
    expect(await db.storageUsage.count()).toBe(0);
  });
});

describe("copies in Shopify Files", () => {
  function filesAdmin(options: { scopes?: string[] } = {}) {
    const admin = fakeFilesAdmin(options);
    for (const n of [1, 2]) {
      const id = `gid://shopify/MediaImage/${n}`;
      admin.files.set(id, {
        id,
        sourceUrl: `https://example.com/photo-${n}.jpg`,
        alt: "Customer review photo",
        fileStatus: "READY",
      });
    }
    return admin;
  }
  const fileIds = ["gid://shopify/MediaImage/1", "gid://shopify/MediaImage/2"];
  const filesDeletion = () =>
    deletion({ kind: "SHOPIFY_FILES", prefix: null, fileIds });

  it("deletes them with the shop's admin and is done", async () => {
    const admin = filesAdmin();
    const adminFor = vi.fn(async () => admin as AdminClient);
    const id = await filesDeletion();

    expect(await run({ adminFor })).toEqual({ done: 1, waiting: 0 });

    expect(adminFor).toHaveBeenCalledWith(SHOP);
    expect(admin.deletedIds).toEqual(fileIds);
    expect((await row(id)).doneAt).toEqual(T0);
    expect(storage.listed).toEqual([]);
  });

  it("is done, with a line of log, when the shop has no session", async () => {
    const id = await filesDeletion();

    expect(await run({ adminFor: async () => null })).toEqual({
      done: 1,
      waiting: 0,
    });

    expect((await row(id)).doneAt).toEqual(T0);
    expect(logged()).toEqual([
      `Storage deletion ${id} (SHOPIFY_FILES) can no longer be done: no session.`,
    ]);
  });

  it("is done, with a line of log, when the app may not use Files", async () => {
    const admin = filesAdmin({ scopes: ["read_files"] });
    const id = await filesDeletion();

    expect(await run({ adminFor: async () => admin })).toEqual({
      done: 1,
      waiting: 0,
    });

    expect(admin.files.size).toBe(2);
    expect((await row(id)).doneAt).toEqual(T0);
    expect(logged()).toEqual([
      `Storage deletion ${id} (SHOPIFY_FILES) can no longer be done: no access to Files.`,
    ]);
  });

  it("waits a minute when Shopify throttles, without spending an attempt", async () => {
    const admin = filesAdmin();
    admin.throttleCall(1);
    const id = await filesDeletion();

    expect(await run({ adminFor: async () => admin })).toEqual({
      done: 0,
      waiting: 1,
    });

    const pending = await row(id);
    expect(pending.attempts).toBe(0);
    expect(pending.nextAttemptAt).toEqual(at(MINUTE));
    expect(logged()).toEqual([]);

    clock = at(MINUTE);
    expect(await run({ adminFor: async () => admin })).toEqual({
      done: 1,
      waiting: 0,
    });
    expect(admin.files.size).toBe(0);
  });

  it("tries again a file that is not ready yet, until it is deleted", async () => {
    // customers/redact queues the file of a copy Shopify has not finished.
    const admin = filesAdmin();
    admin.files.get(fileIds[1])!.fileStatus = "UPLOADED";
    const id = await filesDeletion();

    expect(await run({ adminFor: async () => admin })).toEqual({
      done: 0,
      waiting: 1,
    });
    expect(admin.files.has(fileIds[1])).toBe(true);
    expect(await row(id)).toMatchObject({
      attempts: 1,
      doneAt: null,
      nextAttemptAt: at(MINUTE),
    });
    expect(logged()).toEqual([
      `Storage deletion ${id} (SHOPIFY_FILES) failed: FilesError`,
    ]);

    admin.files.get(fileIds[1])!.fileStatus = "READY";
    clock = at(MINUTE);
    expect(await run({ adminFor: async () => admin })).toEqual({
      done: 1,
      waiting: 0,
    });
    expect(admin.files.size).toBe(0);
    expect((await row(id)).doneAt).toEqual(at(MINUTE));
  });

  it("spends an attempt on any other failure", async () => {
    const broken: AdminClient = {
      graphql: async () => new Response("oops", { status: 502 }),
    };
    const id = await filesDeletion();

    expect(await run({ adminFor: async () => broken })).toEqual({
      done: 0,
      waiting: 1,
    });
    expect((await row(id)).attempts).toBe(1);

    expect(
      await run({
        adminFor: async () => {
          throw new Error("session store down");
        },
      }),
    ).toEqual({ done: 0, waiting: 1 });
    expect((await row(id)).attempts).toBe(1); // not due yet

    clock = at(MINUTE);
    await run({
      adminFor: async () => {
        throw new Error("session store down");
      },
    });
    expect((await row(id)).attempts).toBe(2);
    expect(logged()).toEqual([
      `Storage deletion ${id} (SHOPIFY_FILES) failed: FilesError`,
      `Storage deletion ${id} (SHOPIFY_FILES) failed: Error`,
    ]);
  });
});

describe("two processors", () => {
  it("at once never take the same deletion", async () => {
    storage.fill(SHOP, 3);
    storage.fill(OTHER, 3);
    const first = await deletion({ nextAttemptAt: at(-2 * MINUTE) });
    const second = await deletion({ shopDomain: OTHER, prefix: `${OTHER}/` });
    let inner: Awaited<ReturnType<typeof run>> | undefined;
    storage.control.onList = async () => {
      storage.control.onList = undefined;
      inner = await run();
    };

    const outer = await run();

    expect(outer.done + (inner?.done ?? 0)).toBe(2);
    expect([outer.done, inner?.done]).toEqual([1, 1]);
    // Each folder listed once with its files and once empty: never twice over.
    expect(
      storage.listed.filter((prefix) => prefix === `${SHOP}/`),
    ).toHaveLength(2);
    expect(
      storage.listed.filter((prefix) => prefix === `${OTHER}/`),
    ).toHaveLength(2);
    expect((await row(first)).doneAt).toEqual(T0);
    expect((await row(second)).doneAt).toEqual(T0);
  });

  it("never let a pass whose lease ran out overwrite what a newer one did", async () => {
    storage.fill(SHOP, 3);
    const id = await deletion();
    // The first pass stalls in its first listing past its 10-minute lease; a
    // second pass takes the deletion over and finishes it. Then the first
    // pass's listing fails.
    storage.control.failList.add(1);
    storage.control.onList = async (call) => {
      if (call !== 1) return;
      await processStorageDeletions(FAR, { now: () => at(11 * MINUTE) });
    };

    expect(await run()).toEqual({ done: 0, waiting: 0 });

    const finished = await row(id);
    expect(finished.doneAt).toEqual(at(11 * MINUTE));
    expect(finished.attempts).toBe(0);
    expect(storage.countIn(SHOP)).toBe(0);
    expect(logged()).toEqual([]);
  });

  // Waiting would last until the transaction below times out, and fail it. The
  // time allowed is generous because opening a connection can take seconds.
  it("skip a deletion another transaction has locked instead of waiting for it", async () => {
    storage.fill(SHOP, 2);
    storage.fill(OTHER, 2);
    const locked = await deletion({ nextAttemptAt: at(-2 * MINUTE) });
    const free = await deletion({ shopDomain: OTHER, prefix: `${OTHER}/` });

    const result = await db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "StorageDeletion" WHERE "id" = ${locked} FOR UPDATE`;
        return run();
      },
      { timeout: 8000 },
    );

    expect(result).toEqual({ done: 1, waiting: 1 });
    expect((await row(free)).doneAt).toEqual(T0);
    expect((await row(locked)).doneAt).toBeNull();
    expect(storage.countIn(SHOP)).toBe(2);
  }, 15_000);
});

describe("a deletion stuck for 7 days", () => {
  const STUCK = `(SUPABASE_PREFIX) has not finished after 7 days.`;
  const warnings = () => logged().filter((line) => line.endsWith(STUCK));
  const makeDue = (id: string) =>
    db.storageDeletion.update({
      where: { id },
      data: { nextAttemptAt: clock },
    });

  it("is logged with its id, at most once a day", async () => {
    storage.fill(SHOP, 1);
    for (let call = 1; call <= 10; call++) storage.control.failList.add(call);
    const id = await deletion({ createdAt: at(-7 * DAY - MINUTE) });
    const young = await deletion({
      createdAt: at(-5 * DAY),
      shopDomain: OTHER,
      prefix: `${OTHER}/`,
    });

    await run();
    expect(warnings()).toEqual([`Storage deletion ${id} ${STUCK}`]);
    expect((await row(id)).lastWarnedAt).toEqual(T0);
    expect((await row(young)).lastWarnedAt).toBeNull();

    clock = at(23 * HOUR);
    await makeDue(id);
    await run();
    expect(warnings()).toHaveLength(1);

    clock = at(DAY);
    await makeDue(id);
    await run();
    expect(warnings()).toEqual([
      `Storage deletion ${id} ${STUCK}`,
      `Storage deletion ${id} ${STUCK}`,
    ]);
    expect((await row(id)).lastWarnedAt).toEqual(at(DAY));
  });
});

describe("a deletion whose every pass dies before it ends", () => {
  const STUCK = `(SUPABASE_PREFIX) has not finished after 7 days.`;
  const warnings = () => logged().filter((line) => line.endsWith(STUCK));

  it("is still logged when it is taken, at most once a day", async () => {
    storage.fill(SHOP, 1);
    const id = await deletion({ createdAt: at(-8 * DAY) });
    // Each pass hangs in the listing until the test lets it go, standing in
    // for one that the process dies in, so no outcome is ever recorded.
    const seen: { warnings: number; lastWarnedAt: Date | null }[] = [];
    let release!: () => void;
    const hung = new Promise<void>((done) => (release = done));
    storage.control.onList = async () => {
      seen.push({
        warnings: warnings().length,
        lastWarnedAt: (await row(id)).lastWarnedAt,
      });
      await hung;
    };
    for (let call = 1; call <= 10; call++) storage.control.failList.add(call);

    // The first pass takes it and hangs.
    const first = run();
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    // Its lease runs out: a second pass takes it, within the day.
    clock = at(11 * MINUTE);
    const second = run();
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    // A day after the first warning, a third.
    clock = at(DAY);
    await db.storageDeletion.update({ where: { id }, data: { nextAttemptAt: clock } });
    const third = run();
    await vi.waitFor(() => expect(seen).toHaveLength(3));

    expect(seen).toEqual([
      { warnings: 1, lastWarnedAt: T0 },
      { warnings: 1, lastWarnedAt: T0 },
      { warnings: 2, lastWarnedAt: at(DAY) },
    ]);
    expect(warnings()).toEqual([
      `Storage deletion ${id} ${STUCK}`,
      `Storage deletion ${id} ${STUCK}`,
    ]);

    // Let them end: the third holds the lease and records its failure, the
    // others' leases are gone. None of them warns again.
    release();
    await Promise.all([first, second, third]);
    expect(warnings()).toHaveLength(2);
  });
});

describe("finished deletions", () => {
  it("are deleted 30 days after they finished, and nothing else is", async () => {
    const old = await deletion({ doneAt: at(-31 * DAY) });
    const edge = await deletion({ doneAt: at(-30 * DAY + MINUTE) });
    const pending = await deletion({ createdAt: at(-90 * DAY) });
    const later = await deletion({
      nextAttemptAt: at(HOUR),
      createdAt: at(-90 * DAY),
    });

    expect(await run()).toEqual({ done: 1, waiting: 1 });

    const left = (await db.storageDeletion.findMany()).map((r) => r.id);
    expect(left).not.toContain(old);
    expect(left).toContain(edge);
    expect(left).toContain(later);
    // The pending row was due, so this run finished it; it is kept for 30 days.
    expect(left).toContain(pending);
  });

  it("are deleted even when nothing is due", async () => {
    const old = await deletion({ doneAt: at(-40 * DAY) });
    expect(await run()).toEqual({ done: 0, waiting: 0 });
    expect(await db.storageDeletion.count({ where: { id: old } })).toBe(0);
  });
});

describe("logs", () => {
  it("never hold a path, a shop domain or a URL", async () => {
    storage.fill(SHOP, 3);
    storage.control.failList.add(1);
    await deletion({ createdAt: at(-8 * DAY) });
    await deletion({
      kind: "SUPABASE_PATHS",
      prefix: null,
      paths: [`${OTHER}/photo-00000.jpg`, `${SHOP}/photo-00000.jpg`],
    });
    await deletion({ prefix: `${OTHER}/` });
    await deletion({
      kind: "SHOPIFY_FILES",
      prefix: null,
      fileIds: ["gid://shopify/MediaImage/9"],
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error(
          `connect ECONNREFUSED ${STORAGE}/${SHOP}/photo-00000.jpg`,
        );
      }),
    );

    await run();

    const lines = logged();
    expect(lines.length).toBeGreaterThanOrEqual(4);
    for (const line of lines) {
      expect(line).not.toContain(SHOP);
      expect(line).not.toContain(OTHER);
      expect(line).not.toContain("example.com");
      expect(line).not.toContain("/");
      expect(line).not.toContain(".jpg");
    }
  });
});

describe("cron route", () => {
  const post = (headers: Record<string, string> = {}) =>
    action({
      request: new Request(
        "https://keepreviews.test/cron/delete-stored-photos",
        {
          method: "POST",
          headers,
        },
      ),
      params: {},
      context: {},
    } as never);

  beforeEach(() => vi.stubEnv("CRON_SECRET", "test-cron-secret"));

  it("does nothing without the secret", async () => {
    storage.fill(SHOP, 2);
    await deletion({ nextAttemptAt: new Date(Date.now() - MINUTE) });

    expect((await post()).status).toBe(401);
    expect((await post({ "x-cron-secret": "wrong-cron-secret" })).status).toBe(
      401,
    );
    expect(storage.listed).toEqual([]);
  });

  it("runs the due deletions and answers how many are done and waiting", async () => {
    storage.fill(SHOP, 2);
    await deletion({ nextAttemptAt: new Date(Date.now() - MINUTE) });
    await deletion({ nextAttemptAt: new Date(Date.now() + HOUR) });

    const response = await post({ "x-cron-secret": "test-cron-secret" });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ done: 1, waiting: 1 });
    expect(storage.countIn(SHOP)).toBe(0);
  });

  it("answers a fixed 500 when the run fails, and logs nothing of the cause", async () => {
    vi.spyOn(db, "$queryRaw").mockRejectedValue(
      new Error(`database said something about ${SHOP}/photo-00000.jpg`),
    );

    const response = await post({ "x-cron-secret": "test-cron-secret" });

    expect(response.status).toBe(500);
    expect(await response.text()).toBe("Could not delete the stored photos.");
    expect(logged()).toEqual(["Storage deletions stopped: Error"]);
  });
});
