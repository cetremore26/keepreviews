import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

// reviews.js is a plain browser IIFE with no build step, so the test runs the
// real file against a minimal hand-written DOM instead of importing it.
const source = readFileSync(
  new URL("../extensions/product-reviews/assets/reviews.js", import.meta.url),
  "utf8",
);

type Listener = { type: string; handler: (event: unknown) => void; capture: boolean };

function fakeImage(className: string) {
  return {
    classList: { contains: (name: string) => className.split(" ").includes(name) },
    style: {} as Record<string, string>,
    parentNode: null as unknown,
  };
}

function loadWidget() {
  const listeners: Listener[] = [];
  const container = {
    getAttribute: (name: string) => (name === "data-product-id" ? "42" : null),
    addEventListener: (type: string, handler: (event: unknown) => void, options?: unknown) => {
      const capture = options === true || (typeof options === "object" && options !== null && (options as { capture?: boolean }).capture === true);
      listeners.push({ type, handler, capture });
    },
    classList: { add: () => {} },
    style: { setProperty: () => {} },
    innerHTML: "",
    appendChild: () => {},
  };
  runInNewContext(source, {
    document: {
      readyState: "complete",
      querySelectorAll: () => [container],
      createElement: () => ({ style: {} }),
      getElementById: () => null,
    },
    window: { location: { search: "" } },
    // Never resolves: the test only cares about the listener, not the render.
    fetch: () => new Promise(() => {}),
  });
  return listeners;
}

function errorListener() {
  const found = loadWidget().filter((l) => l.type === "error");
  expect(found).toHaveLength(1);
  // error events do not bubble, so only a capture listener sees them.
  expect(found[0].capture).toBe(true);
  return found[0].handler;
}

describe("widget broken photos", () => {
  it("hides a photo whose image fails to load", () => {
    const onError = errorListener();
    const photo = fakeImage("keepreviews-photo");
    onError({ target: photo });
    expect(photo.style).toMatchObject({ display: "none" });
  });

  it("leaves other elements alone", () => {
    const onError = errorListener();
    const other = fakeImage("something-else");
    onError({ target: other });
    expect(other.style.display).toBeUndefined();
  });

  it("hides the photos row once every photo in it failed", () => {
    const onError = errorListener();
    const a = fakeImage("keepreviews-photo");
    const b = fakeImage("keepreviews-photo");
    const row = {
      style: {} as Record<string, string>,
      querySelectorAll: () => [a, b],
    };
    a.parentNode = row;
    b.parentNode = row;
    onError({ target: a });
    expect(row.style.display).toBeUndefined();
    onError({ target: b });
    expect(row.style).toMatchObject({ display: "none" });
  });
});
