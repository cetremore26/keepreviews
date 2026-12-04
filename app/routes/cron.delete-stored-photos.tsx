import { json, type ActionFunctionArgs } from "@remix-run/node";
import { processStorageDeletions } from "../services/storage-deletion.server";
import { verifyCronSecret } from "../utils/cron-auth.server";

/** A minute per run. Render's cron calls every 10 minutes, and a deletion
 *  left unfinished is simply carried on by the next run. */
const RUN_FOR_MS = 60 * 1000;

/**
 * Triggered by a Render Cron Job every 10 minutes: erases the photos that the
 * redact webhooks queued. Safe to overlap with itself, since each deletion is
 * leased before it is worked on. Protected by CRON_SECRET so a stranger
 * cannot make us call Storage or the shops' Shopify API.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  if (!verifyCronSecret(request)) {
    return new Response("Unauthorized", { status: 401 });
  }

  try {
    return json(
      await processStorageDeletions(new Date(Date.now() + RUN_FOR_MS)),
    );
  } catch {
    // Already logged without its details. Thrown on, Remix would log it again
    // with whatever its message holds.
    return new Response("Could not delete the stored photos.", { status: 500 });
  }
};
