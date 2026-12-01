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
    opts?: { variables?: Record<string, unknown> },
  ) => Promise<Response>;
};

export type CreatedFile =
  | { key: string; fileId: string }
  | { key: string; error: string };

export type FileState = {
  status: "PROCESSING" | "READY" | "FAILED" | "GONE";
  url: string | null;
  errorCode: string | null;
  /** Shopify's own text. It can contain the source URL: return it, never log it. */
  errorDetails: string | null;
};

/** What a caller needs when createFiles stops half way: files Shopify already
 *  created must not be forgotten, or a retry would copy them a second time. */
class FilesError extends Error {
  /** Everything decided before the failure, in input order. */
  results: CreatedFile[] = [];
  /** Keys whose files were not created, because the failure came first. */
  notAttempted: string[] = [];
  /** Ids of files that were created but could not be tied to a key or deleted. */
  unpairedFileIds: string[] = [];
}

/** Shopify asked us to slow down. Try again later. */
export class FilesThrottledError extends FilesError {}

/** The app may not use Files (scope missing or revoked, or the session is no
 *  longer valid). Retrying will not help until the merchant acts. */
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

/** What admin.graphql throws in production (shopify-app-remix 5 over
 *  shopify-api 14): a Response for an HTTP error (handle-client-error.mjs), or
 *  the library's own error, which a Response never wraps: GraphqlQueryError for
 *  GraphQL errors on a 200, and HttpResponseError for 429 and the like when
 *  called without the Remix wrapper. */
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

function filesError(kind: Kind, status?: number): Error {
  if (kind === "throttled") return new FilesThrottledError("Shopify is throttling Files requests.");
  if (kind === "access") return new FilesAccessError("The app cannot use Shopify Files.");
  // Deliberately plain: the original error may quote a URL.
  return new Error(
    status ? `Shopify Files request failed (HTTP ${status}).` : "Shopify Files request failed.",
  );
}

/** One GraphQL call, with every failure turned into one of three errors. */
async function request(
  admin: AdminClient,
  query: string,
  variables: Record<string, unknown>,
): Promise<Record<string, any>> {
  let response: Response;
  try {
    response = await admin.graphql(query, { variables });
  } catch (error) {
    throw filesError(
      kindFromThrown(error),
      error instanceof Response ? error.status : undefined,
    );
  }

  const byStatus = kindFromStatus(response.status);
  if (byStatus || !response.ok) throw filesError(byStatus, response.status);

  let body: { data?: Record<string, any>; errors?: unknown };
  try {
    body = await response.json();
  } catch {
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

type FileCreateData = {
  files: { id: string }[];
  userErrors: { field: string[] | null; message: string }[];
};

/** Which inputs of a batch the userErrors name, or null when any of them does
 *  not say (then nothing can be paired safely). */
function failedIndexes(
  userErrors: FileCreateData["userErrors"],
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
  const { files, userErrors } = data.fileCreate as FileCreateData;

  if (userErrors.length === 0) {
    // Results come back in input order. If the count is off, which input each
    // id belongs to is unknown, so do not guess.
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

    // Cannot tell which input each file belongs to. Delete them, so that the
    // resubmission below does not leave every file in the merchant's Files twice.
    const ids = files.map((file) => file.id);
    try {
      await deleteFiles(admin, ids);
    } catch (error) {
      if (error instanceof FilesError) error.unpairedFileIds = ids;
      throw error;
    }
  }

  // The batch was refused as a whole (or undone): one by one, so one bad URL
  // does not take the good ones with it.
  for (const input of chunk) await createChunk(admin, [input], results);
}

/**
 * Asks Shopify to copy each URL into the merchant's Files. Returns one entry
 * per input, in input order. If Shopify throttles us or denies access part way,
 * the thrown FilesThrottledError / FilesAccessError carries `results` (what was
 * decided so far, including the ids of files already created) and
 * `notAttempted` (the keys it never got to), so no file id is lost.
 */
export async function createFiles(
  admin: AdminClient,
  inputs: { key: string; url: string }[],
): Promise<CreatedFile[]> {
  const results: CreatedFile[] = [];
  try {
    for (const chunk of chunksOf(inputs)) await createChunk(admin, chunk, results);
  } catch (error) {
    if (error instanceof FilesError) {
      error.results = results;
      error.notAttempted = inputs.slice(results.length).map(({ key }) => key);
    }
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
    const nodes: FileNode[] = data.nodes ?? [];
    chunk.forEach((id, i) => states.set(id, toFileState(nodes[i] ?? null)));
  }
  return states;
}

export async function deleteFiles(admin: AdminClient, ids: string[]): Promise<void> {
  for (const chunk of chunksOf(ids)) {
    const data = await request(admin, DELETE_MUTATION, { fileIds: chunk });
    const userErrors: { code?: string }[] = data.fileDelete?.userErrors ?? [];
    // A file that is already gone is what we wanted.
    const real = userErrors.filter((e) => e.code !== "FILE_DOES_NOT_EXIST");
    if (real.length > 0) {
      const codes = [...new Set(real.map((e) => e.code ?? "UNKNOWN"))].join(", ");
      throw new Error(`Shopify could not delete files (${codes}).`);
    }
  }
}
