import { afterEach, describe, expect, it, vi } from "vitest";
import type * as RunnerModule_ from "../app/services/photo-copy-runner.server";
import { action } from "../app/routes/cron.copy-review-photos";

// The runner stands in for itself here, so the route's own answers can be
// tested without a database failure to provoke them. describeFailure is the
// real one: it decides what the route may log.
const runner = vi.hoisted(() => ({
  runAllPhotoCopies: vi.fn(),
  realRun: undefined as unknown as (deadline: Date, deps: object) => Promise<unknown>,
}));
vi.mock("../app/services/photo-copy-runner.server", async (importOriginal) => {
  const original = await importOriginal<RunnerModule>();
  runner.realRun = original.runAllPhotoCopies;
  return { ...original, runAllPhotoCopies: runner.runAllPhotoCopies };
});

type RunnerModule = typeof RunnerModule_;
const SECRET_URL = "https://example.com/secret-photo.jpg";

const post = (headers: Record<string, string> = {}) =>
  action({
    request: new Request("https://keepreviews.test/cron/copy-review-photos", {
      method: "POST",
      headers,
    }),
    params: {},
    context: {},
  } as never);

afterEach(() => {
  runner.runAllPhotoCopies.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("cron route, with the runner standing in", () => {
  it("answers a fixed 500 when the run fails, and logs only the failure's class", async () => {
    vi.stubEnv("CRON_SECRET", "test-cron-secret");
    const spies = (["log", "info", "warn", "error"] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => {}),
    );
    runner.runAllPhotoCopies.mockRejectedValue(new TypeError(`listing failed for ${SECRET_URL}`));

    const response = await post({ "x-cron-secret": "test-cron-secret" });

    expect(response.status).toBe(500);
    expect(await response.text()).toBe("Could not run the photo copies.");
    expect(runner.runAllPhotoCopies).toHaveBeenCalledTimes(1);
    expect(spies.flatMap((spy) => spy.mock.calls)).toEqual([
      ["Could not run the photo copies: TypeError"],
    ]);
  });

  it("logs a failed shop listing once, not again in the route", async () => {
    vi.stubEnv("CRON_SECRET", "test-cron-secret");
    const spies = (["log", "info", "warn", "error"] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => {}),
    );
    // The real runner, with a listing that fails.
    runner.runAllPhotoCopies.mockImplementation((deadline: Date) =>
      runner.realRun(deadline, {
        listShops: async () => {
          throw new TypeError(`no database for ${SECRET_URL}`);
        },
      }),
    );

    const response = await post({ "x-cron-secret": "test-cron-secret" });

    expect(response.status).toBe(500);
    expect(spies.flatMap((spy) => spy.mock.calls)).toEqual([
      ["Could not list the shops with photos to copy: TypeError"],
    ]);
  });

  it("gives the run a minute in all", async () => {
    vi.stubEnv("CRON_SECRET", "test-cron-secret");
    runner.runAllPhotoCopies.mockResolvedValue({ shops: 0 });
    const before = Date.now();

    const response = await post({ "x-cron-secret": "test-cron-secret" });

    expect(response.status).toBe(200);
    const [deadline] = runner.runAllPhotoCopies.mock.calls[0] as [Date];
    expect(deadline.getTime() - before).toBeGreaterThanOrEqual(60_000);
    expect(deadline.getTime() - Date.now()).toBeLessThanOrEqual(60_000);
  });

  it("does not run without the secret", async () => {
    vi.stubEnv("CRON_SECRET", "test-cron-secret");

    expect((await post()).status).toBe(401);
    expect(runner.runAllPhotoCopies).not.toHaveBeenCalled();
  });
});
