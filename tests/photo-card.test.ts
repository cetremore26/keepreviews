import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FILES_ACCESS_ERROR,
  POLL_FIRST_MS,
  POLL_MAX_MS,
  appToName,
  askForFilesAccess,
  failedLine,
  nextPollDelay,
  cardShown,
  markStale,
  milestoneText,
  nextPollIn,
  staleAfter,
  photoCard,
  photoWarning,
  progressChanged,
  queuedLine,
  shouldPoll,
  shouldStartPoll,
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

describe("appToName", () => {
  it("names Judge.me and Loox when every photo came from that one app", () => {
    expect(appToName(["LOOX"])).toBe("Loox");
    expect(appToName(["JUDGE_ME"])).toBe("Judge.me");
  });

  it("names nothing for any other app, a mix, or no known source", () => {
    expect(appToName(["OTHER"])).toBeNull();
    expect(appToName(["STAMPED"])).toBeNull();
    expect(appToName(["ALIEXPRESS"])).toBeNull();
    expect(appToName(["LOOX", "JUDGE_ME"])).toBeNull();
    expect(appToName([])).toBeNull();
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

describe("queuedLine", () => {
  it("says how many photos an import queued, if any", () => {
    expect(queuedLine(0)).toBeNull();
    expect(queuedLine(1)).toBe("1 photo was queued to be saved to your Shopify Files.");
    expect(queuedLine(12)).toBe("12 photos were queued to be saved to your Shopify Files.");
  });
});

describe("polling", () => {
  it("polls only while photos are waiting and the page is visible", () => {
    expect(shouldPoll(3, true)).toBe(true);
    expect(shouldPoll(0, true)).toBe(false);
    expect(shouldPoll(3, false)).toBe(false);
  });

  it("keeps asking until the card has its first status", () => {
    expect(shouldPoll(null, true)).toBe(true);
    expect(shouldPoll(null, false)).toBe(false);
  });

  it("starts no poll while another request is in flight", () => {
    expect(shouldStartPoll(false)).toBe(true);
    expect(shouldStartPoll(true)).toBe(false);
  });

  it("asks at once on mount and after an import, then at the polling pace", () => {
    const at = (data: Partial<Parameters<typeof nextPollIn>[0]>) =>
      nextPollIn({ waiting: 3, stale: false, visible: true, now: false, delay: 9000, ...data });

    // On mount: nothing known yet, asked for now.
    expect(at({ waiting: null, stale: true, now: true, delay: null })).toBe(0);
    // After an import, even when nothing was waiting before it.
    expect(at({ waiting: 0, stale: true, now: true })).toBe(0);
    // A first status that failed is asked for again at the polling pace.
    expect(at({ waiting: null, stale: true, delay: 4000 })).toBe(4000);
    expect(at({ waiting: null, stale: true, delay: 6000 })).toBe(6000);
    // Waiting photos are polled at the pace so far, the first one at 4 s.
    expect(at({})).toBe(9000);
    expect(at({ delay: null })).toBe(POLL_FIRST_MS);
    // A fresh answer that nothing is waiting: no more requests.
    expect(at({ waiting: 0 })).toBeNull();
    // A hidden page asks for nothing, not even what is due now.
    expect(at({ visible: false })).toBeNull();
    expect(at({ visible: false, now: true })).toBeNull();
  });

  it("keeps asking after an import whose first request failed", () => {
    // The card showed "all saved" (nothing waiting) before 3 requests went
    // out; then an import queued photos.
    const stale = markStale(null, 3, true);
    // The request sent at once fails: nothing new is shown, so the old
    // "nothing waiting" must not stop the polls.
    expect(nextPollIn({ waiting: 0, stale: stale !== null, visible: true, now: false, delay: 4000 })).toBe(4000);
    // A later one also fails: it backs off, and goes on.
    expect(nextPollIn({ waiting: 0, stale: stale !== null, visible: true, now: false, delay: 6000 })).toBe(6000);
  });

  it("keeps polling when the reload after a successful retry fails", () => {
    // "Try again" queued the failed photos again after 7 requests; the card
    // still shows the old "couldn't be saved", with nothing waiting.
    const stale = markStale(null, 7);
    expect(stale).not.toBeNull();
    expect(nextPollIn({ waiting: 0, stale: true, visible: true, now: false, delay: 4000 })).toBe(4000);
  });

  it("stays old until an answer asked for after the change is shown", () => {
    const stale = markStale(null, 3, true);
    // Requests 1 to 3 went out before the import: their answers may predate it.
    expect(staleAfter(stale, 2)).toBe(stale);
    expect(staleAfter(stale, 3)).toBe(stale);
    // Request 4 went out after it.
    expect(staleAfter(stale, 4)).toBeNull();
    expect(staleAfter(null, 1)).toBeNull();
  });

  it("keeps hiding a finished card when another change comes before a fresh answer", () => {
    const afterImport = markStale(null, 3, true);
    // The merchant then answers the permission request, after request 5.
    expect(markStale(afterImport, 5)).toEqual({ since: 5, hideFinished: true });
    expect(markStale(null, 5)).toEqual({ since: 5, hideFinished: false });
  });

  it("never shows an old finished card after an import queued photos", () => {
    const afterImport = markStale(null, 3, true);
    expect(cardShown("done", afterImport)).toBe(false);
    expect(cardShown("hidden", afterImport)).toBe(false);
    // Nor an old failure count next to the "photos were queued" banner.
    expect(cardShown("problems", afterImport)).toBe(false);
    // An old card that already says photos are waiting is still true.
    expect(cardShown("saving", afterImport)).toBe(true);
    expect(cardShown("needs-permission", afterImport)).toBe(true);
    // Old for any other reason, or fresh: shown as it is.
    expect(cardShown("done", markStale(null, 3))).toBe(true);
    expect(cardShown("done", null)).toBe(true);
    expect(cardShown("problems", markStale(null, 3))).toBe(true);
    expect(cardShown("problems", null)).toBe(true);
    expect(cardShown("hidden", null)).toBe(false);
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

describe("milestoneText", () => {
  it("has one fixed sentence per stage and none while hidden", () => {
    expect(milestoneText("needs-permission")).toBe(
      "Photos are waiting for access to your Shopify Files.",
    );
    expect(milestoneText("saving")).toBe("Saving photos to your Shopify Files.");
    expect(milestoneText("problems")).toBe("Some photos couldn't be saved.");
    expect(milestoneText("done")).toBe("All photos are saved in your Shopify Files.");
    expect(milestoneText("hidden")).toBe("");
  });

  it("does not change with the numbers, only with the stage", () => {
    const base = {
      total: 10,
      saved: 1,
      waiting: 9,
      failed: 0,
      failedRecoverable: 0,
      proOnly: 0,
      sources: [],
    } as PhotoProgress;
    const a = photoCard(base, true, "PRO");
    const b = photoCard({ ...base, saved: 5, waiting: 5 }, true, "PRO");
    expect(a.title).not.toBe(b.title);
    expect(milestoneText(a.kind)).toBe(milestoneText(b.kind));
  });
});
