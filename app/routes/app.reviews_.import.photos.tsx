import { json, type ActionFunctionArgs, type LoaderFunctionArgs } from "@remix-run/node";
import { authenticate } from "../shopify.server";
import { getOrCreateShop } from "../models/shop.server";
import { photoIntent, pollPhotos, readFilesGrant } from "../services/photo-status.server";

/**
 * The import page's photo card asks this for its status when it is mounted
 * and after an import (the page's loader does not count the photos), then
 * polls it while photos are waiting, with ?failures=1 when the merchant asks
 * why some failed. It posts the intents "retry" and "start" here. Always for
 * the session's shop.
 */

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session, scopes } = await authenticate.admin(request);
  const shop = await getOrCreateShop(session.shop);
  const granted = await readFilesGrant(scopes);
  const failures = new URL(request.url).searchParams.get("failures") === "1";
  return pollPhotos(shop, session.shop, granted, { failures });
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = await getOrCreateShop(session.shop);
  const intent = String((await request.formData()).get("intent") ?? "");
  const result = await photoIntent(shop.id, session.shop, intent);
  if (!result) return json({ error: "Unknown intent." }, { status: 400 });
  return result;
};
