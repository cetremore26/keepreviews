/**
 * A small client for the merchant's Shopify Files. Imported review photos are
 * copied there by Shopify itself (fileCreate takes a URL and Shopify fetches
 * it), so this server never downloads a URL from a CSV.
 *
 * Nothing here logs. Shopify's error details can carry the source URL of a
 * photo, and the URL belongs to the merchant's customer data, so errors that
 * leave this module say what kind of failure it was and nothing else.
 */

export type AdminClient = {
  graphql: (
    query: string,
    opts?: { variables?: Record<string, unknown>; signal?: AbortSignal },
  ) => Promise<Response>;
};

export type CreatedFile =
  | { key: string; fileId: string }
  // `error` is Shopify's own userError message. It may quote the source URL:
  // never log it or show it to anyone.
  | { key: string; error: string };

export type FileState = {
  status: "PROCESSING" | "READY" | "FAILED" | "GONE";
  url: string | null;
  errorCode: string | null;
  /** Shopify's own text. It can contain the source URL: return it, never log it. */
  errorDetails: string | null;
};

/** Every failure that leaves this module. `results` is what createFiles had
 *  decided before it failed, in input order, so that files Shopify already
 *  created are not forgotten (a retry would copy them a second time). It is
 *  empty for the other functions. The message never holds a URL or any detail
 *  of Shopify's answer. */
export class FilesError extends Error {
  results: CreatedFile[] = [];
}

/** Shopify asked us to slow down. Try again later. */
export class FilesThrottledError extends FilesError {}

/** The app may not use Shopify Files (scope missing or revoked, or the session
 *  is no longer valid). Retrying will not help until the merchant acts. */
export class FilesAccessError extends FilesError {}

/** Shopify's limit for fileCreate, fileDelete and nodes(). */
const MAX_PER_CALL = 250;
const ALT_TEXT = "Customer review photo";

const CREATE_MUTATION = `#graphql
  mutation FilesCreate($files: [FileCreateInput!]!) {
    fileCreate(files: $files) {
      files { id fileStatus }
      userErrors { field message code }
    }
  }`;

const READ_QUERY = `#graphql
  query FilesRead($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on MediaImage {
        id
        fileStatus
        fileErrors { code details message }
        image { url }
      }
    }
  }`;

const DELETE_MUTATION = `#graphql
  mutation FilesDelete($fileIds: [ID!]!) {
    fileDelete(fileIds: $fileIds) {
      deletedFileIds
      userErrors { field message code }
    }
  }`;

const SCOPES_QUERY = `#graphql
  query FilesScopes {
    currentAppInstallation { accessScopes { handle } }
  }`;

type Kind = "throttled" | "access" | null;

function kindFromStatus(status: unknown): Kind {
  if (status === 429) return "throttled";
  if (status === 401 || status === 403) return "access";
  return null;
}

/** GraphQL errors come as an array in a response body, and as
 *  { graphQLErrors: [...] } on the GraphqlQueryError the library throws. */
function kindFromGraphqlErrors(errors: unknown): Kind {
  const list = Array.isArray(errors)
    ? errors
    : ((errors as { graphQLErrors?: unknown } | null)?.graphQLErrors ?? []);
  if (!Array.isArray(list)) return null;
  const codes = list.map(
    (e) => (e as { extensions?: { code?: unknown } } | null)?.extensions?.code,
  );
  if (codes.includes("THROTTLED")) return "throttled";
  if (codes.includes("ACCESS_DENIED")) return "access";
  return null;
}

/** What admin.graphql throws (shopify-app-remix 5 over shopify-api 14).
 *  authenticate.admin turns an HTTP error into a thrown Response
 *  (handle-client-error.mjs); unauthenticated.admin has no such wrapper and
 *  throws the library's HttpResponseError (HttpThrottlingError for 429). A 200
 *  with GraphQL errors is a GraphqlQueryError in both. */
function kindFromThrown(error: unknown): Kind {
  if (error instanceof Response) return kindFromStatus(error.status);
  const e = error as {
    response?: { code?: unknown };
    body?: { errors?: unknown };
  } | null;
  return (
    kindFromStatus(e?.response?.code) ?? kindFromGraphqlErrors(e?.body?.errors)
  );
}

function statusOfThrown(error: unknown): number | undefined {
  if (error instanceof Response) return error.status;
  const code = (error as { response?: { code?: unknown } } | null)?.response?.code;
  return typeof code === "number" ? code : undefined;
}

function filesError(kind: Kind, status?: number): FilesError {
  if (kind === "throttled") return new FilesThrottledError("Shopify is throttling Files requests.");
  if (kind === "access") return new FilesAccessError("The app cannot use Shopify Files.");
  // Deliberately plain: the original error may quote a URL.
  return new FilesError(
    status ? `Shopify Files request failed (HTTP ${status}).` : "Shopify Files request failed.",
  );
}

/** How long one call to Shopify may take, answer included. Mutable so a test
 *  need not wait 30 seconds. */
export const filesCallLimit = { ms: 30_000 };

const TIMEOUT_MESSAGE = "Shopify Files did not answer in time.";

/** One GraphQL call, with every failure turned into a FilesError. A call that
 *  takes longer than filesCallLimit is a plain FilesError, like any other
 *  failure that says nothing about the request. */
async function request(
  admin: AdminClient,
  query: string,
  variables: Record<string, unknown>,
): Promise<Record<string, any>> {
  // Passed to the client, which cuts the answer's body short too.
  const signal = AbortSignal.timeout(filesCallLimit.ms);
  let response: Response;
  try {
    response = await admin.graphql(query, { variables, signal });
  } catch (error) {
    if (signal.aborted) throw new FilesError(TIMEOUT_MESSAGE);
    // A redirect is how authenticate.admin asks a loader to re-authenticate;
    // wrapping it would break that.
    if (error instanceof Response && error.status >= 300 && error.status < 400) {
      throw error;
    }
    throw filesError(kindFromThrown(error), statusOfThrown(error));
  }

  const byStatus = kindFromStatus(response.status);
  if (byStatus || !response.ok) throw filesError(byStatus, response.status);

  let body: { data?: Record<string, any>; errors?: unknown };
  try {
    body = await response.json();
  } catch {
    if (signal.aborted) throw new FilesError(TIMEOUT_MESSAGE);
    throw filesError(null);
  }
  if (body.errors) throw filesError(kindFromGraphqlErrors(body.errors));
  if (!body.data) throw filesError(null);
  return body.data;
}

function chunksOf<T>(items: T[]): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += MAX_PER_CALL) {
    chunks.push(items.slice(i, i + MAX_PER_CALL));
  }
  return chunks;
}

export async function hasFilesScope(admin: AdminClient): Promise<boolean> {
  const data = await request(admin, SCOPES_QUERY, {});
  const scopes: { handle?: string }[] =
    data.currentAppInstallation?.accessScopes ?? [];
  return scopes.some((scope) => scope.handle === "write_files");
}

type UserError = { field: string[] | null; message: string };

// Both `files` and the payload itself are nullable in the 2026-10 schema.
type FileCreatePayload = {
  files: { id: string }[] | null;
  userErrors: UserError[] | null;
} | null;

/** Which inputs of a batch the userErrors name, or null when any of them does
 *  not say (then nothing can be paired safely). */
function failedIndexes(
  userErrors: UserError[],
  inputCount: number,
): Map<number, string> | null {
  const failed = new Map<number, string>();
  for (const { field, message } of userErrors) {
    const index = field?.[0] === "files" ? Number(field[1]) : NaN;
    if (!Number.isInteger(index) || index < 0 || index >= inputCount) return null;
    if (!failed.has(index)) failed.set(index, message);
  }
  return failed;
}

async function createChunk(
  admin: AdminClient,
  chunk: { key: string; url: string }[],
  results: CreatedFile[],
): Promise<void> {
  const data = await request(admin, CREATE_MUTATION, {
    files: chunk.map(({ url }) => ({
      originalSource: url,
      contentType: "IMAGE",
      alt: ALT_TEXT,
    })),
  });
  const payload = data.fileCreate as FileCreatePayload;
  if (!payload) throw filesError(null);
  const files = payload.files ?? [];
  const userErrors = payload.userErrors ?? [];

  if (userErrors.length === 0) {
    // Results come back in input order. If the count is off, the files were
    // most likely created but cannot be tied to their keys, and resubmitting
    // would copy them twice: fail, and let this chunk report nothing.
    if (files.length !== chunk.length) throw filesError(null);
    chunk.forEach(({ key }, i) => results.push({ key, fileId: files[i].id }));
    return;
  }

  if (chunk.length === 1) {
    // One input: a file that came back is the file, whatever else was said.
    results.push(
      files.length === 1
        ? { key: chunk[0].key, fileId: files[0].id }
        : { key: chunk[0].key, error: userErrors[0].message },
    );
    return;
  }

  if (files.length > 0) {
    // Shopify created some files in a batch it also complained about. They are
    // in input order, so pair them only when the errors name the inputs that
    // failed and the counts agree.
    const failed = failedIndexes(userErrors, chunk.length);
    if (failed && files.length === chunk.length - failed.size) {
      let next = 0;
      chunk.forEach(({ key }, i) => {
        const message = failed.get(i);
        results.push(
          message !== undefined
            ? { key, error: message }
            : { key, fileId: files[next++].id },
        );
      });
      return;
    }
    // Otherwise the files cannot be tied to their inputs. They are not
    // deleted: Shopify refuses to delete files that are not processed yet, and
    // a duplicate in the merchant's Files loses nothing. Resubmit below.
  }

  // The batch was refused as a whole (or could not be read): one by one, so
  // one bad URL does not take the good ones with it.
  for (const input of chunk) await createChunk(admin, [input], results);
}

/**
 * Asks Shopify to copy each URL into the merchant's Files. Returns one entry
 * per input, in input order. If a call fails part way, the FilesError carries
 * `results`: what was decided so far, including the ids of files already
 * created, so the caller can keep them and retry only the rest.
 */
export async function createFiles(
  admin: AdminClient,
  inputs: { key: string; url: string }[],
): Promise<CreatedFile[]> {
  const results: CreatedFile[] = [];
  try {
    for (const chunk of chunksOf(inputs)) await createChunk(admin, chunk, results);
  } catch (error) {
    if (error instanceof FilesError) error.results = [...results];
    throw error;
  }
  return results;
}

type FileNode = {
  id?: string;
  fileStatus?: string;
  fileErrors?: { code?: string | null; details?: string | null }[];
  image?: { url?: string | null } | null;
} | null;

function toFileState(node: FileNode): FileState {
  // A node that is not a MediaImage matches no fragment and comes back empty.
  if (!node?.id) {
    return { status: "GONE", url: null, errorCode: null, errorDetails: null };
  }
  if (node.fileStatus === "FAILED") {
    const first = node.fileErrors?.[0];
    return {
      status: "FAILED",
      url: null,
      errorCode: first?.code ?? null,
      errorDetails: first?.details ?? null,
    };
  }
  // READY without a CDN url is not usable yet; any status not known here is
  // treated as still in progress rather than as a verdict.
  const url = node.image?.url ?? null;
  if (node.fileStatus === "READY" && url) {
    return { status: "READY", url, errorCode: null, errorDetails: null };
  }
  return { status: "PROCESSING", url: null, errorCode: null, errorDetails: null };
}

export async function readFiles(
  admin: AdminClient,
  ids: string[],
): Promise<Map<string, FileState>> {
  const states = new Map<string, FileState>();
  for (const chunk of chunksOf(ids)) {
    const data = await request(admin, READ_QUERY, { ids: chunk });
    // One node per id, in order. Anything else is a broken answer, and calling
    // every file GONE would make the caller discard good photos.
    if (!Array.isArray(data.nodes) || data.nodes.length !== chunk.length) {
      throw filesError(null);
    }
    const nodes: FileNode[] = data.nodes;
    chunk.forEach((id, i) => states.set(id, toFileState(nodes[i] ?? null)));
  }
  return states;
}

async function deleteChunk(admin: AdminClient, ids: string[]): Promise<void> {
  const data = await request(admin, DELETE_MUTATION, { fileIds: ids });
  const payload = data.fileDelete as {
    deletedFileIds: string[] | null;
    userErrors: { code?: string }[] | null;
  } | null;
  if (!payload) throw filesError(null);

  const userErrors = payload.userErrors ?? [];
  if (userErrors.length === 0) return;

  if (ids.length > 1) {
    // A missing or locked id may have made Shopify reject the whole call, so
    // do not trust the answer: ask again, alone, for every id it did not list
    // as deleted. A failure does not stop the rest; the worst is thrown after.
    const deleted = new Set(payload.deletedFileIds ?? []);
    const failures: unknown[] = [];
    for (const id of ids.filter((id) => !deleted.has(id))) {
      try {
        await deleteChunk(admin, [id]);
      } catch (error) {
        failures.push(error);
      }
    }
    throwWorst(failures);
    return;
  }

  // One id: a missing file is simply gone; anything else means it is still there.
  const others = userErrors.filter((e) => e.code !== "FILE_DOES_NOT_EXIST");
  if (others.length > 0) {
    // NON_READY_STATE and FILE_LOCKED land here: the file is still there, so
    // this is a failure the caller can retry or ignore, not a success.
    const codes = [...new Set(others.map((e) => e.code ?? "UNKNOWN"))].join(", ");
    throw new FilesError(`Shopify could not delete files (${codes}).`);
  }
}

/** Throws the worst of the failures (a redirect first, then access,
 *  throttling, anything else); does nothing for none. */
function throwWorst(failures: unknown[]): void {
  if (failures.length === 0) return;
  const rank = (e: unknown) => {
    if (!(e instanceof FilesError)) return 0;
    if (e instanceof FilesAccessError) return 1;
    return e instanceof FilesThrottledError ? 2 : 3;
  };
  throw failures.sort((a, b) => rank(a) - rank(b))[0];
}

/** Deletes files. A file that no longer exists counts as deleted. One chunk
 *  failing does not stop the others; the worst failure (a redirect first, then
 *  access, throttling, anything else) is thrown at the end. */
export async function deleteFiles(admin: AdminClient, ids: string[]): Promise<void> {
  const failures: unknown[] = [];
  for (const chunk of chunksOf(ids)) {
    try {
      await deleteChunk(admin, chunk);
    } catch (error) {
      failures.push(error);
    }
  }
  throwWorst(failures);
}
