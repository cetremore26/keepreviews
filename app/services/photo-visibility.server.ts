import type { ReviewPhoto } from "@prisma/client";
import type { PlanId } from "../config/plans.server";

/**
 * Whether the storefront may show a photo. The one place this rule lives, so
 * the widget endpoint and anything later can't disagree.
 *
 * - Nothing to copy (NONE) or already shown before copying existed
 *   (legacyVisible): always.
 * - Copied into the merchant's Files: on PRO, and after a downgrade only if
 *   it was marked keepVisible then. A photo copied while on Free stays
 *   hidden until the shop is on PRO.
 * - Anything else (pending, submitted, failed): not served.
 */
export function isPhotoVisible(
  photo: Pick<ReviewPhoto, "copyStatus" | "keepVisible" | "legacyVisible">,
  planId: PlanId,
): boolean {
  if (photo.copyStatus === "NONE" || photo.legacyVisible) return true;
  if (photo.copyStatus === "COPIED") return planId === "PRO" || photo.keepVisible;
  return false;
}
