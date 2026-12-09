import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  StorageUnavailableError,
  listObjects,
  removeObjects,
  storagePathFromUrl,
} from "../app/services/supabase-storage.server";

const BASE = "https://proj.example.com";
const realTimeout = AbortSignal.timeout.bind(AbortSignal);
const PUBLIC = `${BASE}/storage/v1/object/public/review-photos`;
const SHOP = "shop-a.myshopify.com";

type Call = { url: string; init: RequestInit };
let calls: Call[];

function mockFetch(respond: (call: Call) => Response | Promise<Response>) {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const call = { url, init };
      calls.push(call);
      return respond(call);
    }),
  );
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });
const authHeader = (call: Call) =>
  (call.init.headers as Record<string, string>).Authorization;

beforeEach(() => {
  vi.stubEnv("SUPABASE_URL", BASE);
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-key");
  vi.stubEnv("SUPABASE_STORAGE_BUCKET", "");
  calls = [];
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("storagePathFromUrl", () => {
  it("returns the path inside the bucket for our own public URL", () => {
    expect(storagePathFromUrl(`${PUBLIC}/${SHOP}/abc.jpg`)).toBe(
      `${SHOP}/abc.jpg`,
    );
  });

  it("uses the configured bucket", () => {
    vi.stubEnv("SUPABASE_STORAGE_BUCKET", "other");
    expect(
      storagePathFromUrl(
        `${BASE}/storage/v1/object/public/other/${SHOP}/a.png`,
      ),
    ).toBe(`${SHOP}/a.png`);
    expect(storagePathFromUrl(`${PUBLIC}/${SHOP}/a.png`)).toBeNull();
  });

  it("returns null for another host, another bucket, or a non-public path", () => {
    expect(
      storagePathFromUrl(
        `https://evil.example.com/storage/v1/object/public/review-photos/${SHOP}/a.jpg`,
      ),
    ).toBeNull();
    expect(
      storagePathFromUrl(
        `${BASE}/storage/v1/object/public/other/${SHOP}/a.jpg`,
      ),
    ).toBeNull();
    expect(
      storagePathFromUrl(
        `${BASE}/storage/v1/object/review-photos/${SHOP}/a.jpg`,
      ),
    ).toBeNull();
    expect(storagePathFromUrl("https://example.com/a.jpg")).toBeNull();
    expect(storagePathFromUrl("not a url")).toBeNull();
  });

  it("returns null for traversal, empty paths and query strings", () => {
    expect(
      storagePathFromUrl(`${PUBLIC}/${SHOP}/../shop-b.myshopify.com/a.jpg`),
    ).toBeNull();
    expect(storagePathFromUrl(`${PUBLIC}/%2e%2e/a.jpg`)).toBeNull();
    expect(storagePathFromUrl(`${PUBLIC}/`)).toBeNull();
    expect(storagePathFromUrl(`${PUBLIC}/${SHOP}/a.jpg?x=1`)).toBeNull();
    expect(storagePathFromUrl(`${PUBLIC}/${SHOP}/a.jpg#x`)).toBeNull();
  });

  it("returns null when storage is not configured", () => {
    vi.stubEnv("SUPABASE_URL", "");
    expect(storagePathFromUrl(`${PUBLIC}/${SHOP}/a.jpg`)).toBeNull();
  });
});

describe("listObjects", () => {
  it("posts the listing request and returns full paths and sizes", async () => {
    mockFetch(() =>
      json([
        { name: "a.jpg", id: "1", metadata: { size: 100 } },
        { name: "b.png", id: "2", metadata: { size: 250 } },
      ]),
    );
    const result = await listObjects(`${SHOP}/`, 500, { sortBy: "name" });
    expect(result).toEqual({
      files: [
        { path: `${SHOP}/a.jpg`, size: 100, createdAt: null },
        { path: `${SHOP}/b.png`, size: 250, createdAt: null },
      ],
      entries: 2,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${BASE}/storage/v1/object/list/review-photos`);
    expect(calls[0].init.method).toBe("POST");
    expect(authHeader(calls[0])).toBe("Bearer service-key");
    expect(JSON.parse(calls[0].init.body as string)).toEqual({
      prefix: `${SHOP}/`,
      limit: 500,
      offset: 0,
      sortBy: { column: "name", order: "asc" },
    });
  });

  it("skips folders, tolerating missing sizes", async () => {
    mockFetch(() =>
      json([
        { name: "sub", id: null, metadata: null },
        { name: "c.webp", id: "3" },
      ]),
    );
    const result = await listObjects(`${SHOP}/`, 1000, { sortBy: "name" });
    // The folder row is skipped, but still counts among the entries.
    expect(result).toEqual({
      files: [{ path: `${SHOP}/c.webp`, size: 0, createdAt: null }],
      entries: 2,
    });
    expect(JSON.parse(calls[0].init.body as string).limit).toBe(1000);
  });

  it("can list the oldest first, with when each file was created", async () => {
    mockFetch(() =>
      json([
        { name: "a.jpg", id: "1", created_at: "2026-12-01T10:00:00.123Z" },
        { name: "b.jpg", id: "2", created_at: "not a date" },
        { name: "c.jpg", id: "3", created_at: null },
        { name: "d.jpg", id: "4" },
      ]),
    );
    const result = await listObjects(`${SHOP}/`, 10, { sortBy: "created_at" });
    expect(result.files).toEqual([
      {
        path: `${SHOP}/a.jpg`,
        size: 0,
        createdAt: new Date("2026-12-01T10:00:00.123Z"),
      },
      { path: `${SHOP}/b.jpg`, size: 0, createdAt: null },
      { path: `${SHOP}/c.jpg`, size: 0, createdAt: null },
      { path: `${SHOP}/d.jpg`, size: 0, createdAt: null },
    ]);
    expect(JSON.parse(calls[0].init.body as string).sortBy).toEqual({
      column: "created_at",
      order: "asc",
    });
  });

  it("uses the configured bucket", async () => {
    vi.stubEnv("SUPABASE_STORAGE_BUCKET", "custom");
    mockFetch(() => json([]));
    await listObjects(`${SHOP}/`, 1000, { sortBy: "name" });
    expect(calls[0].url).toBe(`${BASE}/storage/v1/object/list/custom`);
  });

  it.each([
    "",
    SHOP,
    "/",
    `${SHOP}/../x/`,
    "../",
    `${SHOP}//..//`,
    `/${SHOP}/`,
    `${SHOP}//`,
    `${SHOP}//sub/`,
    "//",
  ])("rejects the prefix %j without calling the network", async (prefix) => {
    mockFetch(() => json([]));
    await expect(listObjects(prefix, 1000, { sortBy: "name" })).rejects.toThrow(
      "Invalid storage prefix.",
    );
    expect(calls).toHaveLength(0);
  });
});

describe("removeObjects", () => {
  it("sends DELETE with the paths and sums the returned sizes", async () => {
    mockFetch(() =>
      json([
        { name: `${SHOP}/a.jpg`, metadata: { size: 10 } },
        { name: `${SHOP}/b.jpg`, metadata: { size: 32 } },
        { name: `${SHOP}/c.jpg` },
      ]),
    );
    const paths = [`${SHOP}/a.jpg`, `${SHOP}/b.jpg`, `${SHOP}/c.jpg`];
    const result = await removeObjects(paths);
    expect(result).toEqual({ removed: 3, bytes: 42 });
    expect(calls[0].url).toBe(`${BASE}/storage/v1/object/review-photos`);
    expect(calls[0].init.method).toBe("DELETE");
    expect(authHeader(calls[0])).toBe("Bearer service-key");
    expect(JSON.parse(calls[0].init.body as string)).toEqual({
      prefixes: paths,
    });
  });

  it("makes no call for zero paths", async () => {
    mockFetch(() => json([]));
    expect(await removeObjects([])).toEqual({ removed: 0, bytes: 0 });
    expect(calls).toHaveLength(0);
  });

  it("accepts exactly 1000 paths and rejects 1001", async () => {
    mockFetch(() => json([]));
    const paths = Array.from({ length: 1001 }, (_, i) => `${SHOP}/${i}.jpg`);
    await expect(removeObjects(paths.slice(0, 1000))).resolves.toEqual({
      removed: 0,
      bytes: 0,
    });
    await expect(removeObjects(paths)).rejects.toThrow(
      "Too many storage paths.",
    );
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["a leading slash", `/${SHOP}/a.jpg`],
    ["a double slash", `${SHOP}//a.jpg`],
    ["an empty path", ""],
  ])("rejects %s without calling the network", async (_, bad) => {
    mockFetch(() => json([]));
    await expect(removeObjects([`${SHOP}/a.jpg`, bad])).rejects.toThrow(
      "Invalid storage path.",
    );
    expect(calls).toHaveLength(0);
  });

  it("rejects a path with .. without calling the network", async () => {
    mockFetch(() => json([]));
    await expect(
      removeObjects([`${SHOP}/a.jpg`, `${SHOP}/../shop-b.myshopify.com/a.jpg`]),
    ).rejects.toThrow("Invalid storage path.");
    expect(calls).toHaveLength(0);
  });
});

describe("failures", () => {
  const host = "proj.example.com";
  const operations: [string, () => Promise<unknown>][] = [
    ["listObjects", () => listObjects(`${SHOP}/`, 1000, { sortBy: "name" })],
    ["removeObjects", () => removeObjects([`${SHOP}/a.jpg`])],
  ];

  describe.each(operations)("%s", (_name, run) => {
    it("is unavailable when storage is not configured", async () => {
      vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
      mockFetch(() => json([]));
      await expect(run()).rejects.toBeInstanceOf(StorageUnavailableError);
      expect(calls).toHaveLength(0);
    });

    it("is unavailable on a network error, without leaking the cause", async () => {
      mockFetch(() => {
        throw new Error(`connect ECONNREFUSED ${host} ${SHOP}`);
      });
      const error = (await run().catch((e: Error) => e)) as Error;
      expect(error).toBeInstanceOf(StorageUnavailableError);
      expect(error.message).not.toContain(host);
      expect(error.message).not.toContain(SHOP);
    });

    it.each([429, 500, 503])("is unavailable on %i", async (status) => {
      mockFetch(() => new Response(`oops ${host} ${SHOP}/a.jpg`, { status }));
      const error = (await run().catch((e: Error) => e)) as Error;
      expect(error).toBeInstanceOf(StorageUnavailableError);
      expect(error.message).toContain(String(status));
      expect(error.message).not.toContain(host);
      expect(error.message).not.toContain(SHOP);
      expect(error.message).not.toContain("oops");
    });

    it("throws a plain Error with only the status on another 4xx", async () => {
      mockFetch(
        () => new Response(`denied ${host} ${SHOP}/a.jpg`, { status: 403 }),
      );
      const error = (await run().catch((e: Error) => e)) as Error;
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(StorageUnavailableError);
      expect(error.message).toContain("403");
      expect(error.message).not.toContain(host);
      expect(error.message).not.toContain(SHOP);
      expect(error.message).not.toContain("denied");
    });

    it.each([429, 503, 403])(
      "lets go of the unread body on %i",
      async (status) => {
        let cancelled = false;
        mockFetch(
          () =>
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode("unread"));
                },
                cancel() {
                  cancelled = true;
                },
              }),
              { status },
            ),
        );
        await expect(run()).rejects.toBeInstanceOf(Error);
        expect(cancelled).toBe(true);
      },
    );

    it("gives every call 30 seconds", async () => {
      const signals: AbortSignal[] = [];
      const timeout = vi.spyOn(AbortSignal, "timeout");
      mockFetch(({ init }) => {
        signals.push(init.signal as AbortSignal);
        return json([]);
      });
      await run();
      expect(timeout).toHaveBeenCalledWith(30_000);
      expect(signals).toHaveLength(1);
      expect(signals[0]).toBe(timeout.mock.results[0].value);
    });

    it("is unavailable when the answer does not come in time", async () => {
      // A shorter timeout of the same kind, so the test does not wait 30 s.
      vi.spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout(20));
      mockFetch(
        ({ init }) =>
          // Without a signal this never settles, and the test times out.
          new Promise<Response>((_, reject) => {
            const signal = init.signal;
            signal?.addEventListener("abort", () => reject(signal.reason));
          }),
      );
      const error = (await run().catch((e: Error) => e)) as Error;
      expect(error).toBeInstanceOf(StorageUnavailableError);
      expect(error.message).not.toContain(host);
      expect(error.message).not.toContain(SHOP);
    }, 2000);

    it("is unavailable when the body stops coming before it is complete", async () => {
      vi.spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout(20));
      mockFetch(({ init }) => {
        const signal = init.signal;
        return new Response(
          new ReadableStream({
            start(controller) {
              // Half a list, and the rest never comes unless the call is cut.
              controller.enqueue(new TextEncoder().encode("[{"));
              signal?.addEventListener("abort", () => controller.error(signal.reason));
            },
          }),
          { status: 200 },
        );
      });
      const error = (await run().catch((e: Error) => e)) as Error;
      expect(error).toBeInstanceOf(StorageUnavailableError);
    }, 2000);

    it("throws a plain Error when the body is not a list", async () => {
      mockFetch(() => json({ message: `bad ${host}` }));
      const error = (await run().catch((e: Error) => e)) as Error;
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(StorageUnavailableError);
      expect(error.message).not.toContain(host);
    });
  });
});
