import { useCallback, useEffect, useRef, useState } from "react";
import { useRevalidator } from "@remix-run/react";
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

import type { PhotoFailure, PhotoStatus } from "../services/photo-status.server";
import {
  askForFilesAccess,
  failedLine,
  nextPollDelay,
  progressChanged,
  shouldPoll,
} from "../utils/photo-card";

const PROGRESS_URL = "/app/reviews/import/photos";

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
 * The imported photos' card on the import page. `initial` comes from the
 * page's loader, so the card is right on first paint and after every
 * revalidation; while photos are waiting and the page is visible, the card
 * polls for the rest.
 */
export function PhotoSavingCard({ initial }: { initial: PhotoStatus }) {
  const shopify = useAppBridge();
  const revalidator = useRevalidator();

  const [status, setStatus] = useState(initial);
  const [visible, setVisible] = useState(true);
  const [failures, setFailures] = useState<PhotoFailure[] | null>(null);
  const [busy, setBusy] = useState<"allow" | "retry" | "why" | null>(null);
  // Bumped after every answer, failed ones included, to schedule the next poll.
  const [round, setRound] = useState(0);

  const current = useRef(initial);
  const delay = useRef<number | null>(null);

  /** Takes a newer status (null when a request failed) and sets the pace of
   *  the next poll from whether anything moved. */
  const adopt = useCallback((next: PhotoStatus | null) => {
    const before = current.current;
    const changed =
      next !== null &&
      (progressChanged(before.progress, next.progress) || before.card.kind !== next.card.kind);
    delay.current = nextPollDelay(delay.current, changed);
    if (next) {
      current.current = next;
      setStatus(next);
    }
    setRound((value) => value + 1);
  }, []);

  // An import or a revalidation gives the page newer data.
  useEffect(() => {
    if (initial !== current.current) adopt(initial);
  }, [initial, adopt]);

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

  useEffect(() => {
    if (!shouldPoll(status.progress.waiting, visible)) return;
    if (delay.current === null) delay.current = nextPollDelay(null, false);
    // An answer that arrives after this effect is replaced is dropped, so
    // there is never more than one chain of polls.
    let live = true;
    const timer = window.setTimeout(() => {
      fetchStatus().then(
        (next) => live && adopt(next),
        () => live && adopt(null),
      );
    }, delay.current);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [status.progress.waiting, visible, round, adopt]);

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
      revalidator.revalidate();
    }
  };

  const retry = async () => {
    setBusy("retry");
    try {
      await postIntent("retry");
      setFailures(null);
      adopt(await fetchStatus());
    } catch {
      shopify.toast.show("Couldn't try again. Please retry in a moment.", { isError: true });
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
      const next = await fetchStatus(true);
      setFailures(next.failures ?? []);
      adopt(next);
    } catch {
      shopify.toast.show("Couldn't load the reasons. Please retry in a moment.", {
        isError: true,
      });
    } finally {
      setBusy(null);
    }
  };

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
        <Text as="p">{card.title}</Text>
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
        {failures && failures.length > 0 && (
          <DataTable
            columnContentTypes={["text", "text", "text"]}
            headings={["Review by", "Product", "Why"]}
            rows={failures.map((failure) => [
              failure.author,
              failure.productTitle ?? "—",
              failure.reason,
            ])}
            footerContent={
              failures.length >= 200 ? "Showing the 200 most recent." : undefined
            }
          />
        )}
        {failures && failures.length === 0 && (
          <Text as="p" tone="subdued">
            No photos are failing right now.
          </Text>
        )}
      </BlockStack>
    </Card>
  );
}
