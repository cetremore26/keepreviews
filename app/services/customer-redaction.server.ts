import db from "../db.server";
import { isShopDomain } from "./storage-deletion.server";
import { storagePathFromUrl } from "./supabase-storage.server";

/**
 * What the GDPR webhooks do with a shop's or a customer's photos. They only
 * write StorageDeletion rows, in the same transaction as the database change
 * they belong to: a row without its change would erase photos of a shop that
 * still exists, and a change without its row would leave photos nobody erases.
 * The files themselves are deleted later, by storage-deletion.server.ts, so
 * nothing here calls Supabase or Shopify.
 */

/** Every row of a big shop goes in one cascade, which can take longer than
 *  the 5 seconds Prisma gives a transaction by default. */
const SHOP_TRANSACTION = { timeout: 60_000, maxWait: 10_000 };

/** Uninstall + compliance waiting period: erase the shop's folder and every
 *  row of the shop. */
export async function redactShop(shopDomain: string): Promise<void> {
  // A domain that is not a shop's must not become a folder name, but the shop
  // rows still go as before.
  const folder = isShopDomain(shopDomain) ? `${shopDomain}/` : null;
  if (!folder) {
    console.error("A shop redaction named a domain that is not a shop's.");
  }

  await db.$transaction(async (tx) => {
    if (folder) {
      // Shopify retries webhooks; two at once must not both see "none yet".
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${folder}))`;
      const pending = await tx.storageDeletion.findFirst({
        where: { kind: "SUPABASE_PREFIX", prefix: folder, doneAt: null },
        select: { id: true },
      });
      if (pending) {
        // The folder's deletion only takes files created before its row, and
        // the shop may have reinstalled and uploaded since that row was
        // written: it now covers them too. Its 7-day warning starts again.
        // It is also due at once, which moves it off the lease a running pass
        // holds: that pass, with the old cutoff, can no longer close it.
        const now = new Date();
        await tx.storageDeletion.update({
          where: { id: pending.id },
          data: { createdAt: now, nextAttemptAt: now },
        });
      } else {
        await tx.storageDeletion.create({
          data: { kind: "SUPABASE_PREFIX", shopDomain, prefix: folder },
        });
      }
    }
    await tx.shop.deleteMany({ where: { domain: shopDomain } });
  }, SHOP_TRANSACTION);
}

/** Erase a customer's personal data: their photos go (the files are queued),
 *  their name and email are wiped from their reviews, their pending review
 *  requests are deleted, and the text and rating stay. */
export async function redactCustomer(
  shopDomain: string,
  email: string,
): Promise<void> {
  const wanted = email.trim();
  if (!wanted) return;

  // A domain that is not a shop's queues nothing at all, neither paths nor
  // file ids: a row would hand it to the processor as a folder name or a
  // session to look up. The customer's rows still go as before.
  const queueFiles = isShopDomain(shopDomain);
  if (!queueFiles) {
    console.error("A customer redaction named a domain that is not a shop's.");
  }

  await db.$transaction(async (tx) => {
    const shop = await tx.shop.findUnique({
      where: { domain: shopDomain },
      select: { id: true },
    });
    if (!shop) return;

    // Emails are matched whatever their case, and exactly otherwise. Not
    // Prisma's mode: "insensitive", which is ILIKE: there `_` and `%` are
    // wildcards, and a_b@example.com would erase aXb@example.com too.
    const reviews = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "Review"
      WHERE "shopId" = ${shop.id} AND lower("authorEmail") = lower(${wanted})`;
    const reviewIds = reviews.map((review) => review.id);

    await tx.$executeRaw`
      DELETE FROM "ReviewRequest"
      WHERE "shopId" = ${shop.id} AND lower("customerEmail") = lower(${wanted})`;

    if (reviewIds.length === 0) return;

    // Deleting and reading in one statement: it waits for a copy pass that
    // is writing a photo's file id, and returns the row as that pass left
    // it, so a file created a moment ago is queued too.
    const photos = await tx.$queryRaw<
      { url: string; sourceUrl: string | null; shopifyFileId: string | null }[]
    >`
      DELETE FROM "ReviewPhoto"
      WHERE "reviewId" = ANY(${reviewIds}::text[])
      RETURNING "url", "sourceUrl", "shopifyFileId"`;

    // A photo may point into another shop's folder (a CSV exported from that
    // shop and imported here). Its row goes with the customer, but that file
    // is not ours to delete.
    const folder = `${shopDomain}/`;
    const paths = new Set<string>();
    const fileIds = new Set<string>();
    for (const photo of photos) {
      for (const url of [photo.url, photo.sourceUrl]) {
        const path = url ? storagePathFromUrl(url) : null;
        if (path?.startsWith(folder)) paths.add(path);
      }
      // Any file id, not only a finished copy's: a submitted file already
      // exists in the merchant's Files, and nothing would point at it once
      // the photo is gone. Deleting it before it is ready fails, and the
      // processor tries again until it can.
      if (photo.shopifyFileId) fileIds.add(photo.shopifyFileId);
    }

    if (queueFiles && paths.size > 0) {
      await tx.storageDeletion.create({
        data: { kind: "SUPABASE_PATHS", shopDomain, paths: [...paths] },
      });
    }
    if (queueFiles && fileIds.size > 0) {
      await tx.storageDeletion.create({
        data: { kind: "SHOPIFY_FILES", shopDomain, fileIds: [...fileIds] },
      });
    }
    await tx.review.updateMany({
      where: { id: { in: reviewIds } },
      data: { authorName: "Deleted user", authorEmail: null },
    });
  });
}
