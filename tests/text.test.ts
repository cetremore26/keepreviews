import { describe, expect, it } from "vitest";
import { cleanText } from "../app/utils/text.server";

const EMOJI = "\u{1F600}";

describe("cleanText", () => {
  it("returns empty for empty input", () => {
    expect(cleanText("")).toBe("");
    expect(cleanText("", 5)).toBe("");
  });

  it("keeps an emoji that fits entirely", () => {
    expect(cleanText("ab" + EMOJI, 4)).toBe("ab" + EMOJI);
    expect(cleanText("ab" + EMOJI)).toBe("ab" + EMOJI);
  });

  it("drops an emoji that would be split at the limit", () => {
    expect(cleanText("ab" + EMOJI, 3)).toBe("ab");
    expect(cleanText("a".repeat(4999) + EMOJI, 5000)).toBe("a".repeat(4999));
  });

  it("truncates plain text to the limit", () => {
    expect(cleanText("abcdef", 3)).toBe("abc");
    expect(cleanText("abc", 0)).toBe("");
  });

  it("removes a lone high surrogate", () => {
    expect(cleanText("a\ud83dz")).toBe("az");
    expect(cleanText("a\ud83d")).toBe("a");
  });

  it("removes a lone low surrogate", () => {
    expect(cleanText("a\ude00z")).toBe("az");
    expect(cleanText("\ude00" + EMOJI)).toBe(EMOJI);
  });

  it("removes NUL characters", () => {
    expect(cleanText("a\u0000b\u0000")).toBe("ab");
  });
});
