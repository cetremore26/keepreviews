/**
 * Listing and deleting objects in the review-photos bucket, through Supabase
 * Storage's REST API (no SDK, like storage.server.ts). Used to erase photos
 * when Shopify asks us to redact a shop or a customer.
 *
 * Error messages never carry URLs, paths or response bodies: callers log
 * them, and those values can identify a shop or a customer. At most an HTTP
 * status is included.
 */

const MAX_REMOVE_PATHS = 1000;
const DEFAULT_LIST_LIMIT = 1000;
/** How long a call may take, answer included. A call that hangs would hold
 *  the deletion's lease, and the cron's request, for as long as it hangs. */
const CALL_TIMEOUT = 30_000;

/** Storage is not configured, unreachable, or answered 429 or 5xx. The caller
 *  should keep its work and try again later. */
export class StorageUnavailableError extends Error {}

function config() {
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const bucket = process.env.SUPABASE_STORAGE_BUCKET || "review-photos";
  if (!supabaseUrl || !serviceRoleKey) return null;
  return { supabaseUrl, serviceRoleKey, bucket };
}

/** Turns one of our own public photo URLs into its path inside the bucket.
 *  Anything else (another host or bucket, traversal, a query string) is null,
 *  so a URL imported from elsewhere is never treated as ours to delete. */
export function storagePathFromUrl(url: string): string | null {
  const supabaseUrl = process.env.SUPABASE_URL;
  const bucket = process.env.SUPABASE_STORAGE_BUCKET || "review-photos";
  if (!supabaseUrl) return null;

  const base = `${supabaseUrl}/storage/v1/object/public/${bucket}/`;
  if (!url.startsWith(base)) return null;

  const path = url.slice(base.length);
  if (!path || /[?#]/.test(path)) return null;
  try {
    if (decodeURIComponent(path).includes("..")) return null;
  } catch {
    return null;
  }
  return path;
}

async function call(
  path: (cfg: NonNullable<ReturnType<typeof config>>) => string,
  method: "POST" | "DELETE",
  body: unknown,
): Promise<unknown[]> {
  const cfg = config();
  if (!cfg) throw new StorageUnavailableError("Storage is not configured.");

  // Cuts the answer's body short too, not only the wait for its headers.
  const signal = AbortSignal.timeout(CALL_TIMEOUT);
  let response: Response;
  try {
    response = await fetch(`${cfg.supabaseUrl}${path(cfg)}`, {
      method,
      headers: {
        Authorization: `Bearer ${cfg.serviceRoleKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch {
    // Unreachable or out of time: either way, worth another try later.
    throw new StorageUnavailableError("Storage could not be reached.");
  }

  if (response.status === 429 || response.status >= 500 || !response.ok) {
    // Unread, the body would hold its connection until it is collected.
    await response.body?.cancel().catch(() => {});
    if (response.status === 429 || response.status >= 500) {
      throw new StorageUnavailableError(
        `Storage is unavailable (${response.status}).`,
      );
    }
    throw new Error(`Storage request failed (${response.status}).`);
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    if (signal.aborted) {
      throw new StorageUnavailableError("Storage did not answer in time.");
    }
    throw new Error("Storage returned an unreadable answer.");
  }
  if (!Array.isArray(data)) {
    throw new Error("Storage returned an unexpected answer.");
  }
  return data;
}

/** A path or prefix that could reach beyond what it names: traversal, an
 *  absolute path, or an empty segment ("a//b"), which Storage may read as
 *  something other than the folder meant. */
function isUnsafe(path: string): boolean {
  return (
    path === "" ||
    path.includes("..") ||
    path.startsWith("/") ||
    path.includes("//")
  );
}

type StoredObject = {
  name?: unknown;
  id?: unknown;
  created_at?: unknown;
  metadata?: { size?: unknown } | null;
};

function sizeOf(object: StoredObject): number {
  const size = object.metadata?.size;
  return typeof size === "number" && Number.isFinite(size) ? size : 0;
}

/** When Storage says the object was created; null if it does not say. */
function createdAtOf(object: StoredObject): Date | null {
  if (typeof object.created_at !== "string") return null;
  const date = new Date(object.created_at);
  return Number.isNaN(date.getTime()) ? null : date;
}

export type ListedObject = { path: string; size: number; createdAt: Date | null };

/** One page of the files directly under `prefix` (a folder, ending in "/"),
 *  as full paths with their sizes and when each was created, by name or the
 *  oldest first. Folders are skipped, but `entries` counts every row Storage
 *  sent, folders included: Storage lists its folder rows first and applies
 *  `limit` and `offset` to folders and files together, so only `entries`, not
 *  `files.length`, says whether the page was full and how far an offset has
 *  moved. A caller that deletes what it got lists again from `offset` 0 until
 *  a page holds no files; one that leaves files alone must add `entries` for
 *  them (and for the folders) to its offset. */
export async function listObjects(
  prefix: string,
  limit: number = DEFAULT_LIST_LIMIT,
  {
    sortBy = "name",
    offset = 0,
  }: { sortBy?: "name" | "created_at"; offset?: number } = {},
): Promise<{ files: ListedObject[]; entries: number }> {
  if (!prefix.endsWith("/") || isUnsafe(prefix)) {
    throw new Error("Invalid storage prefix.");
  }

  const data = await call(
    (cfg) => `/storage/v1/object/list/${cfg.bucket}`,
    "POST",
    {
      prefix,
      limit,
      offset,
      sortBy: { column: sortBy, order: "asc" },
    },
  );

  const files: ListedObject[] = [];
  for (const item of data as StoredObject[]) {
    // Folders come back without an id.
    if (!item || item.id == null || typeof item.name !== "string") continue;
    files.push({
      path: `${prefix}${item.name}`,
      size: sizeOf(item),
      createdAt: createdAtOf(item),
    });
  }
  return { files, entries: data.length };
}

/** Deletes up to 1,000 paths in one call and reports what Storage says it
 *  removed. Deleting a path that is already gone is not an error. */
export async function removeObjects(
  paths: string[],
): Promise<{ removed: number; bytes: number }> {
  if (paths.length > MAX_REMOVE_PATHS) {
    throw new Error("Too many storage paths.");
  }
  if (paths.some(isUnsafe)) {
    throw new Error("Invalid storage path.");
  }
  if (paths.length === 0) return { removed: 0, bytes: 0 };

  const data = await call(
    (cfg) => `/storage/v1/object/${cfg.bucket}`,
    "DELETE",
    { prefixes: paths },
  );

  let bytes = 0;
  for (const item of data as StoredObject[]) bytes += item ? sizeOf(item) : 0;
  return { removed: data.length, bytes };
}
