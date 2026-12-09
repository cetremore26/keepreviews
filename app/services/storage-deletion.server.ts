import { Prisma, type StorageDeletionKind } from "@prisma/client";
import db from "../db.server";
import { describeFailure } from "../utils/safe-log.server";
import {
  type AdminForShop,
  offlineAdmin,
} from "./photo-copy-runner.server";
import {
  FilesAccessError,
  FilesThrottledError,
  deleteFiles,
} from "./shopify-files.server";
import { listObjects, removeObjects } from "./supabase-storage.server";

/**
 * Erases the photos Shopify asked us to erase (shop/redact, customers/redact).
 * The webhook only writes a StorageDeletion row, because a shop with
 * thousands of photos does not fit in a webhook's few seconds and a failure
 * there would lose the request. This works through the rows until each one
 * is finished, however many tries that takes.
 *
 * All the state is in the row, so passes can overlap or die half way: each
 * one claims a row with a lease, and writes its result only if the row is
 * still under that lease. Deleting a file twice is harmless.
 *
 * Logs carry the row's id and kind and describeFailure's summary, never a
 * path, a shop domain or a URL: a path names the shop, and the photo can show
 * the customer.
 */

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const LEASE = 10 * MINUTE;
/** Storage takes at most 1,000 paths per delete; a page of the listing is the
 *  same, so each page is one delete. */
const PAGE = 1000;
/** Wait after the 1st, 2nd, 3rd, 4th and every later failed attempt. There is
 *  no last attempt: a deletion Shopify asked for has to happen. */
const RETRY_WAITS = [MINUTE, 10 * MINUTE, HOUR, 6 * HOUR, DAY];
/** Wait when Shopify throttles us. That says nothing about the deletion, so it
 *  is not an attempt. */
const PAUSE = MINUTE;
const STUCK_AFTER = 7 * DAY;
/** How far before a folder deletion was asked for a file may be created and
 *  still be left alone as new. */
const NEW_FILE_MARGIN = 5 * MINUTE;
const WARN_EVERY = DAY;
const KEEP_DONE_FOR = 30 * DAY;

const SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

/** A shop's myshopify domain, and so a folder name that cannot reach another
 *  shop's folder or the whole bucket. */
export function isShopDomain(domain: string): boolean {
  return SHOP_DOMAIN.test(domain);
}

export type DeletionDeps = {
  /** For tests. */
  now?: () => Date;
  adminFor?: AdminForShop;
};

/** Storage answered a delete without deleting any of the files it had just
 *  listed. Listing again would only list them again. */
class NothingDeletedError extends Error {}

type Claimed = {
  id: string;
  kind: StorageDeletionKind;
  shopDomain: string;
  prefix: string | null;
  paths: string[];
  fileIds: string[];
  attempts: number;
  lastWarnedAt: Date | null;
  createdAt: Date;
  /** Taking it was its 7-day warning, due and now written. */
  warned: boolean;
};

type Outcome =
  | { type: "done" }
  /** It can never be done; the reason is a fixed phrase, safe to log. */
  | { type: "impossible"; reason: string }
  /** Not an attempt: due again at `until`. */
  | { type: "paused"; until: Date }
  | { type: "failed"; error: unknown };

// Prisma stores DateTime as UTC in a timestamp without time zone, and the cast
// keeps Postgres from reading the parameter in the session's time zone.
const timestamp = (date: Date) => Prisma.sql`${date}::timestamp(3)`;

const later = (date: Date, ms: number) => new Date(date.getTime() + ms);

/** Takes the deletion that has been due longest, and keeps other passes off it
 *  until `lease`. One that has gone on for 7 days gets its warning here, at
 *  most once a day, in the same write: a deletion whose every pass dies before
 *  it records an outcome would otherwise never be reported. */
async function claim(now: Date, lease: Date): Promise<Claimed | null> {
  // MATERIALIZED: the row is picked and locked exactly once, whatever the
  // plan, so LIMIT and SKIP LOCKED mean what they say. `warn` is read from the
  // row as locked, so two passes cannot both warn.
  const [row] = await db.$queryRaw<Claimed[]>`
    WITH due AS MATERIALIZED (
      SELECT d."id",
        (d."createdAt" < ${timestamp(later(now, -STUCK_AFTER))}
          AND (d."lastWarnedAt" IS NULL
            OR d."lastWarnedAt" <= ${timestamp(later(now, -WARN_EVERY))})) AS "warn"
      FROM "StorageDeletion" d
      WHERE d."doneAt" IS NULL
        AND d."nextAttemptAt" <= ${timestamp(now)}
      ORDER BY d."nextAttemptAt", d."id"
      LIMIT 1
      FOR UPDATE OF d SKIP LOCKED
    )
    UPDATE "StorageDeletion" s
    SET "nextAttemptAt" = ${timestamp(lease)},
      "lastWarnedAt" = CASE WHEN due."warn" THEN ${timestamp(now)} ELSE s."lastWarnedAt" END
    FROM due
    WHERE s."id" = due."id"
    RETURNING s."id", s."kind"::text AS "kind", s."shopDomain", s."prefix", s."paths",
      s."fileIds", s."attempts", s."lastWarnedAt", s."createdAt", due."warn" AS "warned"`;
  return row ?? null;
}

/** Writes a result only if the row is still under the lease it was claimed
 *  with: a pass so slow that its lease ran out must not overwrite what a newer
 *  one did. Leases only ever move forward, so no other pass holds this one. */
async function settle(
  row: Claimed,
  lease: Date,
  data: Prisma.StorageDeletionUpdateManyMutationInput,
): Promise<boolean> {
  const { count } = await db.storageDeletion.updateMany({
    where: { id: row.id, nextAttemptAt: lease },
    data,
  });
  return count === 1;
}

/** Takes what Storage freed off the running total, never below zero (the
 *  total only counts uploads since it was added), and only if there is one. */
async function releaseBytes(bytes: number, now: Date): Promise<void> {
  if (bytes <= 0) return;
  await db.$executeRaw`
    UPDATE "StorageUsage"
    SET "totalBytes" = GREATEST("totalBytes" - ${BigInt(bytes)}, 0),
        "updatedAt" = ${timestamp(now)}
    WHERE "id" = 'global'`;
}

/** A file that was in the folder when the deletion was asked for. One created
 *  later belongs to the shop as reinstalled, and is not ours to delete. The
 *  line is drawn NEW_FILE_MARGIN early, because Storage's clock is not ours:
 *  a file just uploaded by a reinstalled shop stays safe, and an old one
 *  cannot be that recent, since shop/redact comes 48 hours after the
 *  uninstall. A file Storage gives no date for counts as old: a missing date
 *  is an anomaly, not a sign that the file is new. */
function isFromBefore(file: { createdAt: Date | null }, row: Claimed): boolean {
  return (
    file.createdAt === null ||
    file.createdAt.getTime() <= row.createdAt.getTime() - NEW_FILE_MARGIN
  );
}

/** Deletes the shop's folder a page at a time, the oldest files first. Done
 *  when it is empty, or holds only files from after the deletion was asked
 *  for: a shop that reinstalled keeps its new photos.
 *
 *  What was deleted no longer lists, but what was left alone (new files, and
 *  Storage's folder rows) still sits at the start of the listing, so each page
 *  is asked for past `kept` entries. Both the "page was short" test and
 *  `kept` count raw entries, folder rows included, as Storage applies the
 *  page size and offset to them too.
 *
 *  Limits: `kept` is not stored, so every pass restarts at offset 0 and pages
 *  past the new files again; a very large folder of new files may need more
 *  than one run to get past them. And if removeObjects removes only some of
 *  the files it was given, the ones it missed still sit at the start of the
 *  listing but are not in `kept`, so the offset runs past them: they are
 *  skipped for the rest of this pass, and a later pass lists them again. */
async function deleteFolder(
  row: Claimed,
  now: () => Date,
  stopAt: Date,
): Promise<Outcome> {
  if (!isShopDomain(row.shopDomain) || row.prefix !== `${row.shopDomain}/`) {
    return { type: "impossible", reason: "not the shop's own folder" };
  }
  // Entries seen and left alone, which sit at the start of every later listing.
  let kept = 0;
  for (;;) {
    const { files: listed, entries } = await listObjects(row.prefix, PAGE, {
      sortBy: "created_at",
      offset: kept,
    });
    const files = listed.filter((file) => isFromBefore(file, row));
    kept += entries - files.length;

    if (files.length === 0) {
      // Oldest first, and a file with no date sorts last (and counts as old),
      // so a page of new files that is not full means none is left; a full one
      // may hide an old or undated file behind it: list on from the new ones.
      if (entries < PAGE) return { type: "done" };
    } else {
      const { removed, bytes } = await removeObjects(
        files.map((file) => file.path),
      );
      await releaseBytes(bytes, now());
      if (removed === 0)
        return { type: "failed", error: new NothingDeletedError() };
    }

    // Between pages, so the lease and the caller's time are respected however
    // big the folder is. Files deleted so far stay deleted for the next pass,
    // but the skip over new files starts again from offset 0.
    const current = now();
    if (current >= stopAt) return { type: "paused", until: current };
  }
}

/** A path this row may delete: a file inside the shop's own folder. */
function isInsideFolder(path: string, folder: string): boolean {
  return (
    path.startsWith(folder) &&
    path.length > folder.length &&
    !path.includes("..") &&
    !path.includes("//")
  );
}

async function deletePaths(row: Claimed, now: () => Date): Promise<Outcome> {
  if (!isShopDomain(row.shopDomain)) {
    return { type: "impossible", reason: "not the shop's own folder" };
  }
  const folder = `${row.shopDomain}/`;
  const paths = row.paths.filter((path) => isInsideFolder(path, folder));
  const skipped = row.paths.length - paths.length;
  if (skipped > 0 && row.attempts === 0) {
    // A row should never hold one; deleting the rest is still right. Once:
    // every retry would only say it again.
    console.warn(
      `Storage deletion ${row.id} (${row.kind}) skipped ${skipped} paths outside the shop's folder.`,
    );
  }
  for (let i = 0; i < paths.length; i += PAGE) {
    const { bytes } = await removeObjects(paths.slice(i, i + PAGE));
    await releaseBytes(bytes, now());
  }
  // Files already gone count as deleted.
  return { type: "done" };
}

async function deleteShopifyFiles(
  row: Claimed,
  adminFor: AdminForShop,
  now: Date,
): Promise<Outcome> {
  const admin = await adminFor(row.shopDomain);
  // Uninstalled: the files are the merchant's, and out of our reach for good.
  if (!admin) return { type: "impossible", reason: "no session" };
  try {
    await deleteFiles(admin, row.fileIds);
  } catch (error) {
    if (error instanceof FilesAccessError) {
      return { type: "impossible", reason: "no access to Files" };
    }
    if (error instanceof FilesThrottledError) {
      return { type: "paused", until: later(now, PAUSE) };
    }
    throw error;
  }
  return { type: "done" };
}

async function carryOut(
  row: Claimed,
  { now, adminFor }: Required<DeletionDeps>,
  stopAt: Date,
): Promise<Outcome> {
  try {
    switch (row.kind) {
      case "SUPABASE_PREFIX":
        return await deleteFolder(row, now, stopAt);
      case "SUPABASE_PATHS":
        return await deletePaths(row, now);
      case "SHOPIFY_FILES":
        return await deleteShopifyFiles(row, adminFor, now());
    }
    return { type: "impossible", reason: "unknown kind" };
  } catch (error) {
    return { type: "failed", error };
  }
}

/** Saves what came of a claimed row. True when it is now done. */
async function record(
  row: Claimed,
  lease: Date,
  outcome: Outcome,
  now: Date,
): Promise<boolean> {
  const label = `Storage deletion ${row.id} (${row.kind})`;

  if (outcome.type === "done" || outcome.type === "impossible") {
    const written = await settle(row, lease, { doneAt: now });
    if (written && outcome.type === "impossible") {
      console.warn(`${label} can no longer be done: ${outcome.reason}.`);
    }
    return written;
  }

  const data: Prisma.StorageDeletionUpdateManyMutationInput =
    outcome.type === "paused"
      ? { nextAttemptAt: outcome.until }
      : {
          attempts: row.attempts + 1,
          nextAttemptAt: later(
            now,
            RETRY_WAITS[Math.min(row.attempts, RETRY_WAITS.length - 1)],
          ),
        };
  const stuck = now.getTime() - row.createdAt.getTime() > STUCK_AFTER;
  const warn =
    stuck &&
    (!row.lastWarnedAt ||
      now.getTime() - row.lastWarnedAt.getTime() >= WARN_EVERY);
  if (warn) data.lastWarnedAt = now;

  if (!(await settle(row, lease, data))) return false;
  if (outcome.type === "failed") {
    console.error(`${label} failed: ${describeFailure(outcome.error)}`);
  }
  if (warn) console.warn(`${label} has not finished after 7 days.`);
  return false;
}

/**
 * Works through the due deletions one at a time until none is due or the
 * deadline comes. A deletion started before the deadline may end after it,
 * except a folder, which stops between pages. `done` is how many finished in
 * this run, `waiting` how many are left, due or not. Throws a fixed message
 * when the database fails (logged without its details).
 */
export async function processStorageDeletions(
  deadline: Date,
  deps: DeletionDeps = {},
): Promise<{ done: number; waiting: number }> {
  const resolved = {
    now: deps.now ?? (() => new Date()),
    adminFor: deps.adminFor ?? offlineAdmin,
  };
  const { now } = resolved;

  try {
    // A finished row still names the shop, so it goes once nobody needs it to
    // show the request was carried out.
    await db.storageDeletion.deleteMany({
      where: { doneAt: { lt: new Date(now().getTime() - KEEP_DONE_FOR) } },
    });

    let done = 0;
    while (now() < deadline) {
      const claimedAt = now();
      const lease = later(claimedAt, LEASE);
      const row = await claim(claimedAt, lease);
      if (!row) break;
      if (row.warned) {
        console.warn(`Storage deletion ${row.id} (${row.kind}) has not finished after 7 days.`);
      }

      const stopAt = new Date(Math.min(deadline.getTime(), lease.getTime()));
      const outcome = await carryOut(row, resolved, stopAt);
      if (await record(row, lease, outcome, now())) done += 1;
    }
    const waiting = await db.storageDeletion.count({ where: { doneAt: null } });
    return { done, waiting };
  } catch (error) {
    console.error(`Storage deletions stopped: ${describeFailure(error)}`);
    throw new Error("Could not run the storage deletions.");
  }
}
