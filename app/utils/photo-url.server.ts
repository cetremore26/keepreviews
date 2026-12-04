/**
 * Photo URL rules shared by the CSV import and whatever later decides whether
 * a photo is already stored. Pure on purpose: no Prisma, no I/O, and nothing
 * here ever fetches a URL from a CSV.
 */

export const MAX_PHOTOS_PER_REVIEW = 6;
const MAX_URL_LENGTH = 2048;
// ReviewPhoto.sourceUrl sits in a unique index, and a Postgres btree entry
// holds at most 2,704 bytes. Characters are not bytes (a CJK character is 3),
// so the limit is applied to both: a 2,000-character URL of 3-byte characters
// would otherwise pass and make the insert, and with it the whole import
// chunk, fail on every retry.
const MAX_URL_BYTES = 2048;
// C0 controls and DEL. Postgres text cannot hold NUL at all, and none of
// these can be part of a real photo URL. Checked on the raw cell value
// because the URL parser silently strips some of them.
function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

// A lone surrogate half cannot be encoded as UTF-8, so Postgres rejects the
// value. (String.prototype.isWellFormed would do this, but the project's
// TypeScript lib stops at ES2022.)
function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      else return true;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

const COMMA_BEFORE_URL = /,(?=\s*https?:\/\/)/i;

function parseHttpUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/**
 * Splits a photo column into URLs. KeepReviews' template separates with "|";
 * Loox uses ",". A comma is only a separator when the next thing is another
 * http(s) URL, because commas are legal inside a URL (CDN transforms such as
 * "w_300,h_300") and splitting there would store half a URL.
 *
 * Anything that isn't an http(s) URL of at most 2,048 characters is dropped,
 * repeats are collapsed, and at most `limit` URLs are returned.
 */
export function parsePhotoUrls(raw: string, limit = MAX_PHOTOS_PER_REVIEW): string[] {
  if (!raw.trim()) return [];

  // A cell can mix both separators ("u1, u2 | u3"), so with a pipe each piece
  // is still split on a comma that starts another URL.
  // A literal ", http" inside a URL is split here too; accepted.
  const parts = raw.includes("|")
    ? raw.split("|").flatMap((piece) => piece.split(COMMA_BEFORE_URL))
    : raw.split(COMMA_BEFORE_URL);

  // Keyed by identity, first variant seen wins, and this happens before the
  // cap: six `?v=` variants of one photo must not crowd out a different one.
  const urls = new Map<string, string>();
  for (const part of parts) {
    const trimmed = part.trim();
    // Checked on the raw value, before encoding: a tab or newline is not a
    // space to fix but a sign the cell is not a URL.
    if (hasControlCharacter(trimmed)) continue;
    // A real CSV can hold a URL with a raw space. Encode only that, so the
    // photo is kept; the limits apply to the string that will be stored.
    const candidate = trimmed.replace(/ /g, "%20");
    if (candidate.length > MAX_URL_LENGTH) continue;
    if (Buffer.byteLength(candidate, "utf8") > MAX_URL_BYTES) continue;
    if (hasLoneSurrogate(candidate)) continue;
    if (!parseHttpUrl(candidate)) continue;
    const identity = photoIdentity(candidate);
    if (!urls.has(identity)) urls.set(identity, candidate);
  }

  return [...urls.values()].slice(0, limit);
}

/**
 * Picks, in order, up to `room` URLs whose identity is not in `known`, and
 * adds what it picks to `known`. The one place that decides "new photo, and
 * does it still fit".
 */
export function takeNewPhotoUrls(
  known: Set<string>,
  candidates: string[],
  room: number,
): string[] {
  const fresh: string[] = [];
  for (const url of candidates) {
    if (fresh.length >= room) break;
    const identity = photoIdentity(url);
    if (known.has(identity)) continue;
    known.add(identity);
    fresh.push(url);
  }
  return fresh;
}

/**
 * Key for "is this the same photo?". Shopify's CDN appends a `v` version
 * parameter that changes without the image changing, so it is the only thing
 * ignored; any other query parameter can select a different image. A value
 * that can't be parsed is returned as is.
 */
export function photoIdentity(url: string): string {
  const parsed = parseHttpUrl(url);
  if (!parsed) return url;

  parsed.searchParams.delete("v");
  return parsed.toString();
}

/** Asks Shopify's CDN for a resized copy. Other hosts don't understand
 *  `width`, so their URLs are left untouched. */
export function thumbnailUrl(url: string, width: number): string {
  const parsed = parseHttpUrl(url);
  if (!parsed || parsed.hostname !== "cdn.shopify.com") return url;

  parsed.searchParams.set("width", String(width));
  return parsed.toString();
}
