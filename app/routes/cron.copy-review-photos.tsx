import { json, type ActionFunctionArgs } from "@remix-run/node";
import { runAllPhotoCopies } from "../services/photo-copy-runner.server";
import { verifyCronSecret } from "../utils/cron-auth.server";

/** The whole run gets a minute, shared by every shop's passes. Render's cron
 *  calls every 10 minutes, so this only has to catch what the in-process loops
 *  missed, without tying up the request for long. */
const RUN_FOR_MS = 60 * 1000;

/**
 * Triggered by a Render Cron Job every 10 minutes, the safety net for the
 * copies the app starts itself (a restart ends those). Safe to overlap with
 * them and with itself: each photo is leased before it is sent. Protected by
 * CRON_SECRET so a stranger cannot spend the shops' Shopify API budget.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  if (!verifyCronSecret(request)) {
    return new Response("Unauthorized", { status: 401 });
  }

  try {
    return json(await runAllPhotoCopies(new Date(Date.now() + RUN_FOR_MS)));
  } catch {
    // Already logged without its details. Thrown on, Remix would log it again
    // with whatever its message holds.
    return new Response("Could not run the photo copies.", { status: 500 });
  }
};
