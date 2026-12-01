import { describe, expect, it } from "vitest";
import {
  MAX_PHOTOS_PER_REVIEW,
  parsePhotoUrls,
  photoIdentity,
  thumbnailUrl,
} from "../app/utils/photo-url.server";

describe("parsePhotoUrls", () => {
  it("splits comma-separated URLs", () => {
    expect(parsePhotoUrls("https://a.com/1.jpg,https://a.com/2.jpg")).toEqual([
      "https://a.com/1.jpg",
      "https://a.com/2.jpg",
    ]);
  });

  it("keeps commas that belong to a URL", () => {
    expect(
      parsePhotoUrls("https://a.com/w_300,h_300/1.jpg, https://a.com/2.jpg"),
    ).toEqual(["https://a.com/w_300,h_300/1.jpg", "https://a.com/2.jpg"]);
  });

  it("splits on pipes and drops repeats", () => {
    expect(parsePhotoUrls("https://a.com/1.jpg | https://a.com/1.jpg")).toEqual([
      "https://a.com/1.jpg",
    ]);
  });

  it("rejects non-http(s) and unparseable values", () => {
    expect(parsePhotoUrls("ftp://a.com/1.jpg|javascript:alert(1)|not a url")).toEqual([]);
  });

  it("rejects URLs longer than 2048 characters", () => {
    expect(parsePhotoUrls("https://a.com/" + "x".repeat(2048))).toEqual([]);
  });

  it("caps the count at the default and at a given limit", () => {
    const raw = Array.from({ length: 8 }, (_, i) => `https://a.com/${i}.jpg`).join("|");
    expect(MAX_PHOTOS_PER_REVIEW).toBe(6);
    expect(parsePhotoUrls(raw)).toHaveLength(6);
    expect(parsePhotoUrls(raw, 2)).toHaveLength(2);
  });

  it("returns nothing for blank input", () => {
    expect(parsePhotoUrls("  ")).toEqual([]);
  });
});

describe("photoIdentity", () => {
  it("ignores only the v parameter", () => {
    expect(photoIdentity("https://cdn.shopify.com/a.jpg?v=1")).toBe(
      photoIdentity("https://cdn.shopify.com/a.jpg?v=2"),
    );
    expect(photoIdentity("https://a.com/a.jpg?id=1")).not.toBe(
      photoIdentity("https://a.com/a.jpg?id=2"),
    );
  });

  it("returns an unparseable value unchanged", () => {
    expect(photoIdentity("not a url")).toBe("not a url");
  });
});

describe("thumbnailUrl", () => {
  it("adds width on Shopify's CDN only", () => {
    expect(thumbnailUrl("https://cdn.shopify.com/a.jpg?v=1", 256)).toBe(
      "https://cdn.shopify.com/a.jpg?v=1&width=256",
    );
    expect(thumbnailUrl("https://a.com/a.jpg", 256)).toBe("https://a.com/a.jpg");
  });
});
