/**
 * The library's name for the header that tells App Bridge to re-authenticate
 * (REAUTH_URL_HEADER in @shopify/shopify-app-remix, server/authenticate/const.mjs).
 */
const REAUTH_URL_HEADER = "X-Shopify-API-Request-Failure-Reauthorize-Url";

/**
 * Whether a thrown value is the library's way of sending the merchant through
 * auth again, which must reach Remix untouched: a 3xx redirect, or, for fetch
 * requests carrying an Authorization header, a 401 with the reauthorize header.
 */
export function isReauthResponse(error: unknown): error is Response {
  if (!(error instanceof Response)) return false;
  if (error.status >= 300 && error.status < 400) return true;
  return error.status === 401 && error.headers.has(REAUTH_URL_HEADER);
}

/**
 * What may be logged about a failure: its class, Prisma's code and an HTTP
 * status. Never its message, stack, cause or meta, which can quote a row and
 * so a photo's URL.
 */
export function describeFailure(error: unknown): string {
  if (error === null || typeof error !== "object") {
    return error === null ? "null" : typeof error;
  }
  const name = error.constructor?.name;
  const parts = [typeof name === "string" && /^[\w$]+$/.test(name) ? name : "Object"];

  const { code, status, response } = error as {
    code?: unknown;
    status?: unknown;
    response?: { code?: unknown; status?: unknown } | null;
  };
  if (typeof code === "string" && /^P\d{4}$/.test(code)) parts.push(`code ${code}`);
  const http = [status, response?.status, response?.code].find(
    (value): value is number => Number.isInteger(value),
  );
  if (http !== undefined) parts.push(`HTTP ${http}`);
  return parts.join(", ");
}
