import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import db from "../app/db.server";
import { sendDueReviewRequests } from "../app/services/review-requests.server";
import { PRODUCT_A, SHOP_DOMAIN, resetDatabase } from "./helpers";

/**
 * Review request emails are sent by a scheduled trigger, and more than one
 * scheduler can call it (a managed cron, plus GitHub Actions as a backup).
 * These tests cover what that makes possible: two runs at once, and rows
 * that can never be sent sitting in front of rows that can.
 *
 * Only the email provider's HTTP endpoint is replaced; the queue runs
 * against the real database.
 */

const HOUR = 60 * 60 * 1000;

let shopId: string;
let recipients: string[];
let respond: () => Response;
/** Runs once, while the first email of a test is on its way out. */
let duringFirstSend: (() => Promise<unknown>) | null;

async function addRequest(
  customerEmail: string,
  overrides: { productHandle?: string | null; sendAt?: Date } = {},
) {
  return db.reviewRequest.create({
    data: {
      shopId,
      orderId: customerEmail,
      customerEmail,
      productId: PRODUCT_A.gid,
      productTitle: PRODUCT_A.title,
      productHandle: PRODUCT_A.handle,
      token: customerEmail,
      sendAt: new Date(Date.now() - HOUR),
      ...overrides,
    },
  });
}

beforeEach(async () => {
  await resetDatabase();
  const shop = await db.shop.create({ data: { domain: SHOP_DOMAIN } });
  shopId = shop.id;

  recipients = [];
  respond = () => Response.json({ id: "email" });
  duringFirstSend = null;
  vi.stubEnv("RESEND_API_KEY", "test-key");
  vi.stubEnv("REVIEW_REQUEST_FROM_EMAIL", "reviews@example.com");
  vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
    recipients.push(JSON.parse(init.body).to);
    const hook = duringFirstSend;
    duringFirstSend = null;
    await hook?.();
    return respond();
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await resetDatabase();
  await db.$disconnect();
});

describe("sendDueReviewRequests", () => {
  it("sends each email once when two runs overlap", async () => {
    await addRequest("one@example.com");
    await addRequest("two@example.com");
    await addRequest("three@example.com");

    // The second run starts and finishes while the first is mid-send, so
    // the overlap does not depend on timing.
    duringFirstSend = () => sendDueReviewRequests();
    await sendDueReviewRequests();

    expect([...recipients].sort()).toEqual([
      "one@example.com",
      "three@example.com",
      "two@example.com",
    ]);
    expect(await db.reviewRequest.count({ where: { sentAt: null } })).toBe(0);
  });

  it("sends a due email even when 50 older ones have no product to link to", async () => {
    for (let i = 0; i < 50; i += 1) {
      await addRequest(`no-product-${i}@example.com`, {
        productHandle: null,
        sendAt: new Date(Date.now() - 10 * HOUR),
      });
    }
    await addRequest("sendable@example.com");

    await sendDueReviewRequests();

    expect(recipients).toEqual(["sendable@example.com"]);
  });

  it("sends the email that has been waiting longest first", async () => {
    await addRequest("newer@example.com", { sendAt: new Date(Date.now() - HOUR) });
    await addRequest("older@example.com", { sendAt: new Date(Date.now() - 5 * HOUR) });

    await sendDueReviewRequests();

    expect(recipients).toEqual(["older@example.com", "newer@example.com"]);
  });

  it("does not retry a failed email on the very next run", async () => {
    await addRequest("flaky@example.com");
    respond = () => new Response("rate limited", { status: 429 });

    const first = await sendDueReviewRequests();
    await sendDueReviewRequests();

    expect(first.failed).toBe(1);
    expect(recipients).toEqual(["flaky@example.com"]);
  });

  it("retries a failed email once its wait is over", async () => {
    await addRequest("flaky@example.com");
    respond = () => new Response("rate limited", { status: 429 });
    await sendDueReviewRequests();

    respond = () => Response.json({ id: "email" });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * HOUR });
    try {
      await sendDueReviewRequests();
    } finally {
      vi.useRealTimers();
    }

    expect(recipients).toEqual(["flaky@example.com", "flaky@example.com"]);
    expect(await db.reviewRequest.count({ where: { sentAt: null } })).toBe(0);
  });

  it("does not send an email that is not due yet", async () => {
    await addRequest("future@example.com", { sendAt: new Date(Date.now() + HOUR) });

    await sendDueReviewRequests();

    expect(recipients).toEqual([]);
  });
});
