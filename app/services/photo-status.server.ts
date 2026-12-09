import type { Plan } from "@prisma/client";
import {
  listPhotoFailures,
  photoProgress,
  retryFailedPhotos,
  type PhotoFailureRow,
  type PhotoProgress,
} from "./photo-copy.server";
import { startPhotoCopies } from "./photo-copy-runner.server";
import { photoCard, type PhotoCard } from "../utils/photo-card";
import { isReauthResponse } from "../utils/safe-log.server";

/**
 * Where a shop's imported photos stand, for the card on the import page, and
 * what the card can ask for. Everything takes the shop (and domain) from the
 * caller's session, and reads or changes that shop's photos only. Apart
 * from the route so the card's types can be imported without taking server
 * code into the browser.
 */

export type PhotoFailure = PhotoFailureRow;

export type PhotoStatus = {
  progress: PhotoProgress;
  card: PhotoCard;
  /** Only when asked for: listing them costs a query the polls don't need.
   *  `more` when there are more than the rows listed. */
  failures?: { rows: PhotoFailure[]; more: boolean };
};

/** The session's shop, with its plan: on Free the card says when saved photos
 *  are not on the storefront yet. */
export type StatusShop = { id: string; plan: Plan };

type ScopesApi = { query: () => Promise<{ granted: string[] }> };

/**
 * Whether the shop has granted write_files, from Shopify rather than from the
 * session. null when that cannot be read: the card then asks for the
 * permission rather than say anything is done. Only the error's class is
 * logged, since a message can quote whatever Shopify answered.
 */
export async function readFilesGrant(scopes: ScopesApi): Promise<boolean | null> {
  try {
    const { granted } = await scopes.query();
    return granted.includes("write_files");
  } catch (error) {
    // The library's way of sending the merchant through auth again.
    if (isReauthResponse(error)) throw error;
    const name = error instanceof Error ? error.constructor.name : typeof error;
    console.error(`Could not read the shop's Files permission: ${name}`);
    return null;
  }
}

export async function photoStatus(
  shop: StatusShop,
  granted: boolean | null,
  { failures = false }: { failures?: boolean } = {},
): Promise<PhotoStatus> {
  const progress = await photoProgress(shop.id);
  const status: PhotoStatus = {
    progress,
    card: photoCard(progress, granted === true, shop.plan),
  };
  if (failures) status.failures = await listPhotoFailures(shop.id);
  return status;
}

/** A poll: the shop's status, and its copies started while photos wait. Not
 *  when the permission is known to be missing, since nothing could move; an
 *  unknown grant still starts them, because the runner checks for itself. */
export async function pollPhotos(
  shop: StatusShop,
  domain: string,
  granted: boolean | null,
  options: { failures?: boolean } = {},
): Promise<PhotoStatus> {
  const status = await photoStatus(shop, granted, options);
  if (status.progress.waiting > 0 && granted !== false) startPhotoCopies(domain);
  return status;
}

export type PhotoIntentResult = { retried: number } | { started: true };

/** null for an intent this route does not know. */
export async function photoIntent(
  shopId: string,
  domain: string,
  intent: string,
): Promise<PhotoIntentResult | null> {
  if (intent === "retry") {
    const retried = await retryFailedPhotos(shopId);
    if (retried > 0) startPhotoCopies(domain);
    return { retried };
  }
  if (intent === "start") {
    startPhotoCopies(domain);
    return { started: true };
  }
  return null;
}
