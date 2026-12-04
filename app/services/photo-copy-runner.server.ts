import { setTimeout as delay } from "node:timers/promises";
import db from "../db.server";
import { ADOPTION_WINDOW, copyPhotosForShop } from "./photo-copy.server";
import type { AdminClient } from "./shopify-files.server";

/**
 * Who runs the photo copies, and when. Two ways in, both safe to overlap
 * because copyPhotosForShop is:
 *  - startPhotoCopies, in this process, as soon as there is something to copy
 *    (the merchant has just allowed Files, or just imported). Best effort: it
 *    dies with the process.
 *  - runAllPhotoCopies, from the cron every 10 minutes, the safety net for
 *    whatever the first one missed.
 */

const SECOND = 1000;
const MINUTE = 60 * SECOND;

/** How long an in-process loop may go on; the cron covers what is left. */
const LOOP_LIMIT = 10 * MINUTE;
/** The longest wait between passes, even when nothing is due sooner: photos
 *  imported meanwhile should not wait for the ones already queued. */
const MAX_WAIT = 10 * SECOND;

/** null when the shop has no offline session, so nothing can be done for it. */
export type AdminForShop = (domain: string) => Promise<AdminClient | null>;

export type RunnerDeps = {
  adminFor?: AdminForShop;
  /** The cron's list of shops to visit. For tests: the default is the query. */
  listShops?: (now: Date) => Promise<Shop[]>;
  /** For tests. */
  now?: () => Date;
  /** For tests. */
  sleep?: (ms: number) => Promise<void>;
};

type Shop = { id: string; domain: string };

/** Lookups of a shop's offline session under way, by shop domain. */
const adminLookups = new Map<string, Promise<AdminClient | null>>();

/**
 * The default adminFor. Getting the admin is where the library refreshes an
 * expiring token, and it does so without a lock: two lookups at once could
 * both spend the same refresh token and leave the shop with a dead session.
 * So a lookup already under way for the shop is shared, and forgotten as
 * soon as it settles.
 */
export function offlineAdmin(domain: string): Promise<AdminClient | null> {
  const underWay = adminLookups.get(domain);
  if (underWay) return underWay;
  const lookup = lookUpOfflineAdmin(domain).finally(() => adminLookups.delete(domain));
  adminLookups.set(domain, lookup);
  return lookup;
}

let shopifyModules:
  | Promise<[typeof import("../shopify.server"), typeof import("@shopify/shopify-app-remix/server")]>
  | undefined;

/** Imported here so that loading the runner does not load the app's Shopify
 *  configuration; once, so that lookups for several shops at once share it. */
function loadShopify() {
  if (!shopifyModules) {
    shopifyModules = Promise.all([
      import("../shopify.server"),
      import("@shopify/shopify-app-remix/server"),
    ]);
    shopifyModules.catch(() => (shopifyModules = undefined));
  }
  return shopifyModules;
}

async function lookUpOfflineAdmin(domain: string): Promise<AdminClient | null> {
  // With expiringOfflineAccessTokens the library refreshes the token itself.
  const [{ unauthenticated }, { SessionNotFoundError }] = await loadShopify();
  try {
    const { admin } = await unauthenticated.admin(domain);
    return admin;
  } catch (error) {
    if (error instanceof SessionNotFoundError) return null;
    throw error;
  }
}

/** The default sleep. Not kept alive by its own timer: a loop must never hold
 *  up a shutdown. */
export const unrefSleep = (ms: number) => delay(ms, undefined, { ref: false });

function resolve(deps: RunnerDeps) {
  return {
    adminFor: deps.adminFor ?? offlineAdmin,
    listShops: deps.listShops ?? shopsWithPhotosToCopy,
    now: deps.now ?? (() => new Date()),
    sleep: deps.sleep ?? unrefSleep,
  };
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

function logFailure(domain: string, error: unknown) {
  console.error(`Photo copies for ${domain} stopped: ${describeFailure(error)}`);
}

/**
 * One pass for one shop. Returns when the shop should have its next one, or
 * null when it is done for now: nothing left, nothing due before the
 * deadline, no session, no permission, or a failure (logged).
 */
async function takeTurn(
  shop: Shop,
  deadline: Date,
  { adminFor, now }: ReturnType<typeof resolve>,
): Promise<Date | null> {
  try {
    // Every pass, not once per loop: a loop can outlast the token, and this
    // is where the library refreshes it.
    const admin = await adminFor(shop.domain);
    if (!admin) return null;
    const pass = await copyPhotosForShop(shop.id, admin, now());
    if (pass.blocked || pass.waiting === 0 || !pass.nextAt) return null;
    if (pass.nextAt >= deadline) return null;
    return new Date(Math.min(pass.nextAt.getTime(), now().getTime() + MAX_WAIT));
  } catch (error) {
    logFailure(shop.domain, error);
    return null;
  }
}

/**
 * Gives the shops one pass each in turn until none has anything due or the
 * deadline comes, so that a shop with thousands of photos cannot keep the
 * others waiting. A pass started before the deadline may end after it. A shop
 * for which `skip` says yes when its turn comes leaves the rotation.
 */
async function rotate(
  shops: Shop[],
  deadline: Date,
  deps: ReturnType<typeof resolve>,
  skip: (domain: string) => boolean = () => false,
) {
  const turns = shops.map((shop) => ({ shop, dueAt: deps.now() }));
  while (turns.length > 0) {
    const current = deps.now();
    if (current >= deadline) return;

    const index = turns.findIndex((turn) => turn.dueAt <= current);
    if (index === -1) {
      const soonest = Math.min(...turns.map((turn) => turn.dueAt.getTime()));
      await deps.sleep(Math.min(soonest, deadline.getTime()) - current.getTime());
      continue;
    }

    const [turn] = turns.splice(index, 1);
    if (skip(turn.shop.domain)) continue;
    const dueAt = await takeTurn(turn.shop, deadline, deps);
    if (dueAt) turns.push({ shop: turn.shop, dueAt });
  }
}

/** Copies one shop's photos until nothing is due before `deadline`. Never
 *  throws: failures are logged. */
export async function runPhotoCopies(
  domain: string,
  deadline: Date,
  deps: RunnerDeps = {},
): Promise<void> {
  try {
    const shop = await db.shop.findUnique({ where: { domain }, select: { id: true, domain: true } });
    if (shop) await rotate([shop], deadline, resolve(deps));
  } catch (error) {
    logFailure(domain, error);
  }
}

/**
 * The shops worth a pass: photos due in the queue, or photos the previous
 * version imported during a deploy, which only a pass adopts. The second half
 * has the same rules as adopt in photo-copy.server.ts: change both together.
 * Both halves walk an index of the queue, so the cost follows what is
 * waiting, not how many photos are already done.
 *
 * Either way, only shops whose offline session holds write_files: a shop that
 * never allowed Files would otherwise be visited every 10 minutes for good,
 * and nothing could be copied or adopted for it anyway. The scopes_update
 * webhook and the import page's polls start a shop once it allows them.
 */
async function shopsWithPhotosToCopy(now: Date): Promise<Shop[]> {
  const since = new Date(now.getTime() - ADOPTION_WINDOW);
  return db.$queryRaw<Shop[]>`
    SELECT s."id", s."domain"
    FROM "Shop" s
    WHERE EXISTS (
        SELECT 1
        FROM "Session" se
        WHERE se."shop" = s."domain"
          AND se."isOnline" = false
          AND 'write_files' = ANY(string_to_array(replace(se."scope", ' ', ''), ','))
      )
      AND (s."id" IN (
        SELECT r."shopId"
        FROM "Review" r
        WHERE r."id" = ANY(ARRAY(
          SELECT DISTINCT p."reviewId"
          FROM "ReviewPhoto" p
          WHERE p."copyStatus" IN ('PENDING', 'SUBMITTED')
            AND p."sourceUrl" IS NOT NULL
            AND (p."nextAttemptAt" IS NULL OR p."nextAttemptAt" <= ${now}::timestamp(3))
        ))
      )
      OR s."id" IN (
        SELECT r."shopId"
        FROM "Review" r
        WHERE r."source" = 'IMPORTED'
          AND r."id" = ANY(ARRAY(
            SELECT DISTINCT p."reviewId"
            FROM "ReviewPhoto" p
            WHERE p."copyStatus" = 'NONE'
              AND p."createdAt" >= ${since}::timestamp(3)
              AND p."sourceUrl" IS NULL
              AND octet_length(p."url") <= 2048
              AND NOT EXISTS (
                SELECT 1
                FROM "ReviewPhoto" other
                WHERE other."reviewId" = p."reviewId" AND other."sourceUrl" = p."url"
              )
          ))
      ))
    ORDER BY s."domain"`;
}

/** The cron's pass over every shop with photos to copy, until `deadline`.
 *  `shops` is how many had any. */
export async function runAllPhotoCopies(
  deadline: Date,
  deps: RunnerDeps = {},
): Promise<{ shops: number }> {
  const resolved = resolve(deps);
  let shops: Shop[];
  try {
    shops = await resolved.listShops(resolved.now());
  } catch (error) {
    console.error(`Could not list the shops with photos to copy: ${describeFailure(error)}`);
    throw new Error("Could not list the shops with photos to copy.");
  }
  // A shop with a loop of its own in this process is left to it: that loop is
  // already doing the work, and two callers could refresh its token at once.
  await rotate(shops, deadline, resolved, (domain) => running.has(domain));
  return { shops: shops.length };
}

/** Loops running in this process, by shop domain. `again` asks the loop for
 *  one more run before it ends. */
type Loop = { done: Promise<void>; again: boolean };
const running = new Map<string, Loop>();

/**
 * Starts copying a shop's photos in this process for up to 10 minutes. If a
 * loop for the shop is already running, it runs once more when it would have
 * ended, so photos queued during its last pass are not left for the cron.
 * Returns at once and never throws, so a request can call it on its way out.
 */
export function startPhotoCopies(domain: string, deps: RunnerDeps = {}): void {
  try {
    const current = running.get(domain);
    if (current) {
      current.again = true;
      return;
    }
    const { now } = resolve(deps);
    const loop: Loop = { done: Promise.resolve(), again: false };
    // In the map before the loop starts, so that its end always finds it.
    running.set(domain, loop);
    loop.done = (async () => {
      try {
        let deadline = new Date(0);
        do {
          loop.again = false;
          // The first run, or one asked for after the loop's time was spent.
          if (now() >= deadline) deadline = new Date(now().getTime() + LOOP_LIMIT);
          await runPhotoCopies(domain, deadline, deps);
        } while (loop.again);
      } finally {
        // In the same step as the last look at `again`: a start that comes
        // after it finds no loop and runs a new one, instead of asking this
        // one for a run it would never make.
        if (running.get(domain) === loop) running.delete(domain);
      }
    })().catch((error) => logFailure(domain, error));
  } catch (error) {
    logFailure(domain, error);
  }
}

/** Resolves once every loop started in this process has ended. */
export async function whenPhotoCopiesIdle(): Promise<void> {
  while (running.size > 0) await Promise.all([...running.values()].map((loop) => loop.done));
}
