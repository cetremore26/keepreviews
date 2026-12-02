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
      if (!pending) {
        await tx.storageDeletion.create({
          data: { kind: "SUPABASE_PREFIX", shopDomain, prefix: folder },
        });
      }
    }
    await tx.shop.deleteMany({ where: { domain: shopDomain } });
  });
}

/** Erase a customer's personal data: their photos go (the files are queued),
 *  their name and email are wiped from their reviews, and the text and rating
 *  stay. */
export async function redactCustomer(
  shopDomain: string,
  email: string,
): Promise<void> {
  if (!email) return;

  await db.$transaction(async (tx) => {
    const shop = await tx.shop.findUnique({
      where: { domain: shopDomain },
      select: { id: true },
    });
    if (!shop) return;

    const photos = await tx.reviewPhoto.findMany({
      where: { review: { shopId: shop.id, authorEmail: email } },
      select: {
        id: true,
        url: true,
        sourceUrl: true,
        copyStatus: true,
        shopifyFileId: true,
      },
    });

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
      if (photo.copyStatus === "COPIED" && photo.shopifyFileId) {
        fileIds.add(photo.shopifyFileId);
      }
    }

    if (paths.size > 0 && isShopDomain(shopDomain)) {
      await tx.storageDeletion.create({
        data: { kind: "SUPABASE_PATHS", shopDomain, paths: [...paths] },
      });
    }
    if (fileIds.size > 0) {
      await tx.storageDeletion.create({
        data: { kind: "SHOPIFY_FILES", shopDomain, fileIds: [...fileIds] },
      });
    }
    await tx.reviewPhoto.deleteMany({
      where: { id: { in: photos.map((photo) => photo.id) } },
    });
    await tx.review.updateMany({
      where: { shopId: shop.id, authorEmail: email },
      data: { authorName: "Deleted user", authorEmail: null },
    });
  });
}
