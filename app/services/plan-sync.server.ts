import type { Shop } from "@prisma/client";
import { syncShopPlanFromShopify } from "./billing.server";
import type { Billing } from "./billing.server";
import { describeFailure } from "./photo-copy-runner.server";

/**
 * Syncs the plan with Shopify's Billing API, but never lets a failure stop the
 * page from loading: it logs the failure (class, code and status only) and
 * carries on with the stored shop. A 3xx Response is the library's re-auth
 * redirect and must reach Remix untouched.
 */
export async function syncPlanOrKeep(
  domain: string,
  billing: Billing,
  fallback: Shop,
): Promise<Shop> {
  try {
    return await syncShopPlanFromShopify(domain, billing);
  } catch (error) {
    if (error instanceof Response && error.status >= 300 && error.status < 400) {
      throw error;
    }
    console.error(`Could not sync the plan for ${domain}: ${describeFailure(error)}`);
    return fallback;
  }
}
