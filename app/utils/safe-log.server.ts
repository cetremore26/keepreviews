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
