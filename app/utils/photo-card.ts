import type { Plan } from "@prisma/client";
import type { PhotoProgress } from "../services/photo-copy.server";
import { isMarketplace, sourceLabel } from "./import-sources";

/**
 * What the import page tells the merchant about their imported photos. Read
 * by the component, so nothing server-only in here.
 *
 * The point of the card is the moment before a merchant uninstalls the app
 * they came from: until a photo is saved in their Shopify Files, it lives only
 * there. So it never says everything is saved while anything failed, and it
 * warns for as long as photos are waiting.
 */
export type PhotoCard = {
  kind: "hidden" | "needs-permission" | "saving" | "problems" | "done";
  title: string;
  warning: string | null;
  /** A line under the title, for what the title alone would overstate. */
  note: string | null;
};

const photos = (count: number) => `${count} ${count === 1 ? "photo" : "photos"}`;

/** The review apps the warning may name: the two a merchant picks by name.
 *  "Another review app" is the dropdown's label, not a name, and the other
 *  apps' values have no label at all. */
const NAMED_APPS = new Set(["JUDGE_ME", "LOOX"]);

/**
 * The app a warning names, from the sources of the photos it is about: only
 * when every one of them came from Judge.me or from Loox. null for "your
 * previous app".
 */
export function appToName(sources: readonly string[]): string | null {
  return sources.length === 1 && NAMED_APPS.has(sources[0]) ? sourceLabel(sources[0]) : null;
}

/**
 * The warning while photos are waiting, from the sources of the unsaved ones.
 * Photos from marketplaces only have no app behind them to uninstall: what
 * matters there is that they are still served from the marketplace's address.
 */
export function photoWarning(sources: readonly string[], waiting: number): string | null {
  if (waiting === 0) return null;
  const one = waiting === 1;
  if (sources.length > 0 && sources.every(isMarketplace)) {
    return `${photos(waiting)} still ${one ? "lives" : "live"} only at ${
      one ? "its" : "their"
    } original address.`;
  }
  const app = appToName(sources) ?? "your previous app";
  return `Don't uninstall ${app} yet: ${photos(waiting)} still ${one ? "lives" : "live"} there.`;
}

/**
 * The warning once nothing is waiting and some photos failed, from the failed
 * ones that may still exist at their source: a photo gone from its original
 * address exists nowhere, so warning about it would be pointless. The same
 * rules as photoWarning decide whether an app is named.
 */
export function photoProblemsWarning(
  sources: readonly string[],
  recoverable: number,
): string | null {
  if (recoverable === 0) return null;
  const one = recoverable === 1;
  if (sources.length > 0 && sources.every(isMarketplace)) {
    return `${photos(recoverable)} couldn't be saved; ${one ? "it still exists" : "they still exist"} only at ${
      one ? "its" : "their"
    } original address.`;
  }
  const app = appToName(sources) ?? "your previous app";
  return `Don't uninstall ${app} yet: ${photos(recoverable)} couldn't be saved and may still exist only there.`;
}

/** `plan` is the shop's: on Free, a photo copied there is not shown until the
 *  shop is on Pro, so "saved" alone would promise more than the storefront
 *  shows. */
export function photoCard(progress: PhotoProgress, granted: boolean, plan: Plan): PhotoCard {
  const { total, saved, waiting, failed, failedRecoverable, proOnly, sources } = progress;
  if (total === 0) return { kind: "hidden", title: "", warning: null, note: null };

  const warning = photoWarning(sources, waiting);
  const note =
    plan === "FREE" && proOnly > 0
      ? "Photos saved while on the Free plan appear on your storefront on Pro."
      : null;

  if (waiting > 0 && !granted) {
    const one = waiting === 1;
    return {
      kind: "needs-permission",
      title: `${photos(waiting)} ${one ? "is" : "are"} waiting. Allow KeepReviews to save ${
        one ? "it" : "them"
      } to your Shopify Files.`,
      warning,
      note,
    };
  }
  if (waiting > 0) {
    return {
      kind: "saving",
      title: `${saved} of ${photos(total)} saved to your Shopify Files`,
      warning,
      note,
    };
  }
  if (failed > 0) {
    return {
      kind: "problems",
      title: `${saved} of ${photos(total)} saved. ${failed} couldn't be saved.`,
      warning: photoProblemsWarning(sources, failedRecoverable),
      note,
    };
  }
  return {
    kind: "done",
    title:
      total === 1
        ? "Your 1 photo is saved in your Shopify Files."
        : `All ${total} photos are saved in your Shopify Files.`,
    warning,
    note,
  };
}

export const FILES_ACCESS_ERROR =
  "Couldn't ask for access to Shopify Files. Please try again in a moment.";

/**
 * Asks the merchant for write_files and, once granted, starts the copies.
 * When the request itself fails the merchant is told so, with fixed words and
 * nothing logged: what App Bridge throws is not ours to show. A start that
 * fails is left to the scopes_update webhook and the cron.
 */
export async function askForFilesAccess({
  request,
  start,
  showError,
}: {
  request: () => Promise<{ result: string }>;
  start: () => Promise<void>;
  showError: (message: string) => void;
}): Promise<void> {
  let answer: { result: string };
  try {
    answer = await request();
  } catch {
    showError(FILES_ACCESS_ERROR);
    return;
  }
  if (answer.result === "granted-all") await start().catch(() => undefined);
}

/** What the import's success banner says of the photos it queued. */
export function queuedLine(queued: number): string | null {
  if (queued === 0) return null;
  return `${photos(queued)} ${queued === 1 ? "was" : "were"} queued to be saved to your Shopify Files.`;
}

/** The line that goes with the "See why" and "Try again" buttons. */
export function failedLine(failed: number): string | null {
  return failed > 0 ? `${photos(failed)} couldn't be saved.` : null;
}

/**
 * How often the page asks for progress. Counting a large shop's photos takes
 * over a second, so a page left open backs off while nothing moves, and comes
 * back to the first pace as soon as something does.
 */
export const POLL_FIRST_MS = 4000;
export const POLL_MAX_MS = 30000;
const POLL_BACKOFF = 1.5;

/** `waiting` is null until the card has its first status: until then it
 *  keeps asking, so it never stays empty while photos wait. */
export function shouldPoll(waiting: number | null, visible: boolean): boolean {
  return (waiting === null || waiting > 0) && visible;
}

/** Whether the timer may send its poll: never while another status request
 *  is in flight. It then sends nothing, and the answer in flight schedules
 *  the next poll. */
export function shouldStartPoll(inFlight: boolean): boolean {
  return !inFlight;
}

/**
 * Whether the status on show may be out of date: set on mount, after an
 * import, after the merchant answers the permission request and after a
 * retry, until an answer asked for after that is shown. `since` is the number
 * of status requests sent before it, so request number `since + 1` is the
 * first that can clear it. `hideFinished` after an import that queued photos:
 * an old "all saved" would be false by then.
 */
export type Staleness = { since: number; hideFinished: boolean } | null;

export function markStale(previous: Staleness, sent: number, hideFinished = false): Staleness {
  return { since: sent, hideFinished: hideFinished || (previous?.hideFinished ?? false) };
}

/** What is left of `stale` once the answer to request number `order` is shown. */
export function staleAfter(stale: Staleness, order: number): Staleness {
  return stale && order > stale.since ? null : stale;
}

/** Whether the card shows at all with this status. Never an old "done" or
 *  "problems" (or nothing) after an import that queued photos: the card waits
 *  for fresh data instead, so an old failure count never sits next to the
 *  "photos were queued" banner. Fresh data shows it again if still true. */
export function cardShown(kind: PhotoCard["kind"], stale: Staleness): boolean {
  if (kind === "hidden") return false;
  return !((kind === "done" || kind === "problems") && stale?.hideFinished);
}

/** What a screen reader is told of the card: one fixed sentence per stage,
 *  so it speaks when the stage changes and not at every number. */
export function milestoneText(kind: PhotoCard["kind"]): string {
  switch (kind) {
    case "needs-permission":
      return "Photos are waiting for access to your Shopify Files.";
    case "saving":
      return "Saving photos to your Shopify Files.";
    case "problems":
      return "Some photos couldn't be saved.";
    case "done":
      return "All photos are saved in your Shopify Files.";
    default:
      return "";
  }
}

/**
 * How long until the card asks for its status, or null for not at all. `now`
 * is set on mount and after an import, for an answer at once; otherwise it
 * polls at the pace `delay` keeps, and only while shouldPoll says so. While
 * the status on show is `stale`, its `waiting` says nothing, so it polls as
 * if nothing were known: a failed request after an import is tried again.
 * A hidden page asks for nothing until it is visible again.
 */
export function nextPollIn({
  waiting,
  stale,
  visible,
  now,
  delay,
}: {
  waiting: number | null;
  stale: boolean;
  visible: boolean;
  now: boolean;
  delay: number | null;
}): number | null {
  if (!visible) return null;
  if (now) return 0;
  if (!shouldPoll(stale ? null : waiting, visible)) return null;
  return delay ?? POLL_FIRST_MS;
}

/** The wait before the next poll, from the last one (null before the first)
 *  and whether the last answer changed anything. */
export function nextPollDelay(previous: number | null, changed: boolean): number {
  if (previous === null || changed) return POLL_FIRST_MS;
  return Math.min(previous * POLL_BACKOFF, POLL_MAX_MS);
}

export function progressChanged(before: PhotoProgress, after: PhotoProgress): boolean {
  return (
    before.total !== after.total ||
    before.saved !== after.saved ||
    before.waiting !== after.waiting ||
    before.failed !== after.failed ||
    before.failedRecoverable !== after.failedRecoverable
  );
}
