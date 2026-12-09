import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useAppBridge } from "@shopify/app-bridge-react";
import {
  Banner,
  BlockStack,
  Button,
  Card,
  DataTable,
  InlineStack,
  ProgressBar,
  Text,
} from "@shopify/polaris";

import type { PhotoStatus } from "../services/photo-status.server";
import {
  askForFilesAccess,
  cardShown,
  failedLine,
  markStale,
  milestoneText,
  nextPollDelay,
  nextPollIn,
  progressChanged,
  shouldStartPoll,
  staleAfter,
  type Staleness,
} from "../utils/photo-card";

const PROGRESS_URL = "/app/reviews/import/photos";

const RETRY_ERROR = "Couldn't retry the photos. Please try again in a moment.";

// Plain fetch rather than a Remix fetcher: a fetcher whose request fails
// takes the whole page to the error boundary, and a poll that fails should
// only be tried again. App Bridge adds the session token, as it does for the
// template download. `signal` ends the request when the card goes away.
async function fetchStatus(failures: boolean, signal?: AbortSignal): Promise<PhotoStatus> {
  const response = await fetch(failures ? `${PROGRESS_URL}?failures=1` : PROGRESS_URL, {
    signal,
  });
  if (!response.ok) throw new Error(`Photo progress request failed (HTTP ${response.status})`);
  return response.json();
}

async function postIntent(intent: "retry" | "start", signal?: AbortSignal): Promise<void> {
  const response = await fetch(PROGRESS_URL, {
    method: "POST",
    body: new URLSearchParams({ intent }),
    signal,
  });
  if (!response.ok) throw new Error(`Photo ${intent} request failed (HTTP ${response.status})`);
}

/**
 * The imported photos' card on the import page. The page's loader does not
 * count the photos, so the card asks the progress route for its status as
 * soon as it is mounted, and shows nothing until it has it: never a wrong
 * state, such as "all saved" while photos wait. While photos are waiting and
 * the page is visible, it polls for the rest, one request at a time.
 * `imported` changes with every import, and the card then asks again at once.
 *
 * After an import, the permission request or a retry, what the card shows is
 * old (see Staleness): it keeps asking until a newer answer arrives, and
 * after an import that queued photos it shows no old "all saved" meanwhile.
 */
export function PhotoSavingCard({ imported }: { imported?: { photosQueued: number } }) {
  const shopify = useAppBridge();
  const titleId = useId();
  const tableId = useId();

  const [status, setStatus] = useState<PhotoStatus | null>(null);
  const [visible, setVisible] = useState(true);
  const [failures, setFailures] = useState<NonNullable<PhotoStatus["failures"]> | null>(null);
  const [busy, setBusy] = useState<"allow" | "retry" | "why" | null>(null);
  // Bumped after every answer, failed ones included, and whenever the card
  // should ask at once, to schedule the next request.
  const [round, setRound] = useState(0);
  // Old until the first answer; kept in a ref too for the callbacks.
  const [stale, setStaleState] = useState<Staleness>(() => markStale(null, 0));
  const staleRef = useRef(stale);

  const current = useRef<PhotoStatus | null>(null);
  const delay = useRef<number | null>(null);
  /** Ask at once, rather than at the polling pace: on mount, after an import
   *  and after the merchant answers the permission request. */
  const askNow = useRef(true);
  /** Status requests under way. A poll waits for them. */
  const inFlight = useRef(0);
  /** Requests are numbered as they go out, so an answer older than the one
   *  on show (a poll overtaken by "Try again") is not shown over it. */
  const sent = useRef(0);
  const shown = useRef(0);
  /** Aborted when the card is unmounted: its requests end, and no toast
   *  shows on the page the merchant went to. */
  const life = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    life.current = controller;
    return () => controller.abort();
  }, []);
  const gone = () => life.current?.signal.aborted ?? false;
  const toastError = (message: string) => {
    if (!gone()) shopify.toast.show(message, { isError: true });
  };

  const setStale = useCallback((next: Staleness) => {
    if (next === staleRef.current) return;
    staleRef.current = next;
    setStaleState(next);
  }, []);

  /** What is shown is old from here on: only an answer to a request sent
   *  after this call is fresh. */
  const markOld = useCallback(
    (hideFinished = false) => setStale(markStale(staleRef.current, sent.current, hideFinished)),
    [setStale],
  );

  const request = useCallback(async (failures = false) => {
    const order = ++sent.current;
    inFlight.current += 1;
    try {
      return { order, status: await fetchStatus(failures, life.current?.signal) };
    } finally {
      inFlight.current -= 1;
    }
  }, []);

  /** Takes an answer (null when the request failed) and sets the pace of the
   *  next poll from whether anything moved. */
  const adopt = useCallback(
    (answer: { order: number; status: PhotoStatus } | null) => {
      if (answer && answer.order < shown.current) {
        setRound((value) => value + 1);
        return;
      }
      const before = current.current;
      const next = answer?.status ?? null;
      const changed =
        next !== null &&
        (before === null ||
          progressChanged(before.progress, next.progress) ||
          before.card.kind !== next.card.kind);
      delay.current = nextPollDelay(delay.current, changed);
      if (answer) {
        shown.current = answer.order;
        current.current = answer.status;
        setStatus(answer.status);
        setStale(staleAfter(staleRef.current, answer.order));
      }
      setRound((value) => value + 1);
    },
    [setStale],
  );

  const askAtOnce = useCallback(() => {
    askNow.current = true;
    setRound((value) => value + 1);
  }, []);

  // An import may have queued photos the card does not know of yet.
  useEffect(() => {
    if (!imported) return;
    markOld(imported.photosQueued > 0);
    askAtOnce();
  }, [imported, markOld, askAtOnce]);

  useEffect(() => {
    const update = () => {
      const isVisible = document.visibilityState === "visible";
      // Back at the first pace when the merchant comes back to the page.
      if (isVisible) delay.current = null;
      setVisible(isVisible);
    };
    update();
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);

  const waiting = status ? status.progress.waiting : null;
  useEffect(() => {
    const wait = nextPollIn({
      waiting,
      stale: stale !== null,
      visible,
      now: askNow.current,
      delay: delay.current,
    });
    if (wait === null) return;
    // There is only ever this one timer: every answer bumps the round, which
    // replaces it.
    const timer = window.setTimeout(() => {
      // One request at a time: the answer in flight schedules the next.
      if (!shouldStartPoll(inFlight.current > 0)) return;
      askNow.current = false;
      request().then(adopt, () => adopt(null));
    }, wait);
    return () => window.clearTimeout(timer);
  }, [waiting, stale, visible, round, request, adopt]);

  const allow = async () => {
    setBusy("allow");
    try {
      // Asked every time, even if scopes.query() says it is granted: on
      // development stores it reports optional scopes as granted when they
      // are not. Declined or failed, the card stays as it was, button
      // included.
      await askForFilesAccess({
        request: () => shopify.scopes.request(["write_files"]),
        start: () => postIntent("start", life.current?.signal),
        showError: toastError,
      });
    } finally {
      setBusy(null);
      markOld();
      askAtOnce();
    }
  };

  const retry = async () => {
    setBusy("retry");
    try {
      try {
        await postIntent("retry", life.current?.signal);
      } catch {
        toastError(RETRY_ERROR);
        return;
      }
      setFailures(null);
      // The photos are queued again: what is shown is old until the reload
      // is, and a failed reload is only a failed poll, so the polls go on.
      markOld();
      adopt(await request().catch(() => null));
    } finally {
      setBusy(null);
    }
  };

  const toggleFailures = async () => {
    if (failures) {
      setFailures(null);
      return;
    }
    setBusy("why");
    try {
      const answer = await request(true);
      setFailures(answer.status.failures ?? { rows: [], more: false });
      adopt(answer);
    } catch {
      // Also schedules the poll that may have waited for this request.
      adopt(null);
      toastError("Couldn't load the reasons. Please retry in a moment.");
    } finally {
      setBusy(null);
    }
  };

  // Mounted from the first render, empty until the first status, so a screen
  // reader has a region to watch. It says only the stage, and a card that is
  // not shown says nothing.
  const shownCard = status !== null && cardShown(status.card.kind, stale);
  const liveRegion = (
    // Inside the hidden text, so it takes no place (and no BlockStack gap) in
    // the layout; Polaris hides it with a clip, so it is still announced.
    <Text as="span" visuallyHidden>
      <span role="status" aria-live="polite">
        {status && shownCard ? milestoneText(status.card.kind) : ""}
      </span>
    </Text>
  );
  if (!status || !shownCard) return liveRegion;
  const { card, progress } = status;

  const percent = progress.total > 0 ? Math.floor((progress.saved / progress.total) * 100) : 0;
  // The problems title already says how many failed.
  const failedText = card.kind === "problems" ? null : failedLine(progress.failed);

  return (
    <>
      {liveRegion}
      <Card>
        <BlockStack gap="300">
          <Text as="h2" variant="headingMd">
            Review photos
          </Text>
          <div id={titleId}>
            <Text as="p">{card.title}</Text>
          </div>
          {card.note && (
            <Text as="p" tone="subdued">
              {card.note}
            </Text>
          )}
          {card.kind !== "needs-permission" && (
            <ProgressBar
              progress={percent}
              size="small"
              tone={card.kind === "done" ? "success" : "highlight"}
              ariaLabelledBy={titleId}
            />
          )}
          {card.warning && <Banner tone="warning">{card.warning}</Banner>}
          {card.kind === "needs-permission" && (
            <div>
              <Button
                variant="primary"
                loading={busy === "allow"}
                disabled={busy !== null && busy !== "allow"}
                onClick={allow}
              >
                Allow access to Shopify Files
              </Button>
            </div>
          )}
          {progress.failed > 0 && (
            <InlineStack gap="300" blockAlign="center">
              {failedText && <Text as="p">{failedText}</Text>}
              <Button
                variant="plain"
                loading={busy === "why"}
                disabled={busy !== null && busy !== "why"}
                onClick={toggleFailures}
                ariaExpanded={failures !== null}
                ariaControls={tableId}
              >
                {failures ? "Hide reasons" : "See why"}
              </Button>
              <Button
                loading={busy === "retry"}
                disabled={busy !== null && busy !== "retry"}
                onClick={retry}
              >
                Try again
              </Button>
            </InlineStack>
          )}
          <div id={tableId}>
            {failures && failures.rows.length > 0 && (
              <DataTable
                columnContentTypes={["text", "text", "text"]}
                headings={["Review by", "Product", "Why"]}
                rows={failures.rows.map((failure) => [
                  failure.author,
                  failure.productTitle ?? "—",
                  failure.reason,
                ])}
                footerContent={
                  failures.more ? "Showing the 200 most recent." : undefined
                }
              />
            )}
            {failures && failures.rows.length === 0 && (
              <Text as="p" tone="subdued">
                No photos are failing right now.
              </Text>
            )}
          </div>
        </BlockStack>
      </Card>
    </>
  );
}
