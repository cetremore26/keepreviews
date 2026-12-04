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
  failedLine,
  nextPollDelay,
  nextPollIn,
  progressChanged,
  shouldStartPoll,
} from "../utils/photo-card";

const PROGRESS_URL = "/app/reviews/import/photos";

const RETRY_ERROR = "Couldn't retry the photos. Please try again in a moment.";

// Plain fetch rather than a Remix fetcher: a fetcher whose request fails
// takes the whole page to the error boundary, and a poll that fails should
// only be tried again. App Bridge adds the session token, as it does for the
// template download.
async function fetchStatus(failures = false): Promise<PhotoStatus> {
  const response = await fetch(failures ? `${PROGRESS_URL}?failures=1` : PROGRESS_URL);
  if (!response.ok) throw new Error(`Photo progress request failed (HTTP ${response.status})`);
  return response.json();
}

async function postIntent(intent: "retry" | "start"): Promise<void> {
  const response = await fetch(PROGRESS_URL, {
    method: "POST",
    body: new URLSearchParams({ intent }),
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
 */
export function PhotoSavingCard({ imported }: { imported?: unknown }) {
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

  const request = useCallback(async (failures = false) => {
    const order = ++sent.current;
    inFlight.current += 1;
    try {
      return { order, status: await fetchStatus(failures) };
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
      }
      setRound((value) => value + 1);
    },
    [],
  );

  const askAtOnce = useCallback(() => {
    askNow.current = true;
    setRound((value) => value + 1);
  }, []);

  // An import may have queued photos the card does not know of yet.
  useEffect(() => {
    if (imported) askAtOnce();
  }, [imported, askAtOnce]);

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
    const wait = nextPollIn({ waiting, visible, now: askNow.current, delay: delay.current });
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
  }, [waiting, visible, round, request, adopt]);

  const allow = async () => {
    setBusy("allow");
    try {
      // Asked every time, even if scopes.query() says it is granted: on
      // development stores it reports optional scopes as granted when they
      // are not. Declined or failed, the card stays as it was, button
      // included.
      await askForFilesAccess({
        request: () => shopify.scopes.request(["write_files"]),
        start: () => postIntent("start"),
        showError: (message) => shopify.toast.show(message, { isError: true }),
      });
    } finally {
      setBusy(null);
      askAtOnce();
    }
  };

  const retry = async () => {
    setBusy("retry");
    try {
      try {
        await postIntent("retry");
      } catch {
        shopify.toast.show(RETRY_ERROR, { isError: true });
        return;
      }
      setFailures(null);
      // The photos are queued again: a failed reload is only a failed poll.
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
      shopify.toast.show("Couldn't load the reasons. Please retry in a moment.", {
        isError: true,
      });
    } finally {
      setBusy(null);
    }
  };

  if (!status) return null;
  const { card, progress } = status;
  if (card.kind === "hidden") return null;

  const percent = progress.total > 0 ? Math.floor((progress.saved / progress.total) * 100) : 0;
  // The problems title already says how many failed.
  const failedText = card.kind === "problems" ? null : failedLine(progress.failed);

  return (
    <Card>
      <BlockStack gap="300">
        <Text as="h2" variant="headingMd">
          Review photos
        </Text>
        <div id={titleId} role="status" aria-live="polite">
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
  );
}
