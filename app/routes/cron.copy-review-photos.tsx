import { json, type ActionFunctionArgs } from "@remix-run/node";
import {
  ListingFailedError,
  runAllPhotoCopies,
} from "../services/photo-copy-runner.server";
import { describeFailure } from "../utils/safe-log.server";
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
  } catch (error) {
    // Only what describeFailure gives: thrown on, Remix would log the error
    // with whatever its message holds. A failed listing was logged already.
    if (!(error instanceof ListingFailedError)) {
      console.error(`Could not run the photo copies: ${describeFailure(error)}`);
    }
    return new Response("Could not run the photo copies.", { status: 500 });
  }
};
