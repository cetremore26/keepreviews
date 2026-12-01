import { json, type ActionFunctionArgs } from "@remix-run/node";
import { sendDueReviewRequests } from "../services/review-requests.server";
import { verifyCronSecret } from "../utils/cron-auth.server";

/**
 * Triggered by a Render Cron Job every 10 minutes, with GitHub Actions as an
 * hourly backup (see .github/workflows/send-review-requests.yml). Safe to
 * call from both at once: each email is claimed before it is sent.
 * Protected by a constant-time comparison
 * against CRON_SECRET so this can't be triggered by a stranger to spam
 * customers or exhaust the email quota.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  if (!verifyCronSecret(request)) {
    return new Response("Unauthorized", { status: 401 });
  }

  const result = await sendDueReviewRequests();
  return json(result);
};
