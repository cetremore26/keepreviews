import { describe, expect, it } from "vitest";
import {
  FilesAccessError,
  FilesError,
  FilesThrottledError,
  createFiles,
  deleteFiles,
  hasFilesScope,
  readFiles,
} from "../app/services/shopify-files.server";
import { fakeFilesAdmin, type FakeErrorForm } from "./helpers";

const FORMS: FakeErrorForm[] = ["returned", "thrown-graphql", "thrown-response"];
const url = (n: number) => `https://example.com/photo-${n}.jpg`;
/** An admin that adds one userError to the first fileCreate answer. */
function withExtraUserError(
  admin: ReturnType<typeof fakeFilesAdmin>,
  userError: Record<string, unknown>,
) {
  return {
    graphql: async (
      query: string,
      opts?: { variables?: Record<string, unknown> },
    ) => {
      const response = await admin.graphql(query, opts);
      if (!query.includes("fileCreate") || admin.calls.create !== 1) return response;
      const body = await response.json();
      body.data.fileCreate.userErrors.push(userError);
      return Response.json(body);
    },
  };
}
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
    it.each(["null", "empty"] as const)(
      "resubmits one by one when the rejected batch answers files: %s",
      async (answer) => {
        const admin = fakeFilesAdmin();
        admin.control.rejectedFilesAs = answer;
        admin.refuseSource(url(2), "Image URL is invalid");

        const result = await createFiles(admin, inputs(1, 2, 3));

        expect(result).toEqual([
          { key: "k1", fileId: admin.idsFor(url(1))[0] },
          { key: "k2", error: "Image URL is invalid" },
          { key: "k3", fileId: admin.idsFor(url(3))[0] },
        ]);
        expect(admin.createBatches).toEqual([3, 1, 1, 1]);
        expect(admin.files.size).toBe(2);
      },
    );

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

    it("never deletes: when the failed inputs cannot be told it resubmits one by one", async () => {
      const admin = fakeFilesAdmin();
      admin.control.createValidInRefusedBatch = true;
      admin.control.omitUserErrorField = true;
      admin.refuseSource(url(2));

      const result = await createFiles(admin, inputs(1, 2, 3));

      expect(admin.calls.delete).toBe(0);
      expect(admin.createBatches).toEqual([3, 1, 1, 1]);
      expect(result.map((r) => ("fileId" in r ? "created" : "error"))).toEqual([
        "created",
        "error",
        "created",
      ]);
      // The two files of the batch stay as duplicates: Shopify refuses to
      // delete files that are not processed yet, and a duplicate loses nothing.
      expect(admin.files.size).toBe(4);
    });

    it("does the same when the counts do not prove which inputs succeeded", async () => {
      const admin = fakeFilesAdmin();
      admin.control.createValidInRefusedBatch = true;
      admin.refuseSource(url(2));
      // An extra error for input 0, which was created: the counts now say two
      // failed, but three minus two is not the two files that came back.
      const lying = withExtraUserError(admin, {
        field: ["files", "0", "originalSource"],
        message: "Image URL is invalid",
        code: "INVALID",
      });

      const result = await createFiles(lying, inputs(1, 2, 3));

      expect(admin.calls.delete).toBe(0);
      expect(admin.createBatches).toEqual([3, 1, 1, 1]);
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
      const vague = withExtraUserError(admin, {
        field: null,
        message: "Image URL is invalid",
        code: "INVALID",
      });

      await createFiles(vague, inputs(1, 2, 3));

      expect(admin.createBatches).toEqual([3, 1, 1, 1]);
    });

    it("accepts userErrors: null as no errors", async () => {
      const admin = fakeFilesAdmin();
      const nullErrors = {
        graphql: async (
          query: string,
          opts?: { variables?: Record<string, unknown> },
        ) => {
          const body = await (await admin.graphql(query, opts)).json();
          body.data.fileCreate.userErrors = null;
          return Response.json(body);
        },
      };
      const result = await createFiles(nullErrors, inputs(1, 2));
      expect(result.every((r) => "fileId" in r)).toBe(true);
    });

    it("treats a payload with no files at all as nothing created", async () => {
      const nothing = {
        graphql: async () =>
          Response.json({
            data: {
              fileCreate: {
                files: null,
                userErrors: [{ field: null, message: "Nope", code: "INVALID" }],
              },
            },
          }),
      };
      expect(await createFiles(nothing, inputs(1))).toEqual([
        { key: "k1", error: "Nope" },
      ]);
    });

    it.each(["null", "empty"] as const)(
      "reports a single refused input as an error without retrying (files: %s)",
      async (answer) => {
        const admin = fakeFilesAdmin();
        admin.control.rejectedFilesAs = answer;
        admin.refuseSource(url(1), "Image URL is invalid");
        expect(await createFiles(admin, inputs(1))).toEqual([
          { key: "k1", error: "Image URL is invalid" },
        ]);
        expect(admin.calls.create).toBe(1);
      },
    );
  });

  describe("when a call fails part way through", () => {
    it("hands over the files already created", async () => {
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
    });

    it("keeps the results of earlier chunks", async () => {
      const admin = fakeFilesAdmin();
      admin.throttleCall(2);
      const many = Array.from({ length: 251 }, (_, i) => ({ key: `k${i}`, url: url(i) }));

      const error = await createFiles(admin, many).catch((e) => e);

      expect(error).toBeInstanceOf(FilesThrottledError);
      expect(error.results).toHaveLength(250);
      expect(error.results.every((r: { fileId?: string }) => r.fileId)).toBe(true);
    });

    it("has no results when the first call is throttled", async () => {
      const admin = fakeFilesAdmin();
      admin.throttleCall(1);
      const error = await createFiles(admin, inputs(1, 2)).catch((e) => e);
      expect(error).toBeInstanceOf(FilesThrottledError);
      expect(error.results).toEqual([]);
    });

    it("keeps the created ids when a later call fails with a 502", async () => {
      const admin = fakeFilesAdmin();
      const secret = "https://example.com/secret-photo.jpg";
      admin.refuseSource(url(1));
      // The batch is refused (call 1), k1 is refused alone (call 2), k2 is
      // created (call 3), and then Shopify answers 502.
      const flaky = {
        graphql: async (
          query: string,
          opts?: { variables?: Record<string, unknown> },
        ): Promise<Response> => {
          if (admin.calls.create === 3) throw new Response(secret, { status: 502 });
          return admin.graphql(query, opts);
        },
      };

      const error = await createFiles(flaky, inputs(1, 2, 3)).catch((e) => e);

      expect(error).toBeInstanceOf(FilesError);
      expect(error).not.toBeInstanceOf(FilesThrottledError);
      expect(error.results).toEqual([
        { key: "k1", error: "Image URL is invalid" },
        { key: "k2", fileId: admin.idsFor(url(2))[0] },
      ]);
      expect(error.message).not.toContain(secret);
      expect(error.message).toContain("502");
    });

    it("does not guess when files came back in a different number than the inputs", async () => {
      const admin = fakeFilesAdmin();
      const short = {
        graphql: async (
          query: string,
          opts?: { variables?: Record<string, unknown> },
        ) => {
          const response = await admin.graphql(query, opts);
          const body = await response.json();
          body.data.fileCreate.files.pop();
          return Response.json(body);
        },
      };

      const error = await createFiles(short, inputs(1, 2, 3)).catch((e) => e);

      // The files were most likely created, so resubmitting would copy them
      // twice; nothing can be paired, so the chunk reports nothing.
      expect(error).toBeInstanceOf(FilesError);
      expect(error.results).toEqual([]);
      expect(admin.calls.create).toBe(1);
    });

    it("fails with a generic FilesError when the payload is missing", async () => {
      const empty = { graphql: async () => Response.json({ data: { fileCreate: null } }) };
      const error = await createFiles(empty, inputs(1)).catch((e) => e);
      expect(error).toBeInstanceOf(FilesError);
      expect(error.results).toEqual([]);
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
      errors: [{ code: "UNSUPPORTED_IMAGE_FILE_TYPE", details: null, message: "x" }],
    });
    expect((await readFiles(admin, [id])).get(id)).toEqual({
      status: "FAILED",
      url: null,
      errorCode: "UNSUPPORTED_IMAGE_FILE_TYPE",
      errorDetails: null,
    });
  });

  it("fails instead of calling every file GONE when nodes is not one per id", async () => {
    for (const nodes of [null, [], [null]]) {
      const odd = { graphql: async () => Response.json({ data: { nodes } }) };
      const error = await readFiles(odd, ["a", "b"]).catch((e) => e);
      expect(error).toBeInstanceOf(FilesError);
    }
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
  /** Creates files that Shopify has finished with, and returns their ids. */
  async function readyFiles(admin: ReturnType<typeof fakeFilesAdmin>, ...ns: number[]) {
    const created = await createFiles(admin, inputs(...ns));
    for (const n of ns) {
      admin.setState(url(n), {
        fileStatus: "READY",
        imageUrl: `https://cdn.example.com/${n}.jpg`,
      });
    }
    return created.map((c) => ("fileId" in c ? c.fileId : ""));
  }

  it("deletes the files and ignores one that no longer exists", async () => {
    const admin = fakeFilesAdmin();
    const ids = await readyFiles(admin, 1, 2);
    admin.removeFile(ids[0]);

    await deleteFiles(admin, ids);

    expect(admin.files.size).toBe(0);
    expect(admin.deletedIds).toEqual([ids[1]]);
  });

  it("deletes the others one by one when a missing id made Shopify reject the whole call", async () => {
    const admin = fakeFilesAdmin();
    admin.control.rejectWholeDeleteCall = true;
    const ids = await readyFiles(admin, 1, 2, 3);
    admin.removeFile(ids[1]);

    await deleteFiles(admin, ids);

    expect(admin.files.size).toBe(0);
    expect(admin.calls.delete).toBe(1 + 3);
  });

  it("only resubmits the ids that deletedFileIds does not list", async () => {
    const admin = fakeFilesAdmin();
    const ids = await readyFiles(admin, 1, 2, 3);
    admin.removeFile(ids[1]);

    await deleteFiles(admin, ids);

    expect(admin.files.size).toBe(0);
    expect(admin.calls.delete).toBe(1 + 1);
  });

  it("reports a file that is not processed yet as a failure, not as success", async () => {
    const admin = fakeFilesAdmin();
    await createFiles(admin, inputs(1)); // still UPLOADED
    const [id] = [...admin.files.keys()];

    const error = await deleteFiles(admin, [id]).catch((e) => e);

    expect(error).toBeInstanceOf(FilesError);
    expect(error).not.toBeInstanceOf(FilesThrottledError);
    expect(error).not.toBeInstanceOf(FilesAccessError);
    expect(error.message).toContain("NON_READY_STATE");
    expect(admin.files.has(id)).toBe(true);
  });

  it("makes no call for no ids and splits more than 250", async () => {
    const admin = fakeFilesAdmin();
    await deleteFiles(admin, []);
    expect(admin.calls.total).toBe(0);
    const ids = await readyFiles(admin, ...Array.from({ length: 251 }, (_, i) => i + 1));
    const before = admin.calls.delete;
    await deleteFiles(admin, ids);
    expect(admin.calls.delete - before).toBe(2);
    expect(admin.files.size).toBe(0);
  });

  describe("a file that cannot be deleted does not stop the others", () => {
    /** One file still processing (blocked), one gone, one deletable, in that order. */
    async function blockedMissingDeletable(admin: ReturnType<typeof fakeFilesAdmin>) {
      const ids = await readyFiles(admin, 1, 2, 3);
      admin.setState(url(1), { fileStatus: "UPLOADED" });
      admin.removeFile(ids[1]);
      return ids;
    }

    it("still surfaces the blocked file's error and leaves that file in place", async () => {
      const admin = fakeFilesAdmin();
      const ids = await blockedMissingDeletable(admin);

      const error = await deleteFiles(admin, ids).catch((e) => e);

      expect(error).toBeInstanceOf(FilesError);
      expect(error.message).toContain("NON_READY_STATE");
      expect(admin.files.has(ids[2])).toBe(false);
      expect(admin.files.has(ids[0])).toBe(true);
    });

    it("does the same when Shopify rejects the whole call", async () => {
      const admin = fakeFilesAdmin();
      admin.control.rejectWholeDeleteCall = true;
      const ids = await blockedMissingDeletable(admin);

      const error = await deleteFiles(admin, ids).catch((e) => e);

      expect(error).toBeInstanceOf(FilesError);
      expect(admin.files.has(ids[2])).toBe(false);
      expect(admin.files.has(ids[0])).toBe(true);
    });

    it("keeps going past several blocked files and throws once", async () => {
      const admin = fakeFilesAdmin();
      admin.control.rejectWholeDeleteCall = true;
      const ids = await readyFiles(admin, 1, 2, 3, 4);
      admin.setState(url(1), { fileStatus: "UPLOADED" });
      admin.setState(url(3), { fileStatus: "UPLOADED" });

      const error = await deleteFiles(admin, ids).catch((e) => e);

      expect(error).toBeInstanceOf(FilesError);
      expect([...admin.files.keys()]).toEqual([ids[0], ids[2]]);
    });

    it("throws the worst failure when a retry is throttled and another is blocked", async () => {
      const admin = fakeFilesAdmin();
      admin.control.rejectWholeDeleteCall = true;
      const ids = await readyFiles(admin, 1, 2, 3);
      admin.setState(url(1), { fileStatus: "UPLOADED" });
      // Call 1 is the whole chunk, call 2 the retry of the blocked file.
      admin.throttleCall(admin.calls.total + 3);

      const error = await deleteFiles(admin, ids).catch((e) => e);

      expect(error).toBeInstanceOf(FilesThrottledError);
      expect(admin.files.has(ids[2])).toBe(false);
    });
  });

  it("goes on with the later chunks when one chunk fails, then throws once", async () => {
    const admin = fakeFilesAdmin();
    const [real] = await readyFiles(admin, 1);
    const missing = Array.from({ length: 250 }, (_, i) => `gid://shopify/MediaImage/${i + 1000}`);
    // The next call is the first chunk's.
    admin.throttleCall(admin.calls.total + 1);

    const error = await deleteFiles(admin, [...missing, real]).catch((e) => e);

    expect(error).toBeInstanceOf(FilesThrottledError);
    expect(admin.files.has(real)).toBe(false);
  });

  it("throws a generic error, without Shopify's message, for any other userError", async () => {
    const secret = "https://example.com/private-photo.jpg";
    const admin = {
      graphql: async () =>
        Response.json({
          data: {
            fileDelete: {
              deletedFileIds: null,
              userErrors: [{ field: ["fileIds"], message: secret, code: "FILE_LOCKED" }],
            },
          },
        }),
    };
    const error = await deleteFiles(admin, ["gid://shopify/MediaImage/1"]).catch((e) => e);
    expect(error).toBeInstanceOf(FilesError);
    expect(error).not.toBeInstanceOf(FilesThrottledError);
    expect(error).not.toBeInstanceOf(FilesAccessError);
    expect(error.message).toContain("FILE_LOCKED");
    expect(error.message).not.toContain(secret);
  });

  it("throws the access failure when another chunk was only throttled", async () => {
    let call = 0;
    const mixed = {
      graphql: async (): Promise<Response> => {
        call += 1;
        throw new Response("", { status: call === 1 ? 429 : 403 });
      },
    };
    const ids = Array.from({ length: 251 }, (_, i) => `gid://shopify/MediaImage/${i + 1}`);
    await expect(deleteFiles(mixed, ids)).rejects.toBeInstanceOf(FilesAccessError);
  });

  it("fails when the payload is missing", async () => {
    const empty = { graphql: async () => Response.json({ data: { fileDelete: null } }) };
    await expect(deleteFiles(empty, ["a"])).rejects.toBeInstanceOf(FilesError);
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
  // Every call gets its own Response: a body can be read only once.
  const thrown = (make: () => unknown) => ({
    graphql: async (): Promise<Response> => {
      throw make();
    },
  });
  const returned = (make: () => Response) => ({
    graphql: async (): Promise<Response> => make(),
  });

  const cases: [string, { graphql: () => Promise<Response> }][] = [
    ["a thrown Error", thrown(() => new Error(`fetch failed for ${secret}`))],
    ["a thrown 500 Response", thrown(() => new Response(secret, { status: 500 }))],
    [
      "a thrown library error with a 502",
      thrown(() => Object.assign(new Error(secret), { response: { code: 502, body: secret } })),
    ],
    [
      "an unknown GraphQL error in the body",
      returned(() =>
        Response.json({
          errors: [{ message: secret, extensions: { code: "INTERNAL_SERVER_ERROR" } }],
        }),
      ),
    ],
    ["a returned 500", returned(() => new Response(secret, { status: 500 }))],
  ];

  it.each(cases)(
    "%s propagates as a generic FilesError without the details",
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
        expect(error).toBeInstanceOf(FilesError);
        expect(error).not.toBeInstanceOf(FilesThrottledError);
        expect(error).not.toBeInstanceOf(FilesAccessError);
        expect(String(error.message)).not.toContain(secret);
        expect(String(error.message)).not.toContain("example.com");
      }
    },
  );

  it("names the HTTP status, from a Response and from a library error", async () => {
    const asResponse = await readFiles(
      thrown(() => new Response("", { status: 503 })),
      ["a"],
    ).catch((e) => e);
    const asLibrary = await readFiles(
      thrown(() => Object.assign(new Error("x"), { response: { code: 502 } })),
      ["a"],
    ).catch((e) => e);
    expect(asResponse.message).toContain("HTTP 503");
    expect(asLibrary.message).toContain("HTTP 502");
  });

  it("rethrows a thrown redirect untouched, so a loader can finish the re-authentication", async () => {
    const redirect = new Response(null, { status: 302, headers: { Location: "/auth" } });
    const admin = thrown(() => redirect);
    for (const run of [
      () => createFiles(admin, inputs(1)),
      () => readFiles(admin, ["a"]),
      () => deleteFiles(admin, ["a"]),
      () => hasFilesScope(admin),
    ]) {
      const error = await run().then(
        () => undefined,
        (e) => e,
      );
      expect(error).toBe(redirect);
    }
  });

  it("maps an HttpResponseError of 401, 403 and 429 as the library throws it", async () => {
    const lib = (code: number) =>
      thrown(() => Object.assign(new Error("x"), { response: { code, body: {} } }));
    await expect(readFiles(lib(401), ["a"])).rejects.toBeInstanceOf(FilesAccessError);
    await expect(readFiles(lib(403), ["a"])).rejects.toBeInstanceOf(FilesAccessError);
    await expect(readFiles(lib(429), ["a"])).rejects.toBeInstanceOf(FilesThrottledError);
  });

  it("maps returned HTTP 401, 403 and 429 responses", async () => {
    const status = (code: number) => returned(() => new Response("", { status: code }));
    await expect(readFiles(status(401), ["a"])).rejects.toBeInstanceOf(FilesAccessError);
    await expect(readFiles(status(403), ["a"])).rejects.toBeInstanceOf(FilesAccessError);
    await expect(readFiles(status(429), ["a"])).rejects.toBeInstanceOf(FilesThrottledError);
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
