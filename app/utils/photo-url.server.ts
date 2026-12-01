/**
 * Photo URL rules shared by the CSV import and whatever later decides whether
 * a photo is already stored. Pure on purpose: no Prisma, no I/O, and nothing
 * here ever fetches a URL from a CSV.
 */

export const MAX_PHOTOS_PER_REVIEW = 6;
const MAX_URL_LENGTH = 2048;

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

  const parts = raw.includes("|") ? raw.split("|") : raw.split(/,(?=\s*https?:\/\/)/i);

  const urls = new Set<string>();
  for (const part of parts) {
    const candidate = part.trim();
    if (candidate.length > MAX_URL_LENGTH || !parseHttpUrl(candidate)) continue;
    urls.add(candidate);
  }

  return [...urls].slice(0, limit);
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
