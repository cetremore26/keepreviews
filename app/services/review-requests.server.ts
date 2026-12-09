import db from "../db.server";
import { describeFailure } from "../utils/safe-log.server";
import { sendEmail } from "./email.server";

const BATCH_SIZE = 50;

// How long a run keeps a row to itself while it sends it. If the process
// dies mid-send the row becomes sendable again after this, so an email is
// never lost; in that one case it may go out twice.
const CLAIM_MS = 15 * 60 * 1000;

// Wait after a failed send. Without it, rows the provider keeps refusing
// would be retried on every run and could fill the batch.
const RETRY_DELAY_MS = 60 * 60 * 1000;

/**
 * Sends every due, not-yet-sent review request email. Meant to be called by
 * a scheduled trigger (see app/routes/cron.send-review-requests.tsx), not
 * on every request — email delivery must never block a user-facing path.
 */
export async function sendDueReviewRequests() {
  const now = new Date();
  const due = await db.reviewRequest.findMany({
    where: {
      sendAt: { lte: now },
      sentAt: null,
      // No product handle (e.g. the product was deleted before this could be
      // sent) means there's no real storefront page to link to: the row
      // stays unsent rather than sending a broken link. Excluded here, not
      // skipped in the loop, so these rows can't fill the batch and keep
      // sendable ones out of it.
      productHandle: { not: null },
      OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
    },
    orderBy: [{ sendAt: "asc" }, { id: "asc" }],
    include: { shop: true },
    take: BATCH_SIZE,
  });

  let sent = 0;
  let failed = 0;

  for (const request of due) {
    if (!(await claim(request.id))) continue;

    // A query param, not a #hash: a hash never reaches the server and gets
    // silently dropped by some email link-tracking rewrites (Resend's
    // click tracking included), while a query param survives any redirect.
    const reviewUrl = `https://${request.shop.domain}/products/${request.productHandle}?keepreviews_review=1#keepreviews-write-a-review`;

    try {
      await sendEmail({
        to: request.customerEmail,
        subject: `How was your ${request.productTitle ?? "recent purchase"}?`,
        html: `
          <p>Hi,</p>
          <p>We'd love to hear what you think about <strong>${escapeHtml(
            request.productTitle ?? "your recent purchase",
          )}</strong>.</p>
          <p><a href="${reviewUrl}">Leave a review</a></p>
        `,
      });

      // updateMany, not update: the order can be cancelled (which deletes
      // the row) while its email is on the way out, and that isn't a failure.
      await db.reviewRequest.updateMany({
        where: { id: request.id },
        data: { sentAt: new Date() },
      });
      sent += 1;
    } catch (error) {
      console.error(
        `Failed to send review request ${request.id}: ${describeFailure(error)}`,
      );
      failed += 1;
      await db.reviewRequest.updateMany({
        where: { id: request.id, sentAt: null },
        data: { nextAttemptAt: new Date(Date.now() + RETRY_DELAY_MS) },
      });
    }
  }

  return { sent, failed, total: due.length };
}

/** Reserves one row for this run. The condition and the write are a single
 *  UPDATE, so of two overlapping runs exactly one gets it, and a row whose
 *  order was cancelled since the batch was read is not sent at all. */
async function claim(id: string): Promise<boolean> {
  const now = new Date();
  const { count } = await db.reviewRequest.updateMany({
    where: {
      id,
      sentAt: null,
      OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
    },
    data: { nextAttemptAt: new Date(now.getTime() + CLAIM_MS) },
  });
  return count === 1;
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
