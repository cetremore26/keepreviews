import type { ActionFunctionArgs } from "@remix-run/node";
import { authenticate } from "../shopify.server";
import { redactShop } from "../services/customer-redaction.server";

/**
 * Mandatory GDPR compliance webhook, sent 48h after a shop uninstalls the
 * app: erase all data for that shop. Unlike a plan downgrade (which must
 * never delete reviews), a full uninstall + the compliance waiting period
 * is the one case where deleting everything is both required and correct —
 * the merchant no longer has the app, and Shopify mandates cleanup.
 *
 * redactShop deletes the shop's rows and queues its uploaded photos for
 * deletion; the files go later, not in this request.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop: shopDomain } = await authenticate.webhook(request);

  await redactShop(shopDomain);

  return new Response();
};
