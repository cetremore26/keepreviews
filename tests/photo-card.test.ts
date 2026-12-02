import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FILES_ACCESS_ERROR,
  POLL_FIRST_MS,
  POLL_MAX_MS,
  askForFilesAccess,
  failedLine,
  nextPollDelay,
  photoCard,
  photoWarning,
  progressChanged,
  shouldPoll,
} from "../app/utils/photo-card";
import type { PhotoProgress } from "../app/services/photo-copy.server";

const progress = (data: Partial<PhotoProgress>): PhotoProgress => ({
  total: 0,
  saved: 0,
  waiting: 0,
  failed: 0,
  failedRecoverable: 0,
  proOnly: 0,
  sources: [],
  ...data,
});

describe("photoCard", () => {
  it("hides the card when nothing was imported with photos", () => {
    expect(photoCard(progress({}), true, "PRO")).toEqual({
      kind: "hidden",
      title: "",
      warning: null,
      note: null,
    });
    expect(photoCard(progress({ sources: ["LOOX"] }), false, "FREE").kind).toBe("hidden");
  });

  it("counts what is saved while photos are still waiting, and warns before uninstalling", () => {
    const card = photoCard(
      progress({
        total: 500,
        saved: 412,
        waiting: 81,
        failed: 7,
        sources: ["LOOX"],
      }),
      true,
      "PRO",
    );
    expect(card).toEqual({
      kind: "saving",
      title: "412 of 500 photos saved to your Shopify Files",
      warning: "Don't uninstall Loox yet: 81 photos still live there.",
      note: null,
    });
  });

  it("never says everything is saved when some photos failed", () => {
    const card = photoCard(progress({ total: 500, saved: 493, failed: 7 }), true, "PRO");
    expect(card.kind).toBe("problems");
    expect(card.title).toBe("493 of 500 photos saved. 7 couldn't be saved.");
    expect(card.title).not.toMatch(/^All /);
    // Without permission too: nothing is waiting for it.
    expect(photoCard(progress({ total: 500, saved: 493, failed: 7 }), false, "PRO").kind).toBe(
      "problems",
    );
  });

  it("says everything is saved once every photo is", () => {
    expect(photoCard(progress({ total: 500, saved: 500 }), true, "PRO")).toEqual({
      kind: "done",
      title: "All 500 photos are saved in your Shopify Files.",
      warning: null,
      note: null,
    });
  });

  it("asks for the permission while photos wait for it, and still warns", () => {
    expect(
      photoCard(progress({ total: 500, waiting: 500, sources: ["LOOX"] }), false, "PRO"),
    ).toEqual({
      kind: "needs-permission",
      title: "500 photos are waiting. Allow KeepReviews to save them to your Shopify Files.",
      warning: "Don't uninstall Loox yet: 500 photos still live there.",
      note: null,
    });
  });

  it("names no app when the photos come from more than one, or from none it knows", () => {
    const card = photoCard(progress({ total: 10, saved: 4, waiting: 6 }), true, "PRO");
    expect(card.warning).toBe("Don't uninstall your previous app yet: 6 photos still live there.");
    const mixed = photoCard(
      progress({
        total: 10,
        saved: 4,
        waiting: 6,
        sources: ["LOOX", "JUDGE_ME"],
      }),
      true,
      "PRO",
    );
    expect(mixed.warning).toBe("Don't uninstall your previous app yet: 6 photos still live there.");
  });

  it("tells a shop on Free that its saved photos appear on the Pro plan", () => {
    expect(photoCard(progress({ total: 500, saved: 500, proOnly: 500 }), true, "FREE")).toEqual({
      kind: "done",
      title: "All 500 photos are saved in your Shopify Files.",
      warning: null,
      note: "Photos saved while on the Free plan appear on your storefront on Pro.",
    });
    expect(
      photoCard(progress({ total: 10, saved: 4, waiting: 6, proOnly: 1 }), true, "FREE").note,
    ).toBe("Photos saved while on the Free plan appear on your storefront on Pro.");
  });

  it("says nothing of the Pro plan when every saved photo is shown, or the shop is on it", () => {
    // Kept from a downgrade, or shown before copying existed: none is Pro-only.
    expect(photoCard(progress({ total: 500, saved: 500 }), true, "FREE").note).toBeNull();
    expect(
      photoCard(progress({ total: 500, saved: 500, proOnly: 500 }), true, "PRO").note,
    ).toBeNull();
  });

  it("speaks of a single photo in the singular", () => {
    expect(photoCard(progress({ total: 1, waiting: 1, sources: ["LOOX"] }), false, "PRO")).toEqual({
      kind: "needs-permission",
      title: "1 photo is waiting. Allow KeepReviews to save it to your Shopify Files.",
      warning: "Don't uninstall Loox yet: 1 photo still lives there.",
      note: null,
    });
    expect(photoCard(progress({ total: 1, waiting: 1 }), true, "PRO").title).toBe(
      "0 of 1 photo saved to your Shopify Files",
    );
    expect(photoCard(progress({ total: 1, failed: 1 }), true, "PRO").title).toBe(
      "0 of 1 photo saved. 1 couldn't be saved.",
    );
    expect(photoCard(progress({ total: 1, saved: 1 }), true, "PRO").title).toBe(
      "Your 1 photo is saved in your Shopify Files.",
    );
  });
});

describe("photoCard problems warning", () => {
  const problems = (data: Partial<PhotoProgress>) =>
    photoCard(progress({ total: 20, saved: 10, failed: 10, ...data }), true, "PRO");

  it("names Judge.me or Loox when every recoverable failure came from it", () => {
    expect(problems({ failedRecoverable: 4, sources: ["LOOX"] }).warning).toBe(
      "Don't uninstall Loox yet: 4 photos couldn't be saved and may still exist only there.",
    );
    expect(problems({ failedRecoverable: 1, sources: ["JUDGE_ME"] }).warning).toBe(
      "Don't uninstall Judge.me yet: 1 photo couldn't be saved and may still exist only there.",
    );
  });

  it("speaks of the previous app for any other review app, or a mix", () => {
    expect(problems({ failedRecoverable: 3, sources: ["STAMPED"] }).warning).toBe(
      "Don't uninstall your previous app yet: 3 photos couldn't be saved and may still exist only there.",
    );
    expect(problems({ failedRecoverable: 1, sources: ["LOOX", "JUDGE_ME"] }).warning).toBe(
      "Don't uninstall your previous app yet: 1 photo couldn't be saved and may still exist only there.",
    );
  });

  it("says where marketplace photos still exist", () => {
    expect(problems({ failedRecoverable: 5, sources: ["ALIEXPRESS"] }).warning).toBe(
      "5 photos couldn't be saved; they still exist only at their original address.",
    );
    expect(problems({ failedRecoverable: 1, sources: ["AMAZON"] }).warning).toBe(
      "1 photo couldn't be saved; it still exists only at its original address.",
    );
  });

  it("does not warn when every failed photo is gone for good", () => {
    const card = problems({ failedRecoverable: 0, sources: [] });
    expect(card.kind).toBe("problems");
    expect(card.warning).toBeNull();
  });

  it("keeps the waiting warning while photos are waiting", () => {
    const card = photoCard(
      progress({
        total: 20,
        saved: 5,
        waiting: 5,
        failed: 10,
        failedRecoverable: 4,
        sources: ["LOOX"],
      }),
      true,
      "PRO",
    );
    expect(card.warning).toBe("Don't uninstall Loox yet: 5 photos still live there.");
  });
});

describe("photoWarning", () => {
  it("names Judge.me and Loox when every unsaved photo came from one of them", () => {
    expect(photoWarning(["LOOX"], 81)).toBe(
      "Don't uninstall Loox yet: 81 photos still live there.",
    );
    expect(photoWarning(["JUDGE_ME"], 1)).toBe(
      "Don't uninstall Judge.me yet: 1 photo still lives there.",
    );
  });

  it("speaks of the previous app for any other review app, or a mix with one", () => {
    expect(photoWarning(["OTHER"], 6)).toBe(
      "Don't uninstall your previous app yet: 6 photos still live there.",
    );
    expect(photoWarning(["STAMPED"], 6)).toBe(
      "Don't uninstall your previous app yet: 6 photos still live there.",
    );
    expect(photoWarning(["LOOX", "ALIEXPRESS"], 6)).toBe(
      "Don't uninstall your previous app yet: 6 photos still live there.",
    );
    // Photos whose source was never recorded: as before.
    expect(photoWarning([], 1)).toBe(
      "Don't uninstall your previous app yet: 1 photo still lives there.",
    );
  });

  it("says nothing of uninstalling when the photos came from marketplaces only", () => {
    expect(photoWarning(["ALIEXPRESS"], 6)).toBe(
      "6 photos still live only at their original address.",
    );
    expect(photoWarning(["ALIEXPRESS"], 1)).toBe(
      "1 photo still lives only at its original address.",
    );
    expect(photoWarning(["ALIEXPRESS", "AMAZON"], 6)).toBe(
      "6 photos still live only at their original address.",
    );
  });

  it("warns only while photos are waiting", () => {
    expect(photoWarning(["LOOX"], 0)).toBeNull();
    expect(photoWarning(["ALIEXPRESS"], 0)).toBeNull();
  });
});

describe("askForFilesAccess", () => {
  afterEach(() => vi.restoreAllMocks());

  it("starts the copies once access is granted", async () => {
    const start = vi.fn(async () => {});
    const showError = vi.fn();
    await askForFilesAccess({
      request: async () => ({ result: "granted-all" }),
      start,
      showError,
    });
    expect(start).toHaveBeenCalledTimes(1);
    expect(showError).not.toHaveBeenCalled();
  });

  it("does nothing more when the merchant declines", async () => {
    const start = vi.fn(async () => {});
    const showError = vi.fn();
    await askForFilesAccess({
      request: async () => ({ result: "declined-all" }),
      start,
      showError,
    });
    expect(start).not.toHaveBeenCalled();
    expect(showError).not.toHaveBeenCalled();
  });

  it("says so when the request fails, and logs nothing of it", async () => {
    const spies = (["log", "info", "warn", "error"] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => {}),
    );
    const start = vi.fn(async () => {});
    const showError = vi.fn();

    await askForFilesAccess({
      request: async () => {
        throw new Error("https://example.com/secret-photo.jpg");
      },
      start,
      showError,
    });

    expect(showError).toHaveBeenCalledTimes(1);
    expect(showError).toHaveBeenCalledWith(
      "Couldn't ask for access to Shopify Files. Please try again in a moment.",
    );
    expect(FILES_ACCESS_ERROR).toBe(
      "Couldn't ask for access to Shopify Files. Please try again in a moment.",
    );
    expect(start).not.toHaveBeenCalled();
    expect(spies.flatMap((spy) => spy.mock.calls)).toEqual([]);
  });

  it("leaves a start that fails to the safety net, without an error", async () => {
    const showError = vi.fn();
    await askForFilesAccess({
      request: async () => ({ result: "granted-all" }),
      start: async () => {
        throw new Error("HTTP 500");
      },
      showError,
    });
    expect(showError).not.toHaveBeenCalled();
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
    const before = progress({
      total: 10,
      saved: 4,
      waiting: 6,
      sources: ["LOOX"],
    });
    expect(progressChanged(before, { ...before, sources: ["LOOX"] })).toBe(false);
    expect(progressChanged(before, { ...before, saved: 5, waiting: 5 })).toBe(true);
    expect(progressChanged(before, { ...before, failed: 1, waiting: 5 })).toBe(true);
    expect(progressChanged(before, { ...before, total: 11, waiting: 7 })).toBe(true);
  });
});
