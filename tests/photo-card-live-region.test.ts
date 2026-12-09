import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { PhotoSavingCard } from "../app/components/PhotoSavingCard";

// Hoisted above the import by vitest.
vi.mock("@shopify/app-bridge-react", () => ({ useAppBridge: () => ({}) }));

describe("the photo card's live region", () => {
  it("sits inside Polaris's visually hidden text, so it takes no place in the layout", () => {
    const view = renderToStaticMarkup(createElement(PhotoSavingCard, {}));

    // A status region that is a layout child of its parent would add a gap
    // to a BlockStack: only the clipped text may hold it.
    expect(view).toMatch(/^<span class="[^"]*visuallyHidden[^"]*">/);
    expect(view).toMatch(/<span role="status" aria-live="polite"><\/span><\/span>$/);
  });
});
