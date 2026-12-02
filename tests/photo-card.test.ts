import { describe, expect, it } from "vitest";
import {
  POLL_FIRST_MS,
  POLL_MAX_MS,
  failedLine,
  nextPollDelay,
  photoCard,
  progressChanged,
  shouldPoll,
} from "../app/utils/photo-card";
import type { PhotoProgress } from "../app/services/photo-copy.server";

const progress = (data: Partial<PhotoProgress>): PhotoProgress => ({
  total: 0,
  saved: 0,
  waiting: 0,
  failed: 0,
  sources: [],
  ...data,
});

describe("photoCard", () => {
  it("hides the card when nothing was imported with photos", () => {
    expect(photoCard(progress({}), true, null)).toEqual({ kind: "hidden", title: "", warning: null });
    expect(photoCard(progress({}), false, "Loox").kind).toBe("hidden");
  });

  it("counts what is saved while photos are still waiting, and warns before uninstalling", () => {
    const card = photoCard(
      progress({ total: 500, saved: 412, waiting: 81, failed: 7, sources: ["LOOX"] }),
      true,
      "Loox",
    );
    expect(card).toEqual({
      kind: "saving",
      title: "412 of 500 photos saved to your Shopify Files",
      warning: "Don't uninstall Loox yet: 81 photos still live there.",
    });
  });

  it("never says everything is saved when some photos failed", () => {
    const card = photoCard(progress({ total: 500, saved: 493, failed: 7 }), true, "Loox");
    expect(card.kind).toBe("problems");
    expect(card.title).toBe("493 of 500 photos saved. 7 couldn't be saved.");
    expect(card.title).not.toMatch(/^All /);
    // Without permission too: nothing is waiting for it.
    expect(photoCard(progress({ total: 500, saved: 493, failed: 7 }), false, null).kind).toBe(
      "problems",
    );
  });

  it("says everything is saved once every photo is", () => {
    expect(photoCard(progress({ total: 500, saved: 500 }), true, "Loox")).toEqual({
      kind: "done",
      title: "All 500 photos are saved in your Shopify Files.",
      warning: null,
    });
  });

  it("asks for the permission while photos wait for it, and still warns", () => {
    expect(
      photoCard(progress({ total: 500, waiting: 500, sources: ["LOOX"] }), false, "Loox"),
    ).toEqual({
      kind: "needs-permission",
      title: "500 photos are waiting. Allow KeepReviews to save them to your Shopify Files.",
      warning: "Don't uninstall Loox yet: 500 photos still live there.",
    });
  });

  it("names no app when the photos come from more than one, or from none it knows", () => {
    const card = photoCard(progress({ total: 10, saved: 4, waiting: 6 }), true, null);
    expect(card.warning).toBe("Don't uninstall your previous app yet: 6 photos still live there.");
  });

  it("speaks of a single photo in the singular", () => {
    expect(photoCard(progress({ total: 1, waiting: 1 }), false, "Loox")).toEqual({
      kind: "needs-permission",
      title: "1 photo is waiting. Allow KeepReviews to save it to your Shopify Files.",
      warning: "Don't uninstall Loox yet: 1 photo still lives there.",
    });
    expect(photoCard(progress({ total: 1, waiting: 1 }), true, "Loox").title).toBe(
      "0 of 1 photo saved to your Shopify Files",
    );
    expect(photoCard(progress({ total: 1, failed: 1 }), true, null).title).toBe(
      "0 of 1 photo saved. 1 couldn't be saved.",
    );
    expect(photoCard(progress({ total: 1, saved: 1 }), true, null).title).toBe(
      "Your 1 photo is saved in your Shopify Files.",
    );
  });
});

describe("failedLine", () => {
  it("says how many photos could not be saved, if any", () => {
    expect(failedLine(0)).toBeNull();
    expect(failedLine(1)).toBe("1 photo couldn't be saved.");
    expect(failedLine(7)).toBe("7 photos couldn't be saved.");
  });
});

describe("polling", () => {
  it("polls only while photos are waiting and the page is visible", () => {
    expect(shouldPoll(3, true)).toBe(true);
    expect(shouldPoll(0, true)).toBe(false);
    expect(shouldPoll(3, false)).toBe(false);
  });

  it("starts at 4 s and backs off by half again up to 30 s while nothing changes", () => {
    expect(POLL_FIRST_MS).toBe(4000);
    expect(POLL_MAX_MS).toBe(30000);
    const delays: number[] = [];
    let delay: number | null = null;
    for (let i = 0; i < 8; i++) {
      delay = nextPollDelay(delay, false);
      delays.push(delay);
    }
    expect(delays).toEqual([4000, 6000, 9000, 13500, 20250, 30000, 30000, 30000]);
  });

  it("goes back to 4 s as soon as anything changes", () => {
    expect(nextPollDelay(20250, true)).toBe(4000);
    expect(nextPollDelay(30000, true)).toBe(4000);
  });

  it("counts any change in the numbers as a change, and nothing else", () => {
    const before = progress({ total: 10, saved: 4, waiting: 6, sources: ["LOOX"] });
    expect(progressChanged(before, { ...before, sources: ["LOOX"] })).toBe(false);
    expect(progressChanged(before, { ...before, saved: 5, waiting: 5 })).toBe(true);
    expect(progressChanged(before, { ...before, failed: 1, waiting: 5 })).toBe(true);
    expect(progressChanged(before, { ...before, total: 11, waiting: 7 })).toBe(true);
  });
});
