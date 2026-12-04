import { Prisma, type ImportMarketplace, type PhotoCopyStatus } from "@prisma/client";
import db from "../db.server";
import {
  type AdminClient,
  type CreatedFile,
  type FileState,
  FilesAccessError,
  FilesError,
  FilesThrottledError,
  createFiles,
  deleteFiles,
  hasFilesScope,
  readFiles,
} from "./shopify-files.server";

/**
 * Copies imported review photos into the merchant's Shopify Files, a batch at
 * a time. All the state is in ReviewPhoto, so any number of passes can overlap
 * or die half way: each one claims photos with a lease, and every result is
 * written only if the photo is still as that pass claimed it.
 *
 * Nothing Shopify says is stored or logged: its texts can quote the photo's
 * URL. `lastError` only ever holds one of the REASONS below.
 */

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const SUBMIT_BATCH = 50;
const CHECK_BATCH = 100;
const REVIEW_CHUNK = 1000;
const LEASE = 10 * MINUTE;
const FIRST_CHECK = 5 * SECOND;
const MAX_CHECK_WAIT = 10 * MINUTE;
/** A file Shopify has not finished after this long counts as failed. */
const SUBMITTED_LIMIT = 24 * HOUR;
/** A file nobody could ask Shopify about for this long counts as failed too,
 *  so a batch that always breaks the query cannot wait forever. */
const UNREADABLE_LIMIT = 48 * HOUR;
/** How far back adoption looks; see adoptUnqueuedPhotos. */
export const ADOPTION_WINDOW = 7 * 24 * HOUR;
const MAX_ATTEMPTS = 5;
/** Wait after the 1st, 2nd, 3rd and 4th failed attempt. */
const RETRY_WAITS = [MINUTE, 10 * MINUTE, HOUR, 6 * HOUR];
/** Wait when Shopify throttles us, or cannot say how a file is doing. Neither
 *  says anything about the photo, so neither is an attempt. */
const PAUSE = MINUTE;

const REASONS = {
  gone: "The photo no longer exists at its original address.",
  unsupported: "The file isn't a supported image.",
  tooLarge: "The image is too large for Shopify.",
  refused: "The original site refused the download.",
  other: "Shopify couldn't download the photo.",
};

export type CopyPass = {
  /** The app may not use Shopify Files; nothing will move until it may. */
  blocked: boolean;
  submitted: number;
  copied: number;
  /** Photos given up on in this pass, not attempts that will be repeated. */
  failed: number;
  waiting: number;
  nextAt: Date | null;
};

export type PhotoProgress = {
  total: number;
  saved: number;
  waiting: number;
  failed: number;
  /** Failed photos whose reason is not "gone": they may still exist at their
   *  source, unlike a 404 or 410, which exists nowhere. */
  failedRecoverable: number;
  /** Saved photos the storefront shows only on the Pro plan: copied while the
   *  shop was on Free, so neither kept from a downgrade nor shown before
   *  copying existed. See isPhotoVisible. */
  proOnly: number;
  /** Where the unsaved photos came from; once nothing is waiting, only the
   *  failed ones that may still exist at their source. */
  sources: ImportMarketplace[];
};

/** Whether a failed copy is worth trying again, and what to tell the merchant.
 *  Anything not known to be permanent is temporary. */
export function classifyCopyFailure(
  code: string | null,
  details: string | null,
): { final: boolean; reason: string } {
  switch (code) {
    case "UNSUPPORTED_IMAGE_FILE_TYPE":
      return { final: true, reason: REASONS.unsupported };
    case "INVALID_IMAGE_FILE_SIZE":
    case "INVALID_IMAGE_RESOLUTION":
    case "INVALID_IMAGE_ASPECT_RATIO":
      return { final: true, reason: REASONS.tooLarge };
  }

  // A failed download comes as code UNKNOWN, with the HTTP status only in the
  // text. The text also quotes the photo's URL, which can hold any number, so
  // only Shopify's own phrase counts.
  switch (/HTTP response code: (\d{3})\b/.exec(details ?? "")?.[1]) {
    case "404":
    case "410":
      return { final: true, reason: REASONS.gone };
    case "401":
    case "403":
      return { final: false, reason: REASONS.refused };
    default:
      return { final: false, reason: REASONS.other };
  }
}

/**
 * Limits a query over "ReviewPhoto" p to one shop. A scalar subquery instead
 * of a join on purpose: the planner cannot turn it around, so it costs one
 * primary-key lookup per photo. With a join, statistics taken before a big
 * import make the planner expect a single photo and rescan all of the shop's
 * reviews for each of the thousands it finds.
 */
const ofShop = (shopId: string) => Prisma.sql`
  (SELECT r."shopId" FROM "Review" r WHERE r."id" = p."reviewId") = ${shopId}`;

// Prisma stores DateTime as UTC in a timestamp without time zone, and the cast
// keeps Postgres from reading the parameter in the session's time zone.
const timestamp = (date: Date) => Prisma.sql`${date}::timestamp(3)`;

const later = (now: Date, ms: number) => new Date(now.getTime() + ms);

/** A unique violation, which Prisma reports as P2002 or, for raw SQL, as
 *  P2010 carrying Postgres's code. */
function isUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  return error.code === "P2002" || (error.code === "P2010" && error.meta?.code === "23505");
}

/**
 * Queues the photos of reviews that the previous version of the app imported
 * while this one was being deployed: the data migration had already run, and
 * that version does not queue. Same rules as the migration (20261202090100),
 * plus one: a row whose review already has that original URL is left as it
 * is, because the unique index would reject it.
 *
 * This only exists for the deploy window, so it only looks at photos created
 * in the last 7 days; the (copyStatus, createdAt, id) index keeps that cheap
 * however many storefront photos (also NONE) other shops have.
 *
 * Database errors here quote rows, and so photo URLs. None of them leaves
 * this function: a unique violation means another process queued the same
 * photo first, and the next pass tries again; anything else becomes an error
 * with a fixed message.
 */
async function adoptUnqueuedPhotos(shopId: string, now: Date): Promise<void> {
  try {
    await adopt(shopId, later(now, -ADOPTION_WINDOW));
  } catch (error) {
    if (isUniqueViolation(error)) return;
    // Only Prisma's own code travels, so whoever logs this can tell the kinds
    // of failure apart without ever seeing the row.
    const code = error instanceof Prisma.PrismaClientKnownRequestError ? error.code : undefined;
    throw Object.assign(new Error("Could not queue the photos of a recent import."), { code });
  }
}

async function adopt(shopId: string, since: Date): Promise<void> {
  // shopsWithPhotosToCopy in photo-copy-runner.server.ts finds the shops with
  // photos to adopt by these same rules: change both together.
  const found = await db.$queryRaw<{ id: string }[]>`
    SELECT p."id"
    FROM "ReviewPhoto" p
    WHERE p."copyStatus" = 'NONE'
      AND p."createdAt" >= ${timestamp(since)}
      AND p."sourceUrl" IS NULL
      AND octet_length(p."url") <= 2048
      AND (SELECT r."shopId" FROM "Review" r
           WHERE r."id" = p."reviewId" AND r."source" = 'IMPORTED') = ${shopId}`;
  if (found.length === 0) return;
  const ids = found.map(({ id }) => id);

  // Exact repeats within a review, keeping the oldest.
  await db.$executeRaw`
    DELETE FROM "ReviewPhoto"
    WHERE "copyStatus" = 'NONE'
      AND "sourceUrl" IS NULL
      AND "id" = ANY(ARRAY(
        SELECT ranked."id"
        FROM (
          SELECT p."id", row_number() OVER (
            PARTITION BY p."reviewId", p."url" ORDER BY p."createdAt", p."id"
          ) AS "position"
          FROM "ReviewPhoto" p
          WHERE p."id" = ANY(${ids}::text[])
            AND p."copyStatus" = 'NONE'
            AND p."sourceUrl" IS NULL
        ) ranked
        WHERE ranked."position" > 1
      ))`;
  await db.$executeRaw`
    UPDATE "ReviewPhoto" p
    SET "sourceUrl" = p."url", "copyStatus" = 'PENDING', "legacyVisible" = true
    WHERE p."id" = ANY(${ids}::text[])
      AND p."copyStatus" = 'NONE'
      AND p."sourceUrl" IS NULL
      AND NOT EXISTS (
        SELECT 1
        FROM "ReviewPhoto" other
        WHERE other."reviewId" = p."reviewId" AND other."sourceUrl" = p."url"
      )`;
}

type Claimed = {
  id: string;
  sourceUrl: string;
  shopifyFileId: string | null;
  attempts: number;
  submittedAt: Date | null;
};

/** Takes up to `limit` due photos, oldest first, and keeps other passes off
 *  them until `lease`. */
async function claim(
  shopId: string,
  status: PhotoCopyStatus,
  limit: number,
  now: Date,
  lease: Date,
): Promise<Claimed[]> {
  // = ANY(ARRAY(...)) and not IN (...): the subquery then runs exactly once,
  // whatever the plan, so LIMIT and SKIP LOCKED mean what they say.
  return db.$queryRaw<Claimed[]>`
    WITH claimed AS (
      UPDATE "ReviewPhoto" SET "nextAttemptAt" = ${timestamp(lease)}
      WHERE "id" = ANY(ARRAY(
        SELECT p."id"
        FROM "ReviewPhoto" p
        WHERE p."copyStatus" = ${status}::"PhotoCopyStatus"
          AND p."sourceUrl" IS NOT NULL
          AND (p."nextAttemptAt" IS NULL OR p."nextAttemptAt" <= ${timestamp(now)})
          AND ${ofShop(shopId)}
        ORDER BY p."createdAt", p."id"
        LIMIT ${limit}
        FOR UPDATE OF p SKIP LOCKED
      ))
      RETURNING "id", "sourceUrl", "shopifyFileId", "attempts", "submittedAt", "createdAt"
    )
    SELECT "id", "sourceUrl", "shopifyFileId", "attempts", "submittedAt"
    FROM claimed
    ORDER BY "createdAt", "id"`;
}

/** Writes a result only if the photo is still as it was claimed: a pass so
 *  slow that its lease ran out must not overwrite what a newer one found. Also
 *  false when the photo no longer exists, which is not an error: reviews and
 *  shops can be deleted during a pass. */
async function settle(
  photo: Claimed,
  status: PhotoCopyStatus,
  lease: Date,
  data: Prisma.ReviewPhotoUpdateManyMutationInput,
): Promise<boolean> {
  const { count } = await db.reviewPhoto.updateMany({
    where: {
      id: photo.id,
      copyStatus: status,
      shopifyFileId: photo.shopifyFileId,
      nextAttemptAt: lease,
    },
    data,
  });
  return count === 1;
}

/** What a submission that ended in failure leaves behind. The only place that
 *  spends an attempt. */
function failedAttempt(
  photo: Claimed,
  failure: { final: boolean; reason: string },
  now: Date,
): Prisma.ReviewPhotoUpdateManyMutationInput {
  const attempts = photo.attempts + 1;
  const giveUp = failure.final || attempts >= MAX_ATTEMPTS;
  return {
    copyStatus: giveUp ? "FAILED" : "PENDING",
    attempts,
    lastError: failure.reason,
    shopifyFileId: null,
    submittedAt: null,
    nextAttemptAt: giveUp ? null : later(now, RETRY_WAITS[attempts - 1]),
  };
}

/**
 * Queues for deletion a file created for a photo that was deleted meanwhile:
 * customers/redact found the photo still pending, with no file to queue, and
 * nothing would ever point at this one. Only the shop's domain and the file
 * id go in the row. Nothing when the photo still exists (another pass sent it
 * again; see submitBatch), nor when the shop is gone: after shop/redact its
 * files are out of reach, and no row should name the shop.
 */
async function queueOrphanedFile(
  shopId: string,
  photoId: string,
  fileId: string,
): Promise<void> {
  if ((await db.reviewPhoto.count({ where: { id: photoId } })) > 0) return;
  const shop = await db.shop.findUnique({
    where: { id: shopId },
    select: { domain: true },
  });
  if (!shop) return;
  await db.storageDeletion.create({
    data: { kind: "SHOPIFY_FILES", shopDomain: shop.domain, fileIds: [fileId] },
  });
}

type Counts = { submitted: number; copied: number; failed: number };

/** Sends due photos to Shopify. False when the app may not use Files. */
async function submitBatch(
  shopId: string,
  admin: AdminClient,
  now: Date,
  counts: Counts,
): Promise<boolean> {
  const lease = later(now, LEASE);
  const photos = await claim(shopId, "PENDING", SUBMIT_BATCH, now, lease);
  if (photos.length === 0) return true;

  let results: CreatedFile[];
  let failure: FilesError | null = null;
  try {
    results = await createFiles(
      admin,
      photos.map((photo) => ({ key: photo.id, url: photo.sourceUrl })),
    );
  } catch (error) {
    if (!(error instanceof FilesError)) throw error;
    failure = error;
    // What was decided before the failure, which must be saved first: a file
    // whose id is forgotten would be created a second time.
    results = error.results;
  }

  const undecided = new Map(photos.map((photo) => [photo.id, photo]));
  for (const result of results) {
    const photo = undecided.get(result.key);
    if (!photo) continue;
    undecided.delete(result.key);

    if ("fileId" in result) {
      // If this pass took longer than its lease (createFiles running over 10
      // minutes), another pass may have sent the photo again: this write is
      // then refused, and the file just created stays in the merchant's Files
      // without any photo pointing at it.
      const written = await settle(photo, "PENDING", lease, {
        copyStatus: "SUBMITTED",
        shopifyFileId: result.fileId,
        submittedAt: now,
        nextAttemptAt: later(now, FIRST_CHECK),
      });
      if (written) counts.submitted += 1;
      else await queueOrphanedFile(shopId, photo.id, result.fileId);
    } else {
      // Shopify refused the URL itself; sending it again would not help.
      const { reason } = classifyCopyFailure(null, result.error);
      const data = failedAttempt(photo, { final: true, reason }, now);
      if (await settle(photo, "PENDING", lease, data)) counts.failed += 1;
    }
  }

  for (const photo of undecided.values()) {
    if (failure instanceof FilesAccessError) {
      // Due again as soon as the merchant allows it.
      await settle(photo, "PENDING", lease, { nextAttemptAt: null });
    } else if (failure instanceof FilesThrottledError) {
      await settle(photo, "PENDING", lease, {
        nextAttemptAt: later(now, PAUSE),
      });
    } else {
      // Shopify may have created the file before the answer was lost, so this
      // has to count: otherwise it could leave copies behind without end.
      const data = failedAttempt(photo, classifyCopyFailure(null, null), now);
      const written = await settle(photo, "PENDING", lease, data);
      if (written && data.copyStatus === "FAILED") counts.failed += 1;
    }
  }

  return !(failure instanceof FilesAccessError);
}

/** Asks Shopify about due submitted photos. False when the app may not use
 *  Files. */
async function checkBatch(
  shopId: string,
  admin: AdminClient,
  now: Date,
  counts: Counts,
): Promise<boolean> {
  const lease = later(now, LEASE);
  const photos = await claim(shopId, "SUBMITTED", CHECK_BATCH, now, lease);
  if (photos.length === 0) return true;

  const fileIds = photos.flatMap((photo) => photo.shopifyFileId ?? []);
  let states: Map<string, FileState>;
  try {
    states = await readFiles(admin, fileIds);
  } catch (error) {
    if (!(error instanceof FilesError)) throw error;
    // Nothing was learned about any file, so nothing is decided, not even for
    // a photo that has waited a day: it may well be ready. Only when the
    // question itself has kept failing for two days is the photo sent again;
    // throttling and a missing permission say nothing about it, ever.
    const denied = error instanceof FilesAccessError;
    const plain = !denied && !(error instanceof FilesThrottledError);
    for (const photo of photos) {
      const age = now.getTime() - (photo.submittedAt?.getTime() ?? 0);
      if (plain && age > UNREADABLE_LIMIT) {
        const data = failedAttempt(photo, classifyCopyFailure(null, null), now);
        const written = await settle(photo, "SUBMITTED", lease, data);
        if (written && data.copyStatus === "FAILED") counts.failed += 1;
        continue;
      }
      await settle(photo, "SUBMITTED", lease, {
        nextAttemptAt: denied ? null : later(now, PAUSE),
      });
    }
    return !denied;
  }

  const failedFileIds: string[] = [];
  for (const photo of photos) {
    const state = states.get(photo.shopifyFileId ?? "");
    const age = now.getTime() - (photo.submittedAt?.getTime() ?? 0);

    if (state?.status === "READY") {
      const written = await settle(photo, "SUBMITTED", lease, {
        copyStatus: "COPIED",
        url: state.url!,
        nextAttemptAt: null,
        lastError: null,
      });
      if (written) counts.copied += 1;
      continue;
    }

    if (state?.status === "PROCESSING" && age <= SUBMITTED_LIMIT) {
      // Wait as long as it has taken so far, so a slow file is asked about
      // less and less and cannot keep newer ones out of the batch.
      const wait = Math.min(Math.max(age, FIRST_CHECK), MAX_CHECK_WAIT);
      await settle(photo, "SUBMITTED", lease, {
        nextAttemptAt: later(now, wait),
      });
      continue;
    }

    const failure =
      state?.status === "FAILED"
        ? classifyCopyFailure(state.errorCode, state.errorDetails)
        : classifyCopyFailure(null, null); // gone, or stuck for a day
    const data = failedAttempt(photo, failure, now);
    if (!(await settle(photo, "SUBMITTED", lease, data))) continue;
    if (data.copyStatus === "FAILED") counts.failed += 1;
    if (state?.status === "FAILED") failedFileIds.push(photo.shopifyFileId!);
  }

  // Broken files are of no use to the merchant. Failing to tidy up is not a
  // reason to stop: the photos are already settled.
  try {
    await deleteFiles(admin, failedFileIds);
  } catch {
    // Deliberately silent; see above.
  }
  return true;
}

/** How many photos are still on their way, and when the first of them is due. */
async function remaining(
  shopId: string,
  now: Date,
): Promise<{ waiting: number; nextAt: Date | null }> {
  const [row] = await db.$queryRaw<{ waiting: number; nextAt: Date | null }[]>`
    SELECT count(*)::int AS "waiting",
           min(coalesce(p."nextAttemptAt", ${timestamp(now)})) AS "nextAt"
    FROM "ReviewPhoto" p
    WHERE p."copyStatus" IN ('PENDING', 'SUBMITTED')
      AND p."sourceUrl" IS NOT NULL
      AND ${ofShop(shopId)}`;
  return row;
}

/**
 * One pass for one shop: adopt, send one batch, check one batch. Throws only
 * what says nothing about the photos (Shopify unreachable when asked about
 * the permission, a redirect to sign in again, the database).
 */
export async function copyPhotosForShop(
  shopId: string,
  admin: AdminClient,
  now: Date = new Date(),
): Promise<CopyPass> {
  const counts: Counts = { submitted: 0, copied: 0, failed: 0 };

  let allowed: boolean;
  try {
    allowed = await hasFilesScope(admin);
  } catch (error) {
    if (error instanceof FilesThrottledError) {
      const { waiting } = await remaining(shopId, now);
      return { blocked: false, ...counts, waiting, nextAt: later(now, PAUSE) };
    }
    if (!(error instanceof FilesAccessError)) throw error;
    allowed = false;
  }

  if (allowed) await adoptUnqueuedPhotos(shopId, now);
  // A lost permission stops the pass where it is.
  allowed = allowed && (await submitBatch(shopId, admin, now, counts));
  allowed = allowed && (await checkBatch(shopId, admin, now, counts));

  return { blocked: !allowed, ...counts, ...(await remaining(shopId, now)) };
}

/** Where the shop's imported photos stand. Only COPIED is saved: Shopify
 *  having accepted a file says nothing yet about being able to fetch it. */
export async function photoProgress(shopId: string): Promise<PhotoProgress> {
  const progress: PhotoProgress = {
    total: 0,
    saved: 0,
    waiting: 0,
    failed: 0,
    failedRecoverable: 0,
    proOnly: 0,
    sources: [],
  };

  const reviews = await db.review.findMany({
    where: { shopId },
    select: { id: true, importMarketplace: true },
  });
  const idsBySource = new Map<ImportMarketplace | null, string[]>();
  for (const { id, importMarketplace } of reviews) {
    const ids = idsBySource.get(importMarketplace);
    if (ids) ids.push(id);
    else idsBySource.set(importMarketplace, [id]);
  }

  // Unlike the queue, this needs the shop's finished photos too, so ofShop
  // would read every imported photo of every shop. Bounded lists of review
  // ids instead of a join, as in setShopPlan and for ofShop's reason.
  const unsavedSources: ImportMarketplace[] = [];
  const recoverableSources: ImportMarketplace[] = [];
  for (const [source, ids] of idsBySource) {
    let unsaved = 0;
    let recoverable = 0;
    for (let i = 0; i < ids.length; i += REVIEW_CHUNK) {
      const counts = await db.reviewPhoto.groupBy({
        by: ["copyStatus", "keepVisible", "legacyVisible", "lastError"],
        where: {
          reviewId: { in: ids.slice(i, i + REVIEW_CHUNK) },
          sourceUrl: { not: null },
        },
        _count: { _all: true },
      });
      for (const { copyStatus, keepVisible, legacyVisible, lastError, _count } of counts) {
        const count = _count._all;
        progress.total += count;
        if (copyStatus === "COPIED") progress.saved += count;
        if (copyStatus === "COPIED" && !keepVisible && !legacyVisible) progress.proOnly += count;
        if (copyStatus === "PENDING" || copyStatus === "SUBMITTED") progress.waiting += count;
        if (copyStatus === "FAILED") progress.failed += count;
        if (copyStatus === "FAILED" && lastError !== REASONS.gone) recoverable += count;
        if (copyStatus !== "COPIED") unsaved += count;
      }
    }
    if (source && unsaved > 0) unsavedSources.push(source);
    if (source && recoverable > 0) recoverableSources.push(source);
    progress.failedRecoverable += recoverable;
  }
  progress.sources = progress.waiting > 0 ? unsavedSources : recoverableSources;
  return progress;
}

export type PhotoFailureRow = {
  id: string;
  author: string;
  productTitle: string | null;
  reason: string;
};

/** The shop's newest failed photos, up to `limit`, and whether there are
 *  more than that: one more is read to know, and left out. */
export async function listPhotoFailures(
  shopId: string,
  limit = 200,
): Promise<{ rows: PhotoFailureRow[]; more: boolean }> {
  const found = await db.$queryRaw<{ id: string; reviewId: string; reason: string | null }[]>`
    SELECT p."id", p."reviewId", p."lastError" AS "reason"
    FROM "ReviewPhoto" p
    WHERE p."copyStatus" = 'FAILED'
      AND p."sourceUrl" IS NOT NULL
      AND ${ofShop(shopId)}
    ORDER BY p."createdAt" DESC, p."id" DESC
    LIMIT ${limit + 1}`;
  const more = found.length > limit;
  const photos = found.slice(0, limit);
  const reviews = await db.review.findMany({
    where: { shopId, id: { in: photos.map((photo) => photo.reviewId) } },
    select: { id: true, authorName: true, productTitle: true },
  });
  const reviewById = new Map(reviews.map((review) => [review.id, review]));

  const rows = photos.flatMap(({ id, reviewId, reason }) => {
    const review = reviewById.get(reviewId);
    if (!review) return []; // deleted in between
    return {
      id,
      author: review.authorName,
      productTitle: review.productTitle,
      reason: reason ?? REASONS.other,
    };
  });
  return { rows, more };
}

/** Queues the shop's failed photos again, from scratch. Returns how many. */
export async function retryFailedPhotos(shopId: string): Promise<number> {
  return db.$executeRaw`
    UPDATE "ReviewPhoto" p
    SET "copyStatus" = 'PENDING', "attempts" = 0, "lastError" = NULL, "nextAttemptAt" = NULL,
        "shopifyFileId" = NULL, "submittedAt" = NULL
    WHERE p."copyStatus" = 'FAILED'
      AND p."sourceUrl" IS NOT NULL
      AND ${ofShop(shopId)}`;
}
