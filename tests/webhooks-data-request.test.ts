import { afterEach, describe, expect, it, vi } from "vitest";
import { action } from "../app/routes/webhooks.customers.data_request";

// The webhook is authenticated by shopify.server; the test stands in for it,
// so nothing here calls Shopify.
const mocks = vi.hoisted(() => ({ webhook: vi.fn() }));
vi.mock("../app/shopify.server", () => ({
  authenticate: { webhook: mocks.webhook },
}));

afterEach(() => vi.restoreAllMocks());

describe("customers/data_request", () => {
  it("logs the topic and the shop, and nothing of the customer", async () => {
    mocks.webhook.mockResolvedValue({
      shop: "shop-a.myshopify.com",
      topic: "CUSTOMERS_DATA_REQUEST",
      payload: {
        shop_domain: "shop-a.myshopify.com",
        customer: {
          id: 191167,
          email: "buyer@example.com",
          phone: "555-625-1199",
        },
        orders_requested: [299938],
        data_request: { id: 9999 },
      },
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const response = await action({
      request: new Request("https://app.example.com/webhooks", {
        method: "POST",
      }),
      params: {},
      context: {},
    });

    expect(response.status).toBe(200);
    expect(log.mock.calls).toEqual([
      ["Received CUSTOMERS_DATA_REQUEST webhook for shop-a.myshopify.com"],
    ]);
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).not.toContain("buyer@example.com");
    expect(logged).not.toContain("555-625-1199");
  });
});
