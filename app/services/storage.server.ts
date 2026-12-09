/**
 * Photo storage for reviews (Pro plan only). Uses Supabase Storage's REST
 * API directly — no SDK dependency — since we already run our Postgres on
 * Supabase, so this reuses infrastructure instead of adding a vendor.
 *
 * Uploads happen from the public, unauthenticated app proxy submit route,
 * so every input here is treated as hostile: size and mime type are
 * enforced before anything touches the network.
 */
import db from "../db.server";
import { describeFailure } from "../utils/safe-log.server";
import { removeObjects } from "./supabase-storage.server";

const MAX_PHOTOS_PER_REVIEW = 3;
const MAX_PHOTO_BYTES = 2 * 1024 * 1024; // 2MB decoded
const ALLOWED_MIME_TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

/** Mutable so a test need not wait 30 seconds. */
export const uploadLimit = { ms: 30_000 };
const REFUSED_MESSAGE = "Photo storage refused the upload.";
const TIMEOUT_MESSAGE = "Photo storage did not answer in time.";

export class PhotoUploadError extends Error {}

function parseDataUrl(dataUrl: string): { mime: string; base64: string } {
  const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
  if (!match) {
    throw new PhotoUploadError("Photo must be a base64 data URL.");
  }
  return { mime: match[1], base64: match[2] };
}

type UploadedPhoto = { url: string; path: string; bytes: number };

async function uploadOne(
  dataUrl: string,
  shopDomain: string,
  signal: AbortSignal,
  attempting: string[],
): Promise<UploadedPhoto> {
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const bucket = process.env.SUPABASE_STORAGE_BUCKET || "review-photos";

  if (!supabaseUrl || !serviceRoleKey) {
    throw new PhotoUploadError("Photo storage is not configured.");
  }

  const { mime, base64 } = parseDataUrl(dataUrl);
  const extension = ALLOWED_MIME_TYPES[mime];
  if (!extension) {
    throw new PhotoUploadError(`Unsupported image type: ${mime}`);
  }

  const bytes = Buffer.from(base64, "base64");
  if (bytes.length === 0 || bytes.length > MAX_PHOTO_BYTES) {
    throw new PhotoUploadError("Photo must be between 1 byte and 2MB.");
  }

  const path = `${shopDomain}/${crypto.randomUUID()}.${extension}`;
  // Named before the request, so a failure or timeout can still remove it.
  attempting.push(path);
  // The caller's deadline, shared by every photo of the submission; it covers
  // the answer's body too, as a storefront form must not hang on storage.
  try {
    const response = await fetch(
      `${supabaseUrl}/storage/v1/object/${bucket}/${path}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${serviceRoleKey}`,
          "Content-Type": mime,
          "x-upsert": "false",
        },
        body: bytes,
        signal,
      },
    );

    if (!response.ok) {
      // Unread, the body would hold its connection until it is collected, and
      // what it says is Storage's, not something to show a shopper.
      await response.body?.cancel().catch(() => {});
      throw new PhotoUploadError(REFUSED_MESSAGE);
    }
  } catch (error) {
    if (signal.aborted && !(error instanceof PhotoUploadError)) {
      throw new PhotoUploadError(TIMEOUT_MESSAGE);
    }
    throw error;
  }

  return {
    url: `${supabaseUrl}/storage/v1/object/public/${bucket}/${path}`,
    path,
    bytes: bytes.length,
  };
}

/** Removes photos that were uploaded but belong to no stored review. Best
 *  effort: it never rejects; a failure is logged by class and status only, and
 *  never replaces the error that made the upload useless. Callers on a
 *  storefront request do not await it: a Storage that hangs would otherwise
 *  hold the shopper for another call limit. */
async function discardUploadedPhotos(paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  try {
    await removeObjects(paths);
  } catch (error) {
    console.error(`Could not remove unused photos: ${describeFailure(error)}`);
  }
}

/** For a submission that threw after its photos were uploaded: the review may
 *  still have been stored (a connection lost after COMMIT), and then its
 *  photos must stay. Removes only the photos no ReviewPhoto row points to; if
 *  that cannot be checked, removes none. Never rejects. One narrow race is
 *  left: if the connection drops while COMMIT is in flight, this lookup can
 *  run before the server finishes that COMMIT, see no rows and remove photos
 *  the stored review then points to. */
export async function discardUnreferencedPhotos(
  shopId: string,
  photos: UploadedPhotos,
): Promise<void> {
  if (photos.paths.length === 0) return;
  let referenced: Set<string>;
  try {
    const rows = await db.reviewPhoto.findMany({
      // The shop first, so the lookup uses the shopId index instead of
      // reading every shop's photos.
      where: { shopId, url: { in: photos.urls } },
      select: { url: true },
    });
    referenced = new Set(rows.map((row) => row.url));
  } catch (error) {
    console.error(
      `Could not check which photos are in use: ${describeFailure(error)}`,
    );
    return;
  }
  await discardUploadedPhotos(
    photos.paths.filter((_, i) => !referenced.has(photos.urls[i])),
  );
}

/** Adds stored photos to the running total of bytes in Storage. Called only
 *  once the review that holds them is saved, so photos that were cleaned up
 *  are never counted. A failure here must never fail the submission. */
export async function recordPhotoBytes(bytes: number): Promise<void> {
  if (bytes <= 0) return;
  try {
    await db.storageUsage.upsert({
      where: { id: "global" },
      create: { id: "global", totalBytes: BigInt(bytes) },
      update: { totalBytes: { increment: BigInt(bytes) } },
    });
  } catch (error) {
    console.error(`Could not update the storage usage: ${describeFailure(error)}`);
  }
}

export type UploadedPhotos = {
  urls: string[];
  /** Where each one is in the bucket, to remove them if the review is not saved. */
  paths: string[];
  bytes: number;
};

/** Uploads up to MAX_PHOTOS_PER_REVIEW images, all within one deadline of
 *  `uploadLimit.ms`, and returns their public URLs. Silently drops photos
 *  beyond the cap rather than erroring, so a review with 5 attached photos
 *  still gets submitted with the first 3.
 *
 *  If one fails, the ones already uploaded are removed before it throws. If
 *  all succeed, the caller owns them: it must call recordPhotoBytes once the
 *  review is stored, or discardUnreferencedPhotos if it is not. */
export async function uploadReviewPhotos(
  dataUrls: string[],
  shopDomain: string,
): Promise<UploadedPhotos> {
  const capped = dataUrls.slice(0, MAX_PHOTOS_PER_REVIEW);
  const signal = AbortSignal.timeout(uploadLimit.ms);
  const uploaded: UploadedPhoto[] = [];
  const attempting: string[] = [];

  try {
    for (const dataUrl of capped) {
      uploaded.push(await uploadOne(dataUrl, shopDomain, signal, attempting));
    }
  } catch (error) {
    // Also the photo in flight: a timeout or a dropped answer may have left
    // it in the bucket, where no review would point to it and customer
    // redaction would never find it. Removing a path that does not exist is
    // harmless. If Storage finishes that upload after this delete, the object
    // stays: a race this cannot close.
    void discardUploadedPhotos(attempting);
    throw error;
  }

  return {
    urls: uploaded.map((u) => u.url),
    paths: uploaded.map((u) => u.path),
    bytes: uploaded.reduce((sum, u) => sum + u.bytes, 0),
  };
}
