import { afterEach, describe, expect, it, vi } from "vitest";
// The library's own constant, read only here: if an upgrade renames the
// header, safe-log.server.ts must be changed with it.
// @ts-expect-error the library ships this file without types
import { REAUTH_URL_HEADER } from "../node_modules/@shopify/shopify-app-remix/dist/esm/server/authenticate/const.mjs";
import {
  FilesError,
  FilesThrottledError,
  filesCallLimit,
  readFiles,
} from "../app/services/shopify-files.server";
import { PhotoUploadError, uploadLimit, uploadReviewPhotos } from "../app/services/storage.server";
import { isReauthResponse } from "../app/utils/safe-log.server";

afterEach(() => {
  filesCallLimit.ms = 30_000;
  uploadLimit.ms = 30_000;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** An admin that never answers, but gives up when its signal aborts, as the
 *  library's client does. */
function hangingAdmin() {
  const seen: (AbortSignal | undefined)[] = [];
  return {
    seen,
    graphql: (_query: string, opts?: { signal?: AbortSignal }) => {
      seen.push(opts?.signal);
      return new Promise<Response>((_, reject) => {
        opts?.signal?.addEventListener("abort", () => reject(opts.signal?.reason));
      });
    },
  };
}

describe("Shopify Files calls", () => {
  it("give up after the limit with a plain FilesError and a fixed message", async () => {
    filesCallLimit.ms = 20;
    const admin = hangingAdmin();

    const error = await readFiles(admin, ["gid://shopify/MediaImage/1"]).catch((e) => e);

    expect(error).toBeInstanceOf(FilesError);
    expect(error).not.toBeInstanceOf(FilesThrottledError);
    expect(error.constructor).toBe(FilesError);
    expect(error.message).toBe("Shopify Files did not answer in time.");
    expect(admin.seen[0]).toBeInstanceOf(AbortSignal);
  });

  it("give up when the answer's body hangs", async () => {
    filesCallLimit.ms = 20;
    const admin = {
      graphql: (_q: string, opts?: { signal?: AbortSignal }) =>
        Promise.resolve({
          status: 200,
          ok: true,
          json: () =>
            new Promise((_, reject) =>
              opts?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
            ),
        } as unknown as Response),
    };

    const error = await readFiles(admin, ["gid://shopify/MediaImage/1"]).catch((e) => e);

    expect(error.message).toBe("Shopify Files did not answer in time.");
  });
});

describe("photo upload", () => {
  const dataUrl = `data:image/png;base64,${Buffer.from("png-bytes").toString("base64")}`;

  it("fails with a fixed message when storage does not answer in time", async () => {
    vi.stubEnv("SUPABASE_URL", "https://storage.example.com");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "key");
    uploadLimit.ms = 20;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: RequestInit) =>
          // Hangs on the cleanup's DELETE too: the shopper must not wait for it.
          new Promise((_, reject) =>
            init.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
          ),
      ),
    );
    const started = Date.now();

    const error = await uploadReviewPhotos([dataUrl], "shop.myshopify.com").catch((e) => e);

    expect(error).toBeInstanceOf(PhotoUploadError);
    expect(error.message).toBe("Photo storage did not answer in time.");
    // The upload limit plus a margin, far under the cleanup's own 30 s.
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("the re-authentication header", () => {
  it("is the library's, so a rename on upgrade fails here", () => {
    const literal = "X-Shopify-API-Request-Failure-Reauthorize-Url";
    expect(REAUTH_URL_HEADER).toBe(literal);
    const response = new Response(null, { status: 401, headers: { [REAUTH_URL_HEADER]: "https://x" } });
    expect(isReauthResponse(response)).toBe(true);
  });
});
