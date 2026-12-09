import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { expect } from "vitest";
import db from "../app/db.server";
import { loader as proxyLoader } from "../app/routes/apps.proxy";

export const SHOP_DOMAIN = "keepreviews-test.myshopify.com";

/** Two products, as Shopify knows them: a numeric id (what Liquid's
 *  {{ product.id }} prints, and so what the widget sends) and a handle. The
 *  Admin API only ever hands back the GID form. */
export const PRODUCT_A = {
  numericId: "9392803971322",
  gid: "gid://shopify/Product/9392803971322",
  handle: "linen-shirt",
  title: "Linen Shirt",
};
export const PRODUCT_B = {
  numericId: "9392803971999",
  gid: "gid://shopify/Product/9392803971999",
  handle: "wool-scarf",
  title: "Wool Scarf",
};

/** An `admin` for importReviewsFromCsv that answers the two queries the
 *  importer sends the way Shopify's Admin API does: ids come back as GIDs. */
export function fakeAdmin(catalog = [PRODUCT_A, PRODUCT_B]) {
  return {
    graphql: async (
      query: string,
      opts?: { variables?: Record<string, unknown> },
    ) => {
      const variables = opts?.variables ?? {};

      if (query.includes("ProductsByHandle")) {
        const wanted = [...String(variables.query).matchAll(/handle:'([^']+)'/g)].map(
          (m) => m[1],
        );
        const nodes = catalog
          .filter((p) => wanted.includes(p.handle))
          .map((p) => ({ id: p.gid, handle: p.handle, title: p.title }));
        return Response.json({ data: { products: { nodes } } });
      }

      if (query.includes("ProductsByIds")) {
        const ids = variables.ids as string[];
        // Like the real nodes() query: unknown ids come back as null in place.
        const nodes = ids.map((id) => {
          const product = catalog.find((p) => p.gid === id);
          return product ? { id: product.gid, title: product.title } : null;
        });
        return Response.json({ data: { nodes } });
      }

      throw new Error(`fakeAdmin: unexpected query ${query.slice(0, 60)}`);
    },
  };
}

/** A URL as Shopify's App Proxy delivers it: query params plus a signature
 *  computed per Shopify's documented algorithm. Written out here on purpose
 *  instead of importing the app's verifier, so a bug in one cannot hide in
 *  the other. */
export function signedProxyUrl(pathname: string, params: Record<string, string>) {
  const all: Record<string, string> = {
    shop: SHOP_DOMAIN,
    path_prefix: "/apps/reviews",
    timestamp: String(Math.floor(Date.now() / 1000)),
    ...params,
  };

  const message = Object.entries(all)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join("");
  const signature = crypto
    .createHmac("sha256", process.env.SHOPIFY_API_SECRET!)
    .update(message)
    .digest("hex");

  const url = new URL(`https://keepreviews.test${pathname}`);
  for (const [key, value] of Object.entries({ ...all, signature })) {
    url.searchParams.set(key, value);
  }
  return url;
}

export function csv(header: string[], rows: string[][]): string {
  const line = (cells: string[]) =>
    cells.map((c) => `"${c.replace(/"/g, '""')}"`).join(",");
  return [line(header), ...rows.map(line)].join("\n");
}

/** Empties every table the tests touch, in FK order. */
export async function resetDatabase() {
  await db.rateLimitAttempt.deleteMany();
  await db.auditLog.deleteMany();
  await db.reviewPhoto.deleteMany();
  await db.review.deleteMany();
  await db.reviewImportBatch.deleteMany();
  await db.reviewRequest.deleteMany();
  await db.shop.deleteMany();
  await db.storageDeletion.deleteMany();
}

/**
 * Leaves honest statistics behind after a test that loaded thousands of rows
 * of one kind: a few rows of mixed copyStatus are analysed and then deleted,
 * so pg_stats keeps more than one copyStatus value instead of whatever the
 * load (or an empty table) made it say.
 */
export async function leaveHonestStatistics() {
  await resetDatabase();
  try {
    const shop = await db.shop.create({ data: { domain: "statistics.myshopify.com" } });
    await db.$executeRawUnsafe(
      `INSERT INTO "Review" ("id","shopId","productId","rating","authorName","body","updatedAt")
       SELECT 'stat'||g, '${shop.id}', '1', 5, 'Ana', 'x', now() FROM generate_series(1,50) g`,
    );
    await db.$executeRawUnsafe(
      `INSERT INTO "ReviewPhoto" ("id","reviewId","url","copyStatus")
       SELECT 'sp'||g, 'stat'||g, 'https://cdn.example.com/stat'||g,
              (ARRAY['NONE','PENDING','SUBMITTED','COPIED','FAILED'])[1 + g % 5]::"PhotoCopyStatus"
       FROM generate_series(1,50) g`,
    );
    await db.$executeRawUnsafe(`ANALYZE "Review"`);
    await db.$executeRawUnsafe(`ANALYZE "ReviewPhoto"`);
  } finally {
    // Even if a statement above failed, the sample rows must not stay behind.
    await resetDatabase();
  }
}

/** The SQL of a migration under test, read from the repo so the test runs the
 *  file production will run rather than a copy of it. */
function readMigration(nameSuffix: string): string {
  const root = path.join(process.cwd(), "prisma", "migrations");
  const folder = fs.readdirSync(root).find((name) => name.endsWith(nameSuffix));
  if (!folder) throw new Error(`${nameSuffix} migration not found`);
  return fs.readFileSync(path.join(root, folder, "migration.sql"), "utf8");
}

export const readNormalizeProductIdMigration = () =>
  readMigration("_normalize_review_product_id");

/** The queue migration holds two statements and a prepared statement takes
 *  one, so they come back separately, in file order. */
export const readQueueImportedPhotosMigration = (): string[] =>
  readMigration("_queue_imported_photos")
    .replace(/^--.*$/gm, "")
    .split(/;\s*$/m)
    .map((statement) => statement.trim())
    .filter(Boolean);

/** The photo shop migration, one statement per entry, in file order. Unlike
 *  the queue migration it holds a function whose body has semicolons of its
 *  own, so a statement only ends outside a $$ ... $$ body. */
export const readPhotoShopMigration = (): string[] => {
  const statements: string[] = [];
  let current: string[] = [];
  let inBody = false;
  for (const line of readMigration("_add_review_photo_shop").split(/\r?\n/)) {
    if (!inBody && /^\s*--/.test(line)) continue;
    current.push(line);
    if ((line.match(/\$\$/g) ?? []).length % 2 === 1) inBody = !inBody;
    if (!inBody && /;\s*$/.test(line)) {
      statements.push(current.join("\n").trim().replace(/;$/, ""));
      current = [];
    }
  }
  if (current.join("").trim()) throw new Error("Unterminated statement in the migration");
  return statements;
};

/** Runs a migration's statements one after another. */
export async function runStatements(statements: string[]) {
  for (const statement of statements) await db.$executeRawUnsafe(statement);
}

/** What the storefront widget does: GET the proxy with {{ product.id }}. */
export async function widgetFetch(productId: string) {
  const url = signedProxyUrl("/apps/proxy", { product_id: productId });
  const response = await proxyLoader({
    request: new Request(url),
    params: {},
    context: {},
  } as never);
  expect(response.status).toBe(200);
  return (await response.json()) as {
    reviews: {
      id: string;
      rating: number;
      authorName: string;
      body: string;
      photoUrls: string[];
    }[];
    averageRating: number;
    totalApprovedCount: number;
  };
}

/** What Shopify's GraphqlQueryError looks like when admin.graphql throws it:
 *  the message of the first error, and the whole body kept on `body`. Written
 *  out because @shopify/shopify-api is not a direct dependency of the app. */
class FakeGraphqlQueryError extends Error {
  body: unknown;
  constructor(message: string, body: unknown) {
    super(message);
    this.body = body;
  }
}

export type FakeFileState = {
  fileStatus: "UPLOADED" | "PROCESSING" | "READY" | "FAILED";
  imageUrl?: string | null;
  errors?: { code: string; details: string | null; message: string }[];
};

export type FakeFile = FakeFileState & {
  id: string;
  sourceUrl: string;
  alt: string;
};

/** How the fake reports throttling and missing permission:
 *  - "returned": HTTP 200 with `errors` in the body
 *  - "thrown-graphql": admin.graphql throws a GraphqlQueryError
 *  - "thrown-response": admin.graphql throws a Response, which is what
 *    shopify-app-remix does for an HTTP 429, 401 or 403. */
export type FakeErrorForm = "returned" | "thrown-graphql" | "thrown-response";

type FakeInput = { originalSource: string; alt: string };

/** A stateful stand-in for the merchant's Shopify Files, behind the same
 *  `admin.graphql` the app uses. Answers have the shape Shopify returned in the
 *  1 December 2026 spike: fileCreate gives UPLOADED files in input order, and
 *  userErrors point at an input through field ["files", "<index>", ...]. */
export function fakeFilesAdmin(options: { scopes?: string[] } = {}) {
  const files = new Map<string, FakeFile>();
  /** State to give a file with this source URL, now and when it is created. */
  const stateBySource = new Map<string, FakeFileState>();
  /** URLs whose fileCreate input Shopify refuses, with the message it gives. */
  const refusedSources = new Map<string, string>();
  const throttledCalls = new Set<number>();
  /** Ids that now belong to something that is not a MediaImage. */
  const nonImageIds = new Set<string>();
  let nextId = 1;

  const control = {
    scopes: options.scopes ?? ["read_files", "write_files"],
    errorForm: "returned" as FakeErrorForm,
    /** Whether a batch with a refused input still creates the valid ones. */
    createValidInRefusedBatch: false,
    /** What a fileCreate that created nothing answers for `files`. The 2026-10
     *  schema allows null, and nobody has seen which one Shopify sends. */
    rejectedFilesAs: "null" as "null" | "empty",
    /** A fileDelete with an id that does not exist deletes nothing at all. */
    rejectWholeDeleteCall: false,
    /** Leave `field` out of userErrors, so the failed input cannot be known. */
    omitUserErrorField: false,
    /** Runs inside fileCreate, before the files exist, with the inputs. */
    onFileCreate: undefined as
      | undefined
      | ((inputs: FakeInput[]) => void | Promise<void>),
  };

  const calls = { total: 0, scopes: 0, create: 0, read: 0, delete: 0 };
  /** Number of inputs of each fileCreate call, in call order. */
  const createBatches: number[] = [];
  const deletedIds: string[] = [];

  function failure(kind: "THROTTLED" | "ACCESS_DENIED"): Response {
    const message =
      kind === "THROTTLED" ? "Throttled" : "Access denied for the requested field.";
    const errors = [{ message, extensions: { code: kind } }];
    if (control.errorForm === "thrown-graphql") {
      throw new FakeGraphqlQueryError(message, {
        errors: { graphQLErrors: errors },
      });
    }
    if (control.errorForm === "thrown-response") {
      throw new Response(JSON.stringify({ errors: [{ message }] }), {
        status: kind === "THROTTLED" ? 429 : 403,
      });
    }
    return Response.json({ errors });
  }

  function node(id: string) {
    const file = files.get(id);
    // Like the real query: an unknown id is null, and a node of another type
    // matches no fragment, so it comes back as an empty object.
    if (!file) return null;
    if (nonImageIds.has(id)) return {};
    return {
      id: file.id,
      fileStatus: file.fileStatus,
      fileErrors: file.errors ?? [],
      image: file.imageUrl
        ? { url: file.imageUrl, width: 550, height: 368 }
        : null,
    };
  }

  async function fileCreate(inputs: FakeInput[]) {
    await control.onFileCreate?.(inputs);
    const refused = inputs
      .map((input, index) => ({ input, index }))
      .filter(({ input }) => refusedSources.has(input.originalSource));
    const refusedIndexes = new Set(refused.map(({ index }) => index));
    const userErrors = refused.map(({ input, index }) => ({
      field: control.omitUserErrorField
        ? null
        : ["files", String(index), "originalSource"],
      message: refusedSources.get(input.originalSource),
      code: "INVALID",
    }));

    // A batch with a refused input is refused whole, unless the test asks for
    // the other behaviour: Shopify's docs do not say which one it has.
    const accepted =
      refused.length === 0 || (inputs.length > 1 && control.createValidInRefusedBatch)
        ? inputs.filter((_, index) => !refusedIndexes.has(index))
        : [];
    const created = accepted.map((input) => {
      const file: FakeFile = {
        id: `gid://shopify/MediaImage/${nextId++}`,
        sourceUrl: input.originalSource,
        alt: input.alt,
        ...(stateBySource.get(input.originalSource) ?? {
          fileStatus: "UPLOADED" as const,
        }),
      };
      files.set(file.id, file);
      return file;
    });
    return {
      fileCreate: {
        files:
          created.length === 0 && control.rejectedFilesAs === "null"
            ? null
            : created.map((file) => ({
                id: file.id,
                fileStatus: "UPLOADED",
                alt: file.alt,
                createdAt: "2026-12-01T17:06:28Z",
              })),
        userErrors,
      },
    };
  }

  function fileDelete(ids: string[]) {
    const deletedFileIds: string[] = [];
    const userErrors: { field: string[]; message: string; code: string }[] = [];
    const refuse = (index: number, message: string, code: string) =>
      userErrors.push({ field: ["fileIds", String(index)], message, code });

    ids.forEach((id, index) => {
      if (!files.has(id)) refuse(index, "File does not exist.", "FILE_DOES_NOT_EXIST");
    });
    // Shopify refuses to delete a file that is not READY or FAILED yet.
    ids.forEach((id, index) => {
      const status = files.get(id)?.fileStatus;
      if (status && status !== "READY" && status !== "FAILED") {
        refuse(index, "File is not ready.", "NON_READY_STATE");
      }
    });
    const refusedIndexes = new Set(userErrors.map((e) => Number(e.field[1])));
    const wholeCallRejected = control.rejectWholeDeleteCall && userErrors.length > 0;
    ids.forEach((id, index) => {
      if (wholeCallRejected || refusedIndexes.has(index)) return;
      files.delete(id);
      deletedFileIds.push(id);
      deletedIds.push(id);
    });
    return { fileDelete: { deletedFileIds, userErrors } };
  }

  return {
    graphql: async (
      query: string,
      opts?: { variables?: Record<string, unknown> },
    ) => {
      const variables = opts?.variables ?? {};
      calls.total += 1;
      if (throttledCalls.has(calls.total)) return failure("THROTTLED");

      if (query.includes("accessScopes")) {
        calls.scopes += 1;
        return Response.json({
          data: {
            currentAppInstallation: {
              accessScopes: control.scopes.map((handle) => ({ handle })),
            },
          },
        });
      }
      const canWrite = control.scopes.includes("write_files");
      if (query.includes("fileCreate")) {
        calls.create += 1;
        if (!canWrite) return failure("ACCESS_DENIED");
        const inputs = variables.files as FakeInput[];
        createBatches.push(inputs.length);
        return Response.json({ data: await fileCreate(inputs) });
      }
      if (query.includes("fileDelete")) {
        calls.delete += 1;
        if (!canWrite) return failure("ACCESS_DENIED");
        return Response.json({ data: fileDelete(variables.fileIds as string[]) });
      }
      if (query.includes("nodes(")) {
        calls.read += 1;
        const ids = variables.ids as string[];
        return Response.json({ data: { nodes: ids.map(node) } });
      }
      throw new Error(`fakeFilesAdmin: unexpected query ${query.slice(0, 60)}`);
    },

    /** Everything the fake holds, by id. */
    files,
    calls,
    createBatches,
    deletedIds,
    control,

    /** Sets what files with this source URL report, those that exist and
     *  those created later. */
    setState(sourceUrl: string, state: FakeFileState) {
      stateBySource.set(sourceUrl, state);
      for (const file of files.values()) {
        if (file.sourceUrl === sourceUrl) Object.assign(file, state);
      }
    },
    /** Makes fileCreate refuse this URL with a userError. */
    refuseSource(sourceUrl: string, message = "Image URL is invalid") {
      refusedSources.set(sourceUrl, message);
    },
    /** The Nth graphql call overall (1-based) is throttled and has no effect. */
    throttleCall(n: number) {
      throttledCalls.add(n);
    },
    /** The file disappears: nodes() answers null for its id. */
    removeFile(id: string) {
      files.delete(id);
    },
    /** The id now belongs to something that is not an image. */
    turnIntoNonImage(id: string) {
      nonImageIds.add(id);
    },
    /** Ids of the files created for a source URL, in creation order. */
    idsFor(sourceUrl: string) {
      return [...files.values()]
        .filter((file) => file.sourceUrl === sourceUrl)
        .map((file) => file.id);
    },
  };
}
