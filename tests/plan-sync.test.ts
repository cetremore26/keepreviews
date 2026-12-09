import { afterEach, describe, expect, it, vi } from "vitest";
import { syncPlanOrKeep } from "../app/services/plan-sync.server";

const sync = vi.hoisted(() => vi.fn());
vi.mock("../app/services/billing.server", () => ({
  syncShopPlanFromShopify: sync,
}));

const billing = {} as never;
const fallback = { id: "shop-1", plan: "PRO" } as never;

afterEach(() => {
  vi.restoreAllMocks();
  sync.mockReset();
});

describe("syncPlanOrKeep", () => {
  it("returns the synced shop when the sync works", async () => {
    const synced = { id: "shop-1", plan: "FREE" };
    sync.mockResolvedValue(synced);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(syncPlanOrKeep("a.myshopify.com", billing, fallback)).resolves.toBe(synced);
    expect(logged).not.toHaveBeenCalled();
  });

  it("logs a failure once with its class and code and keeps the stored shop", async () => {
    class PrismaClientKnownRequestError extends Error {
      code = "P2028";
    }
    sync.mockRejectedValue(new PrismaClientKnownRequestError("transaction timed out"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(syncPlanOrKeep("a.myshopify.com", billing, fallback)).resolves.toBe(fallback);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith(
      "Could not sync the plan for a.myshopify.com: PrismaClientKnownRequestError, code P2028",
    );
  });

  it("never logs the error message, even when it carries a URL", async () => {
    sync.mockRejectedValue(new Error("fetch https://cdn.example.com/secret.jpg failed"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    await syncPlanOrKeep("a.myshopify.com", billing, fallback);
    const output = JSON.stringify(logged.mock.calls);
    expect(output).not.toContain("cdn.example.com");
    expect(output).not.toContain("secret.jpg");
  });

  it("rethrows a redirect response untouched and logs nothing", async () => {
    const redirect = new Response(null, { status: 302, headers: { Location: "/auth/login" } });
    sync.mockRejectedValue(redirect);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(syncPlanOrKeep("a.myshopify.com", billing, fallback)).rejects.toBe(redirect);
    expect(logged).not.toHaveBeenCalled();
  });

  it("rethrows a 401 that carries the reauthorize header untouched", async () => {
    const reauth = new Response(null, {
      status: 401,
      headers: { "X-Shopify-API-Request-Failure-Reauthorize-Url": "/auth/session-token" },
    });
    sync.mockRejectedValue(reauth);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(syncPlanOrKeep("a.myshopify.com", billing, fallback)).rejects.toBe(reauth);
    expect(logged).not.toHaveBeenCalled();
  });

  it("still handles a 401 without the header: logged, stored shop kept", async () => {
    sync.mockRejectedValue(new Response(null, { status: 401 }));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(syncPlanOrKeep("a.myshopify.com", billing, fallback)).resolves.toBe(fallback);
    expect(logged).toHaveBeenCalledTimes(1);
  });
});
