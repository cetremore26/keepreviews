import type { PhotoProgress } from "../services/photo-copy.server";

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
};

const photos = (count: number) => `${count} ${count === 1 ? "photo" : "photos"}`;

/** `sourceName` is the app the photos came from, or null when they came from
 *  more than one (or one we have no name for). */
export function photoCard(
  progress: PhotoProgress,
  granted: boolean,
  sourceName: string | null,
): PhotoCard {
  const { total, saved, waiting, failed } = progress;
  if (total === 0) return { kind: "hidden", title: "", warning: null };

  const warning =
    waiting > 0
      ? `Don't uninstall ${sourceName ?? "your previous app"} yet: ${photos(waiting)} still ${
          waiting === 1 ? "lives" : "live"
        } there.`
      : null;

  if (waiting > 0 && !granted) {
    const one = waiting === 1;
    return {
      kind: "needs-permission",
      title: `${photos(waiting)} ${one ? "is" : "are"} waiting. Allow KeepReviews to save ${
        one ? "it" : "them"
      } to your Shopify Files.`,
      warning,
    };
  }
  if (waiting > 0) {
    return { kind: "saving", title: `${saved} of ${photos(total)} saved to your Shopify Files`, warning };
  }
  if (failed > 0) {
    return {
      kind: "problems",
      title: `${saved} of ${photos(total)} saved. ${failed} couldn't be saved.`,
      warning,
    };
  }
  return {
    kind: "done",
    title:
      total === 1
        ? "Your 1 photo is saved in your Shopify Files."
        : `All ${total} photos are saved in your Shopify Files.`,
    warning,
  };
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

export function shouldPoll(waiting: number, visible: boolean): boolean {
  return waiting > 0 && visible;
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
    before.failed !== after.failed
  );
}
