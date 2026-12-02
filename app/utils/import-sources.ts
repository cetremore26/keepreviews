import type { ImportMarketplace } from "@prisma/client";

/**
 * What the dropdown offers, and what we tell the merchant once they pick it.
 *
 * `hint` is the single most useful sentence at this point in the flow: the
 * merchant is holding a file from another app and wondering whether it will
 * be rejected. For the two apps whose export format we have actually
 * verified, we name their column names back to them, which is a promise we
 * can keep. For everything else we say plainly that we try to match common
 * names and that the error will name what to rename — offering "Stamped" or
 * "Yotpo" as if they were tested would recreate the exact broken-upload
 * moment this feature exists to remove.
 *
 * Kept here rather than derived from plans.server.ts on purpose: that module
 * is server-only (it reads process.env), and this list is read by the import
 * page and by the photo card the progress route builds.
 */
const MIGRATION_OPTIONS: {
  label: string;
  value: ImportMarketplace;
  hint: string;
}[] = [
  {
    label: "Judge.me",
    value: "JUDGE_ME",
    hint: "Export your reviews from Judge.me as CSV and upload it unchanged. We read its columns as they come: title, body, rating, reviewer_name, review_date, and either product_handle or product_id.",
  },
  {
    label: "Loox",
    value: "LOOX",
    hint: "Export your reviews from Loox as CSV and upload it unchanged. We read its columns as they come: product_handle, rating, author, body, created_at and photo_url.",
  },
  {
    label: "Another review app",
    value: "OTHER",
    hint: "Stamped, Fera, Yotpo, Okendo, Ali Reviews or anything else: upload the CSV it exports. We match the column names most apps use — and if one doesn't match, the error names the exact column to rename, so nothing is lost.",
  },
];

const MARKETPLACE_OPTIONS: {
  label: string;
  value: ImportMarketplace;
  hint: string;
}[] = [
  {
    label: "AliExpress",
    value: "ALIEXPRESS",
    hint: "Use the CSV template below for marketplace reviews.",
  },
  {
    label: "Amazon",
    value: "AMAZON",
    hint: "Use the CSV template below for marketplace reviews.",
  },
  {
    label: "Etsy",
    value: "ETSY",
    hint: "Use the CSV template below for marketplace reviews.",
  },
  {
    label: "Shopee",
    value: "SHOPEE",
    hint: "Use the CSV template below for marketplace reviews.",
  },
];

// Migration first: it is the case we want a merchant to find without
// looking for it.
export const SOURCE_GROUPS = [
  { title: "Moving from another review app", options: MIGRATION_OPTIONS },
  { title: "Importing from a marketplace", options: MARKETPLACE_OPTIONS },
];

export const ALL_SOURCES = [...MIGRATION_OPTIONS, ...MARKETPLACE_OPTIONS];

export function sourceLabel(value: string): string {
  return ALL_SOURCES.find((option) => option.value === value)?.label ?? value;
}

/** Whether reviews from this source came from a marketplace rather than a
 *  review app: there is no app to uninstall, and their photos stay at the
 *  marketplace's own address. */
export function isMarketplace(value: string): boolean {
  return MARKETPLACE_OPTIONS.some((option) => option.value === value);
}
