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

  describe("size and content limits", () => {
    const prefix = "https://a.com/";
    const ascii = (bytes: number) => prefix + "a".repeat(bytes - prefix.length);
    // "é" is 2 bytes; the prefix is 14 bytes, so 2,048 is reached exactly.
    const twoByte = (bytes: number) =>
      prefix + "é".repeat((bytes - prefix.length) / 2);

    it("keeps 2,048 ASCII bytes and drops 2,049", () => {
      expect(parsePhotoUrls(ascii(2048))).toEqual([ascii(2048)]);
      expect(parsePhotoUrls(ascii(2049))).toEqual([]);
    });

    it("counts UTF-8 bytes, not characters", () => {
      expect(parsePhotoUrls(twoByte(2048))).toEqual([twoByte(2048)]);
      // 1,017 characters of 2 bytes plus the prefix is 2,048 bytes; one more
      // character is 2,050 bytes while still far under 2,048 characters.
      expect(parsePhotoUrls(twoByte(2050))).toEqual([]);
      expect(parsePhotoUrls(prefix + "写".repeat(700))).toEqual([]);
    });

    it("drops lone surrogates and keeps valid pairs", () => {
      const ok = `${prefix}ok.jpg`;
      expect(parsePhotoUrls(`${prefix}a\ud83db.jpg|${ok}`)).toEqual([ok]);
      expect(parsePhotoUrls(`${prefix}a\ude00b.jpg|${ok}`)).toEqual([ok]);
      const emoji = `${prefix}\ud83d\ude00.jpg`;
      expect(parsePhotoUrls(emoji)).toEqual([emoji]);
    });

    it("drops candidates with control characters", () => {
      for (const code of [0x00, 0x01, 0x09, 0x1f, 0x7f]) {
        const bad = `${prefix}a${String.fromCharCode(code)}b.jpg`;
        expect(parsePhotoUrls(`${bad}|${prefix}ok.jpg`)).toEqual([`${prefix}ok.jpg`]);
      }
    });
  });

  it("returns nothing for blank input", () => {
    expect(parsePhotoUrls("  ")).toEqual([]);
  });

  describe("spaces inside a URL", () => {
    it("encodes them as %20 and keeps the URL", () => {
      expect(parsePhotoUrls("https://a.com/my photo.jpg")).toEqual([
        "https://a.com/my%20photo.jpg",
      ]);
      expect(parsePhotoUrls("  https://a.com/a b.jpg  |https://a.com/c d.jpg")).toEqual([
        "https://a.com/a%20b.jpg",
        "https://a.com/c%20d.jpg",
      ]);
    });

    it("does not otherwise touch the URL", () => {
      expect(parsePhotoUrls("https://a.com/a%2Fb c.jpg?x=%41 y")).toEqual([
        "https://a.com/a%2Fb%20c.jpg?x=%41%20y",
      ]);
    });

    it("still rejects tabs and newlines", () => {
      expect(parsePhotoUrls("https://a.com/a\tb.jpg|https://a.com/a\nb.jpg")).toEqual([]);
    });

    it("applies the limits to the encoded string", () => {
      const prefix = "https://a.com/";
      // 2,048 characters raw, but each space becomes three.
      expect(parsePhotoUrls(prefix + "a" + " ".repeat(2000) + "a")).toEqual([]);
      const fits = prefix + "a" + " ".repeat(670) + "a";
      expect(parsePhotoUrls(fits)).toHaveLength(1);
      // 2,047 characters raw, 2,049 once the space is encoded.
      const tooLong = prefix + "a".repeat(2031) + " b";
      expect(parsePhotoUrls(tooLong)).toEqual([]);
    });
  });

  it("splits commas inside pipe-separated pieces too", () => {
    expect(
      parsePhotoUrls("https://a.com/1.jpg, https://a.com/2.jpg | https://a.com/3.jpg"),
    ).toEqual(["https://a.com/1.jpg", "https://a.com/2.jpg", "https://a.com/3.jpg"]);
  });

  it("keeps commas that belong to a URL when a pipe is present", () => {
    expect(
      parsePhotoUrls("https://a.com/w_300,h_300/1.jpg | https://a.com/2.jpg,https://a.com/3.jpg"),
    ).toEqual(["https://a.com/w_300,h_300/1.jpg", "https://a.com/2.jpg", "https://a.com/3.jpg"]);
  });

  it("drops variants of the same photo before applying the cap", () => {
    const variants = Array.from({ length: 6 }, (_, i) => `https://cdn.shopify.com/a.jpg?v=${i}`);
    const raw = [...variants, "https://cdn.shopify.com/b.jpg"].join("|");
    expect(parsePhotoUrls(raw)).toEqual([variants[0], "https://cdn.shopify.com/b.jpg"]);
  });

  it("treats a raw-space and an encoded URL as the same photo", () => {
    expect(
      parsePhotoUrls("https://a.com/my photo.jpg|https://a.com/my%20photo.jpg"),
    ).toEqual(["https://a.com/my%20photo.jpg"]);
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

  it("treats %20 and a raw space as the same photo, so a re-upload does not duplicate", () => {
    expect(photoIdentity("https://a.com/my photo.jpg")).toBe(
      photoIdentity("https://a.com/my%20photo.jpg"),
    );
    expect(photoIdentity("https://a.com/p.jpg?name=my photo")).toBe(
      photoIdentity("https://a.com/p.jpg?name=my%20photo"),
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
