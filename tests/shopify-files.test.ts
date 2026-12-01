import { describe, expect, it } from "vitest";
import {
  FilesAccessError,
  FilesThrottledError,
  createFiles,
  deleteFiles,
  hasFilesScope,
  readFiles,
} from "../app/services/shopify-files.server";
import { fakeFilesAdmin, type FakeErrorForm } from "./helpers";

const FORMS: FakeErrorForm[] = ["returned", "thrown-graphql", "thrown-response"];
const url = (n: number) => `https://example.com/photo-${n}.jpg`;
const inputs = (...ns: number[]) => ns.map((n) => ({ key: `k${n}`, url: url(n) }));

describe("hasFilesScope", () => {
  it("is true only when write_files is among the granted scopes", async () => {
    expect(await hasFilesScope(fakeFilesAdmin())).toBe(true);
    expect(await hasFilesScope(fakeFilesAdmin({ scopes: ["read_files"] }))).toBe(false);
    expect(await hasFilesScope(fakeFilesAdmin({ scopes: [] }))).toBe(false);
  });
});

describe("createFiles", () => {
  it("sends IMAGE files with the fixed alt text and pairs keys with ids in order", async () => {
    const admin = fakeFilesAdmin();
    const sent: unknown[] = [];
    const spy = {
      graphql: (query: string, opts?: { variables?: Record<string, unknown> }) => {
        sent.push(opts?.variables);
        return admin.graphql(query, opts);
      },
    };

    const result = await createFiles(spy, inputs(1, 2, 3));

    expect(sent).toEqual([
      {
        files: [1, 2, 3].map((n) => ({
          originalSource: url(n),
          contentType: "IMAGE",
          alt: "Customer review photo",
        })),
      },
    ]);
    expect(result.map((r) => r.key)).toEqual(["k1", "k2", "k3"]);
    expect(result).toEqual(
      [1, 2, 3].map((n) => ({ key: `k${n}`, fileId: admin.idsFor(url(n))[0] })),
    );
    expect(admin.calls.create).toBe(1);
  });

  it("makes no call for no inputs", async () => {
    const admin = fakeFilesAdmin();
    expect(await createFiles(admin, [])).toEqual([]);
    expect(admin.calls.total).toBe(0);
  });

  it("splits more than 250 inputs into several calls and keeps the order", async () => {
    const admin = fakeFilesAdmin();
    const many = Array.from({ length: 251 }, (_, i) => ({ key: `k${i}`, url: url(i) }));
    const result = await createFiles(admin, many);
    expect(admin.createBatches).toEqual([250, 1]);
    expect(result.map((r) => r.key)).toEqual(many.map((m) => m.key));
    expect(result.every((r) => "fileId" in r)).toBe(true);
  });

  describe("when Shopify rejects a batch, the good URLs still get created", () => {
    it("resubmits one by one when the rejected batch created nothing", async () => {
      const admin = fakeFilesAdmin();
      admin.refuseSource(url(2), "Image URL is invalid");

      const result = await createFiles(admin, inputs(1, 2, 3));

      expect(result).toEqual([
        { key: "k1", fileId: admin.idsFor(url(1))[0] },
        { key: "k2", error: "Image URL is invalid" },
        { key: "k3", fileId: admin.idsFor(url(3))[0] },
      ]);
      expect(admin.createBatches).toEqual([3, 1, 1, 1]);
      expect(admin.files.size).toBe(2);
    });

    it("pairs the files by the error index when the batch created the valid ones", async () => {
      const admin = fakeFilesAdmin();
      admin.control.createValidInRefusedBatch = true;
      admin.refuseSource(url(2), "Image URL is invalid");

      const result = await createFiles(admin, inputs(1, 2, 3));

      expect(result).toEqual([
        { key: "k1", fileId: admin.idsFor(url(1))[0] },
        { key: "k2", error: "Image URL is invalid" },
        { key: "k3", fileId: admin.idsFor(url(3))[0] },
      ]);
      expect(admin.createBatches).toEqual([3]);
      expect(admin.deletedIds).toEqual([]);
    });

    it("deletes what was created and resubmits when the failed inputs cannot be told", async () => {
      const admin = fakeFilesAdmin();
      admin.control.createValidInRefusedBatch = true;
      admin.control.omitUserErrorField = true;
      admin.refuseSource(url(2));

      const result = await createFiles(admin, inputs(1, 2, 3));

      expect(admin.deletedIds).toHaveLength(2);
      expect(admin.createBatches).toEqual([3, 1, 1, 1]);
      expect(result.map((r) => ("fileId" in r ? "created" : "error"))).toEqual([
        "created",
        "error",
        "created",
      ]);
      // Nothing is left behind twice in the merchant's Files.
      expect(admin.files.size).toBe(2);
      expect([...admin.files.values()].map((f) => f.sourceUrl).sort()).toEqual([
        url(1),
        url(3),
      ]);
    });

    it("does the same when the counts do not prove which inputs succeeded", async () => {
      const admin = fakeFilesAdmin();
      admin.control.createValidInRefusedBatch = true;
      admin.refuseSource(url(2));
      // An extra error for input 0, which was created: the counts now say two
      // failed, but three minus two is not the two files that came back.
      const lying = {
        graphql: async (
          query: string,
          opts?: { variables?: Record<string, unknown> },
        ) => {
          const response = await admin.graphql(query, opts);
          if (!query.includes("fileCreate") || admin.calls.create !== 1) return response;
          const body = await response.json();
          body.data.fileCreate.userErrors.push({
            field: ["files", "0", "originalSource"],
            message: "Image URL is invalid",
            code: "INVALID",
          });
          return Response.json(body);
        },
      };

      const result = await createFiles(lying, inputs(1, 2, 3));

      expect(admin.deletedIds).toHaveLength(2);
      expect(admin.files.size).toBe(2);
      expect(result.map((r) => ("fileId" in r ? "created" : "error"))).toEqual([
        "created",
        "error",
        "created",
      ]);
    });

    it("does not trust an error that names no input", async () => {
      const admin = fakeFilesAdmin();
      admin.control.createValidInRefusedBatch = true;
      admin.refuseSource(url(2));
      // A second error for the same input, without a field: the counts still
      // add up, but an error that names nothing proves nothing.
      const vague = {
        graphql: async (
          query: string,
          opts?: { variables?: Record<string, unknown> },
        ) => {
          const response = await admin.graphql(query, opts);
          if (!query.includes("fileCreate") || admin.calls.create !== 1) return response;
          const body = await response.json();
          body.data.fileCreate.userErrors.push({
            field: null,
            message: "Image URL is invalid",
            code: "INVALID",
          });
          return Response.json(body);
        },
      };

      await createFiles(vague, inputs(1, 2, 3));

      expect(admin.deletedIds).toHaveLength(2);
      expect(admin.files.size).toBe(2);
    });

    it("reports a single refused input as an error without retrying", async () => {
      const admin = fakeFilesAdmin();
      admin.refuseSource(url(1), "Image URL is invalid");
      expect(await createFiles(admin, inputs(1))).toEqual([
        { key: "k1", error: "Image URL is invalid" },
      ]);
      expect(admin.calls.create).toBe(1);
    });
  });

  describe("when Shopify throttles part way through", () => {
    it("tells the caller which files exist and which keys were not attempted", async () => {
      const admin = fakeFilesAdmin();
      admin.refuseSource(url(1));
      // Call 1 is the batch; calls 2, 3 and 4 are the single resubmissions.
      admin.throttleCall(4);

      const error = await createFiles(admin, inputs(1, 2, 3)).catch((e) => e);

      expect(error).toBeInstanceOf(FilesThrottledError);
      expect(error.results).toEqual([
        { key: "k1", error: "Image URL is invalid" },
        { key: "k2", fileId: admin.idsFor(url(2))[0] },
      ]);
      expect(error.notAttempted).toEqual(["k3"]);
      expect(error.unpairedFileIds).toEqual([]);
    });

    it("keeps the results of earlier chunks", async () => {
      const admin = fakeFilesAdmin();
      admin.throttleCall(2);
      const many = Array.from({ length: 251 }, (_, i) => ({ key: `k${i}`, url: url(i) }));

      const error = await createFiles(admin, many).catch((e) => e);

      expect(error).toBeInstanceOf(FilesThrottledError);
      expect(error.results).toHaveLength(250);
      expect(error.notAttempted).toEqual(["k250"]);
    });

    it("reports every key as not attempted when the first call is throttled", async () => {
      const admin = fakeFilesAdmin();
      admin.throttleCall(1);
      const error = await createFiles(admin, inputs(1, 2)).catch((e) => e);
      expect(error).toBeInstanceOf(FilesThrottledError);
      expect(error.results).toEqual([]);
      expect(error.notAttempted).toEqual(["k1", "k2"]);
    });

    it("hands over the ids it could not delete", async () => {
      const admin = fakeFilesAdmin();
      admin.control.createValidInRefusedBatch = true;
      admin.control.omitUserErrorField = true;
      admin.refuseSource(url(2));
      admin.throttleCall(2); // the delete

      const error = await createFiles(admin, inputs(1, 2, 3)).catch((e) => e);

      expect(error).toBeInstanceOf(FilesThrottledError);
      expect(error.results).toEqual([]);
      expect(error.notAttempted).toEqual(["k1", "k2", "k3"]);
      expect(error.unpairedFileIds.sort()).toEqual(
        [...admin.files.keys()].sort(),
      );
      expect(error.unpairedFileIds).toHaveLength(2);
    });
  });

  describe.each(FORMS)("errors in the %s form", (form) => {
    it("maps throttling to FilesThrottledError", async () => {
      const admin = fakeFilesAdmin();
      admin.control.errorForm = form;
      admin.throttleCall(1);
      await expect(createFiles(admin, inputs(1))).rejects.toBeInstanceOf(
        FilesThrottledError,
      );
    });

    it("maps a missing write_files scope to FilesAccessError", async () => {
      const admin = fakeFilesAdmin({ scopes: ["read_files"] });
      admin.control.errorForm = form;
      await expect(createFiles(admin, inputs(1))).rejects.toBeInstanceOf(
        FilesAccessError,
      );
    });
  });
});

describe("readFiles", () => {
  const ready = "https://cdn.shopify.com/s/files/1/0001/files/1.jpg?v=1";

  it("maps Shopify's statuses", async () => {
    const admin = fakeFilesAdmin();
    const created = await createFiles(admin, inputs(1, 2, 3, 4, 5));
    const ids = created.map((c) => ("fileId" in c ? c.fileId : ""));
    admin.setState(url(2), { fileStatus: "PROCESSING" });
    admin.setState(url(3), { fileStatus: "READY", imageUrl: ready });
    // READY, but the image has no url yet.
    admin.setState(url(4), { fileStatus: "READY", imageUrl: null });
    admin.setState(url(5), {
      fileStatus: "FAILED",
      errors: [
        {
          code: "UNKNOWN",
          details: `The file does not exist (Unsuccessful HTTP response code: 404, reason: Not Found) - ${url(5)}`,
          message: "Media processing failed",
        },
      ],
    });

    const states = await readFiles(admin, ids);

    const processing = { status: "PROCESSING", url: null, errorCode: null, errorDetails: null };
    expect(states.get(ids[0])).toEqual(processing); // UPLOADED
    expect(states.get(ids[1])).toEqual(processing);
    expect(states.get(ids[2])).toEqual({ ...processing, status: "READY", url: ready });
    expect(states.get(ids[3])).toEqual(processing);
    expect(states.get(ids[4])).toEqual({
      status: "FAILED",
      url: null,
      errorCode: "UNKNOWN",
      errorDetails: expect.stringContaining("HTTP response code: 404"),
    });
    expect(admin.calls.read).toBe(1);
  });

  it("treats a missing node, or one that is not an image, as GONE", async () => {
    const admin = fakeFilesAdmin();
    const [a, b, c] = (await createFiles(admin, inputs(1, 2, 3))).map((r) =>
      "fileId" in r ? r.fileId : "",
    );
    admin.removeFile(a);
    admin.turnIntoNonImage(b);

    const states = await readFiles(admin, [a, b, c, "gid://shopify/MediaImage/999"]);

    const gone = { status: "GONE", url: null, errorCode: null, errorDetails: null };
    expect(states.get(a)).toEqual(gone);
    expect(states.get(b)).toEqual(gone);
    expect(states.get(c)?.status).toBe("PROCESSING");
    expect(states.get("gid://shopify/MediaImage/999")).toEqual(gone);
  });

  it("keeps a FAILED file's code when Shopify gives no details", async () => {
    const admin = fakeFilesAdmin();
    const [r] = await createFiles(admin, inputs(1));
    const id = "fileId" in r ? r.fileId : "";
    admin.setState(url(1), {
      fileStatus: "FAILED",
      errors: [{ code: "UNSUPPORTED_IMAGE_FILE_TYPE", details: "", message: "x" }],
    });
    expect((await readFiles(admin, [id])).get(id)).toMatchObject({
      status: "FAILED",
      errorCode: "UNSUPPORTED_IMAGE_FILE_TYPE",
    });
  });

  it("makes no call for no ids and splits more than 250", async () => {
    const admin = fakeFilesAdmin();
    expect((await readFiles(admin, [])).size).toBe(0);
    expect(admin.calls.total).toBe(0);

    const ids = Array.from({ length: 251 }, (_, i) => `gid://shopify/MediaImage/${i + 1}`);
    const states = await readFiles(admin, ids);
    expect(admin.calls.read).toBe(2);
    expect(states.size).toBe(251);
  });

  describe.each(FORMS)("errors in the %s form", (form) => {
    it("maps throttling to FilesThrottledError", async () => {
      const admin = fakeFilesAdmin();
      admin.control.errorForm = form;
      admin.throttleCall(1);
      await expect(readFiles(admin, ["gid://shopify/MediaImage/1"])).rejects.toBeInstanceOf(
        FilesThrottledError,
      );
    });
  });
});

describe("deleteFiles", () => {
  it("deletes the files and ignores one that no longer exists", async () => {
    const admin = fakeFilesAdmin();
    const created = await createFiles(admin, inputs(1, 2));
    const ids = created.map((c) => ("fileId" in c ? c.fileId : ""));
    admin.removeFile(ids[0]);

    await deleteFiles(admin, ids);

    expect(admin.files.size).toBe(0);
    expect(admin.deletedIds).toEqual([ids[1]]);
  });

  it("makes no call for no ids and splits more than 250", async () => {
    const admin = fakeFilesAdmin();
    await deleteFiles(admin, []);
    expect(admin.calls.total).toBe(0);
    const ids = Array.from({ length: 251 }, (_, i) => `gid://shopify/MediaImage/${i + 1}`);
    await deleteFiles(admin, ids);
    expect(admin.calls.delete).toBe(2);
  });

  it("throws a generic error, without Shopify's message, for any other userError", async () => {
    const secret = "https://example.com/private-photo.jpg";
    const admin = {
      graphql: async () =>
        Response.json({
          data: {
            fileDelete: {
              deletedFileIds: [],
              userErrors: [{ field: ["fileIds"], message: secret, code: "FILE_LOCKED" }],
            },
          },
        }),
    };
    const error = await deleteFiles(admin, ["gid://shopify/MediaImage/1"]).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(FilesThrottledError);
    expect(error).not.toBeInstanceOf(FilesAccessError);
    expect(String(error.message)).not.toContain(secret);
  });

  describe.each(FORMS)("errors in the %s form", (form) => {
    it("maps a missing write_files scope to FilesAccessError", async () => {
      const admin = fakeFilesAdmin({ scopes: ["read_files"] });
      admin.control.errorForm = form;
      await expect(deleteFiles(admin, ["gid://shopify/MediaImage/1"])).rejects.toBeInstanceOf(
        FilesAccessError,
      );
    });
  });
});

describe("errors that are neither throttling nor access", () => {
  const secret = "https://example.com/secret-photo.jpg";
  const thrown = (error: unknown) => ({
    graphql: async (): Promise<Response> => {
      throw error;
    },
  });
  const returned = (response: Response) => ({ graphql: async () => response });

  const cases: [string, ReturnType<typeof thrown>][] = [
    ["a thrown Error", thrown(new Error(`fetch failed for ${secret}`))],
    ["a thrown 500 Response", thrown(new Response(secret, { status: 500 }))],
    [
      "an unknown GraphQL error in the body",
      returned(
        Response.json({ errors: [{ message: secret, extensions: { code: "INTERNAL_SERVER_ERROR" } }] }),
      ),
    ],
    ["a returned 500", returned(new Response(secret, { status: 500 }))],
  ];

  it.each(cases)(
    "%s propagates as a generic error without the details",
    async (_name, admin) => {
      for (const run of [
        () => createFiles(admin, inputs(1)),
        () => readFiles(admin, ["gid://shopify/MediaImage/1"]),
        () => deleteFiles(admin, ["gid://shopify/MediaImage/1"]),
        () => hasFilesScope(admin),
      ]) {
        const error = await run().then(
          () => undefined,
          (e) => e,
        );
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(FilesThrottledError);
        expect(error).not.toBeInstanceOf(FilesAccessError);
        expect(String(error.message)).not.toContain(secret);
        expect(String(error.message)).not.toContain("example.com");
      }
    },
  );

  it("maps an HttpResponseError of 401, 403 and 429 as the library throws it", async () => {
    const lib = (code: number) =>
      thrown(Object.assign(new Error("x"), { response: { code, body: {} } }));
    await expect(readFiles(lib(401), ["a"])).rejects.toBeInstanceOf(FilesAccessError);
    await expect(readFiles(lib(403), ["a"])).rejects.toBeInstanceOf(FilesAccessError);
    await expect(readFiles(lib(429), ["a"])).rejects.toBeInstanceOf(FilesThrottledError);
  });

  it("maps returned HTTP 401, 403 and 429 responses", async () => {
    await expect(readFiles(returned(new Response("", { status: 401 })), ["a"])).rejects.toBeInstanceOf(
      FilesAccessError,
    );
    await expect(readFiles(returned(new Response("", { status: 403 })), ["a"])).rejects.toBeInstanceOf(
      FilesAccessError,
    );
    await expect(readFiles(returned(new Response("", { status: 429 })), ["a"])).rejects.toBeInstanceOf(
      FilesThrottledError,
    );
  });
});

describe("fakeFilesAdmin", () => {
  it("runs the hook during fileCreate, so two passes can overlap", async () => {
    const admin = fakeFilesAdmin();
    let release!: () => void;
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => (entered = resolve));
    admin.control.onFileCreate = () =>
      new Promise<void>((resolve) => {
        release = resolve;
        entered();
      });

    const pending = createFiles(admin, inputs(1));
    await inside;
    expect(admin.files.size).toBe(0);
    release();
    await pending;
    expect(admin.files.size).toBe(1);
  });
});
