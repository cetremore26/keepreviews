import type { Shop } from "@prisma/client";
import { syncShopPlanFromShopify, type Billing } from "./billing.server";
import { describeFailure, isReauthResponse } from "../utils/safe-log.server";

/**
 * Syncs the plan with Shopify's Billing API, but never lets a failure stop the
 * page from loading: it logs the failure (class, code and status only) and
 * carries on with the stored shop. A 3xx Response, or a 401 with the reauthorize
 * header, is the library's re-auth signal and must reach Remix untouched.
 */
export async function syncPlanOrKeep(
  domain: string,
  billing: Billing,
  fallback: Shop,
): Promise<Shop> {
  try {
    return await syncShopPlanFromShopify(domain, billing);
  } catch (error) {
    if (isReauthResponse(error)) throw error;
    console.error(`Could not sync the plan for ${domain}: ${describeFailure(error)}`);
    return fallback;
  }
}
