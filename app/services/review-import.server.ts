import Papa from "papaparse";
import type { ImportMarketplace } from "@prisma/client";

import db from "../db.server";
import { getPlan, type PlanId } from "../config/plans.server";
import { MAX_BODY_LENGTH, MAX_NAME_LENGTH } from "./reviews.server";
import { cleanText } from "../utils/text.server";
import { logAudit } from "../utils/audit-log.server";
import { describeFailure } from "../utils/safe-log.server";
import { normalizeProductId, toProductGid } from "../utils/product-id.server";
import { MAX_PHOTOS_PER_REVIEW, photoIdentity, takeNewPhotoUrls } from "../utils/photo-url.server";
import {
  composeBody,
  computeDedupeKey,
  describeMissingColumns,
  mapCsvHeaders,
  normalizeRating,
  parseOptionalDate,
  parsePhotoUrls,
  CSV_TEMPLATE_COLUMNS,
  type HeaderMap,
} from "./review-import-format.server";

export { CSV_TEMPLATE_COLUMNS };

/**
 * CSV-based review import. Deliberately NOT scraping: AliExpress/Amazon/Etsy
 * either forbid it in their terms of use or have no public reviews API, and
 * the market research behind this feature (mineria_willingness_to_pay.md)
 * found that scraping-based importers are exactly what breaks, loses rows,
 * or duplicates reviews for merchants. A CSV the merchant supplies (however
 * they got it) can't break that way, and never puts KeepReviews in the
 * business of scraping a site that prohibits it.
 *
 * Two jobs share this path. Pulling in marketplace reviews for a dropshipped
 * catalog is the one it was built for; carrying a merchant's own reviews out
 * of Judge.me or Loox is the one that acquires customers, and it is the
 * reason the column names are read through an alias map
 * (review-import-format.server.ts) instead of demanded verbatim.
 *
 * Gating (which sources a plan may import from, and how many imported
 * reviews it may store) is enforced here, not just in the UI — same rule as
 * every other plan-gated action in this app.
 */

// Rows insert in chunks inside one transaction each, instead of one
// transaction per row, so the per-row database cost that used to set this
// limit is gone. The old limit was 300, which meant a merchant with three
// years of reviews had to split them across ten files at the exact moment
// they were deciding whether to switch apps.
//
// 3000 is measured, not guessed: a 3000-row file of realistic review text
// is 0.52MB (against the route's 2MB body limit), resolves its products in
// ONE Admin API call, and imports in ~1.9s against a local Postgres —
// 0.6ms/row. Against a remote database the cost is ~30 chunk transactions
// of a few round trips each, so network latency multiplies a small constant
// rather than the row count; a 30ms-latency database puts this in the
// seconds, far inside any platform request timeout.
//
// This is also why there is no background queue yet: an import that takes
// seconds does not need one, and building a worker for demand that doesn't
// exist yet is the thing to avoid. If a real file ever does time out, the
// import is idempotent — the dedupe key means re-uploading the same file
// resumes instead of duplicating — so the failure mode is recoverable by
// the merchant without support.
const MAX_ROWS_PER_FILE = 3000;
// One INSERT per chunk. Small enough that a chunk's transaction stays well
// under Prisma's interactive-transaction timeout even on a cold remote
// database, large enough that 1000 rows cost 10 round trips, not 1000.
const INSERT_CHUNK_SIZE = 100;
const PRODUCT_LOOKUP_BATCH_SIZE = 50;
const MAX_ERROR_SUMMARY_ROWS = 200;

export class ReviewImportValidationError extends Error {}

interface ParsedRow {
  rowNumber: number; // 1-based, header excluded — matches what a merchant sees in a spreadsheet minus the header row
  productHandle: string;
  productId: string;
  rating: string;
  authorName: string;
  reviewText: string;
  reviewTitle: string;
  reviewDate: string;
  sourceReviewUrl: string;
  photoUrls: string;
}

interface RowError {
  rowNumber: number;
  reason: string;
}

export interface ImportResult {
  batchId: string;
  totalRows: number;
  importedCount: number;
  skippedDuplicateCount: number;
  /** Photo rows actually inserted, across the whole import. */
  photosQueued: number;
  errorCount: number;
  errors: RowError[]; // capped, see MAX_ERROR_SUMMARY_ROWS
}

export interface CsvParseResult {
  rows: ParsedRow[];
  /** Rows Papaparse flagged as structurally malformed (wrong field count,
   *  bad quoting, etc.) — excluded from `rows` and reported as per-row
   *  errors by the caller instead of being processed with mangled data. */
  rowErrors: RowError[];
}

/** Reads a cell through the header map: the merchant's file may call this
 *  column anything we recognise, and `undefined` means their file simply
 *  doesn't have it. */
function cell(row: Record<string, string>, map: HeaderMap, field: keyof HeaderMap): string {
  const header = map[field];
  if (!header) return "";
  return (row[header] ?? "").trim();
}

/** Parses and structurally validates a CSV's shape. Does not yet validate
 *  per-row business rules (rating range, product existence) — that happens
 *  row-by-row in importReviewsFromCsv so one bad row never aborts the rest.
 *  A malformed individual row (Papaparse reports these with a `row` index)
 *  is likewise isolated to that row via `rowErrors`, not treated as a
 *  whole-file failure — only errors with no row index (a genuinely
 *  unparseable file) abort the whole CSV. */
export function parseReviewCsv(fileText: string): CsvParseResult {
  const parsed = Papa.parse<Record<string, string>>(fileText, {
    header: true,
    skipEmptyLines: true,
    transformHeader: (h) => h.trim().toLowerCase(),
  });

  const fatalErrors = parsed.errors.filter((e) => typeof e.row !== "number");
  if (fatalErrors.length > 0) {
    throw new ReviewImportValidationError(
      `CSV could not be parsed: ${fatalErrors[0].message}`,
    );
  }

  const headerMap = mapCsvHeaders(parsed.meta.fields ?? []);
  const missingMessage = describeMissingColumns(headerMap);
  if (missingMessage) {
    throw new ReviewImportValidationError(missingMessage);
  }

  if (parsed.data.length === 0) {
    throw new ReviewImportValidationError("CSV has no data rows.");
  }
  if (parsed.data.length > MAX_ROWS_PER_FILE) {
    throw new ReviewImportValidationError(
      `CSV has ${parsed.data.length} rows; the limit per upload is ${MAX_ROWS_PER_FILE}. Split it into multiple files — nothing is lost, the second file picks up where the first stopped.`,
    );
  }

  // Papaparse's row index is 0-based counting only data rows (header
  // excluded) — same convention as rowNumber below, so no off-by-one
  // adjustment is needed to match them up.
  const malformedRowNumbers = new Set(
    parsed.errors.map((e) => (e.row as number) + 1),
  );

  const allRows: ParsedRow[] = parsed.data.map((row, index) => ({
    rowNumber: index + 1,
    productHandle: cell(row, headerMap, "product_handle"),
    productId: cell(row, headerMap, "product_id"),
    rating: cell(row, headerMap, "rating"),
    authorName: cell(row, headerMap, "author_name"),
    reviewText: cell(row, headerMap, "review_text"),
    reviewTitle: cell(row, headerMap, "review_title"),
    reviewDate: cell(row, headerMap, "review_date"),
    sourceReviewUrl: cell(row, headerMap, "source_review_url"),
    photoUrls: cell(row, headerMap, "photo_urls"),
  }));

  return {
    rows: allRows.filter((r) => !malformedRowNumbers.has(r.rowNumber)),
    rowErrors: [...malformedRowNumbers].map((rowNumber) => ({
      rowNumber,
      reason: "Malformed row (wrong number of fields or bad quoting) — skipped.",
    })),
  };
}

// Real Shopify product handles are lowercase alphanumeric segments joined by
// single hyphens. Anything outside that shape can't be a real handle, and —
// more importantly — could otherwise get pasted into the Admin Search DSL
// query string below unescaped-in-spirit (e.g. embedded quotes or `OR`/`:`)
// and break parsing for the *entire* chunk it's batched into, not just its
// own row. Filtering these out up front keeps one malformed CSV value from
// corrupting product resolution for the ~50 unrelated handles sharing its
// chunk.
const VALID_HANDLE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

interface ResolvedProduct {
  /** Canonical numeric id (see normalizeProductId), never the Admin API's
   *  GID: this is what ends up in Review.productId, and the storefront
   *  widget looks reviews up by the number. Both resolvers below normalize
   *  before returning, so nothing downstream can store a GID. */
  id: string;
  title: string | null;
}

/** What a product lookup learned. `failed` holds the keys whose Admin API
 *  call did not succeed, so the caller can tell "Shopify says this product
 *  doesn't exist" (a problem in the merchant's file) apart from "we never
 *  got an answer" (throttling, an outage, a request refused by the app's IP
 *  allowlist). Reporting the second as "product not found" would send the
 *  merchant hunting for a mistake their file doesn't have. */
interface ProductLookup {
  resolved: Map<string, ResolvedProduct>;
  failed: Set<string>;
}

/** Reads a GraphQL response body, throwing when it carries no data. A
 *  top-level `errors` array with null data is a failed call even though the
 *  HTTP request itself succeeded. */
async function readGraphqlData(response: Response): Promise<any> {
  const body = await response.json();
  if (!body?.data) {
    const message = body?.errors?.[0]?.message ?? "response had no data";
    throw new Error(`Admin API query failed: ${message}`);
  }
  return body.data;
}

/** Resolves the unique product handles referenced by the CSV in batches of
 *  PRODUCT_LOOKUP_BATCH_SIZE, so a 1000-row file with 40 distinct products
 *  costs ~1 Admin API call, not up to 1000. A chunk whose Admin API call
 *  fails is caught rather than thrown: its handles land in `failed`, and the
 *  caller reports those rows as a lookup failure. One bad call costs some
 *  rows, never the whole import. */
async function resolveProductHandles(
  admin: { graphql: (query: string, opts?: { variables?: Record<string, unknown> }) => Promise<Response> },
  handles: string[],
): Promise<ProductLookup> {
  const uniqueHandles = [
    ...new Set(handles.filter((h) => VALID_HANDLE.test(h))),
  ];
  const resolved = new Map<string, ResolvedProduct>();
  const failed = new Set<string>();

  for (let i = 0; i < uniqueHandles.length; i += PRODUCT_LOOKUP_BATCH_SIZE) {
    const chunk = uniqueHandles.slice(i, i + PRODUCT_LOOKUP_BATCH_SIZE);
    const queryString = chunk.map((h) => `handle:'${h}'`).join(" OR ");

    try {
      const response = await admin.graphql(
        `#graphql
        query ProductsByHandle($query: String!, $first: Int!) {
          products(first: $first, query: $query) {
            nodes {
              id
              handle
              title
            }
          }
        }`,
        { variables: { query: queryString, first: chunk.length } },
      );
      const data = await readGraphqlData(response);
      for (const node of data.products?.nodes ?? []) {
        const productId = normalizeProductId(node?.id);
        if (node?.handle && productId) {
          resolved.set(node.handle, { id: productId, title: node.title ?? null });
        }
      }
    } catch (error) {
      console.error(
        `Product handle lookup failed for a chunk of ${chunk.length} handles: ${describeFailure(error)}`,
      );
      for (const handle of chunk) failed.add(handle);
    }
  }

  return { resolved, failed };
}

/** Same idea for files that identify products by id instead of handle —
 *  Judge.me can export one without the other. The CSV carries the legacy
 *  numeric id (or a GID), which has to become a GID before the Admin API
 *  will take it; normalizeProductId has already proved the value is nothing
 *  but digits, so nothing unvalidated reaches toProductGid.
 *
 *  Keyed by the canonical numeric id, so the caller can look a row's value
 *  straight up once it has normalized it the same way.
 *
 *  This assumes the file's product id column holds a SHOPIFY product id.
 *  Judge.me's documented import format accepts one, but we have not
 *  verified against a real export that its exports emit Shopify's id rather
 *  than an internal one. A wrong id resolves to nothing and the row reports
 *  "product not found", which is why this is safe to ship ahead of that
 *  check: it degrades to a row error, never to a review landing on the
 *  wrong product. */
async function resolveProductsByLegacyId(
  admin: { graphql: (query: string, opts?: { variables?: Record<string, unknown> }) => Promise<Response> },
  legacyIds: string[],
): Promise<ProductLookup> {
  const uniqueIds = [...new Set(legacyIds)];
  const resolved = new Map<string, ResolvedProduct>();
  const failed = new Set<string>();

  for (let i = 0; i < uniqueIds.length; i += PRODUCT_LOOKUP_BATCH_SIZE) {
    const chunk = uniqueIds.slice(i, i + PRODUCT_LOOKUP_BATCH_SIZE);
    const gids = chunk.map(toProductGid);

    try {
      const response = await admin.graphql(
        `#graphql
        query ProductsByIds($ids: [ID!]!) {
          nodes(ids: $ids) {
            ... on Product {
              id
              title
            }
          }
        }`,
        { variables: { ids: gids } },
      );
      const data = await readGraphqlData(response);
      for (const node of data.nodes ?? []) {
        // nodes() returns null in-place for ids that don't exist or aren't
        // products, so a bad id in the file resolves to nothing and its row
        // reports "product not found" — it can never land on another row's
        // product.
        const productId = normalizeProductId(node?.id);
        if (productId) {
          resolved.set(productId, { id: productId, title: node.title ?? null });
        }
      }
    } catch (error) {
      console.error(
        `Product id lookup failed for a chunk of ${chunk.length} ids: ${describeFailure(error)}`,
      );
      for (const id of chunk) failed.add(id);
    }
  }

  return { resolved, failed };
}

/** A row that passed validation and is ready to insert. */
interface PreparedRow {
  rowNumber: number;
  dedupeKey: string;
  productId: string;
  productTitle: string | null;
  rating: number;
  authorName: string;
  body: string;
  sourceCreatedAt: Date | null;
  sourceReviewUrl: string | null;
  photoUrls: string[];
}

// A repeated row's photos are merged into the first one, but not capped at
// MAX_PHOTOS_PER_REVIEW there: photos already stored for the review count
// first, so a recoverable photo may still fit after the stored ones are
// skipped. The merge is bounded anyway, because a file repeating one review
// thousands of times would otherwise make the chunk's data grow without
// limit; 4x the cap of distinct photos is more than any real review needs.
const MAX_MERGED_PHOTOS = 4 * MAX_PHOTOS_PER_REVIEW;

/** `existing` first, then whatever `extra` adds that is not the same photo. */
function mergePhotoUrls(existing: string[], extra: string[]): string[] {
  const known = new Set(existing.map(photoIdentity));
  return [
    ...existing,
    ...takeNewPhotoUrls(known, extra, MAX_MERGED_PHOTOS - existing.length),
  ];
}

export async function importReviewsFromCsv(params: {
  shopId: string;
  planId: PlanId;
  marketplace: ImportMarketplace;
  fileText: string;
  filename: string;
  actor: string;
  admin: { graphql: (query: string, opts?: { variables?: Record<string, unknown> }) => Promise<Response> };
}): Promise<ImportResult> {
  const plan = getPlan(params.planId);

  if (!plan.features.importMarketplaces.includes(params.marketplace)) {
    throw new ReviewImportValidationError(
      `Your plan does not allow importing from ${params.marketplace}. Upgrade to Pro to unlock it.`,
    );
  }

  // On Free this is an abuse ceiling set far above any real migration, not a
  // paywall — see maxImportedReviewsTotal in plans.server.ts. It stays a
  // number rather than null precisely so this enforcement path keeps being
  // exercised instead of becoming dead code behind a condition no plan meets.
  const cap = plan.features.maxImportedReviewsTotal;
  if (cap !== null) {
    // Fast-fail for UX only (avoid burning API calls resolving products on
    // a shop that's obviously already over its cap). This check is NOT what
    // enforces the cap — see the per-chunk transaction below, which is the
    // actual, race-safe enforcement.
    const alreadyImported = await db.review.count({
      where: { shopId: params.shopId, source: "IMPORTED" },
    });
    if (alreadyImported >= cap) {
      throw new ReviewImportValidationError(
        `This store has reached the maximum of ${cap.toLocaleString("en-US")} stored imported reviews. Nothing already imported has been touched — get in touch and we'll raise it.`,
      );
    }
  }

  const { rows, rowErrors } = parseReviewCsv(params.fileText);

  const [productsByHandle, productsByLegacyId] = await Promise.all([
    resolveProductHandles(
      params.admin,
      rows.map((r) => r.productHandle).filter(Boolean),
    ),
    resolveProductsByLegacyId(
      params.admin,
      rows
        .map((r) => normalizeProductId(r.productId))
        .filter((id): id is string => id !== null),
    ),
  ]);

  const batch = await db.reviewImportBatch.create({
    data: {
      shopId: params.shopId,
      marketplace: params.marketplace,
      filename: params.filename,
      status: "PROCESSING",
      totalRows: rows.length + rowErrors.length,
      createdBy: params.actor,
    },
  });

  // Malformed rows never enter validation below (there's nothing valid to
  // process), but they still count toward the batch's error total.
  const errors: RowError[] = [...rowErrors];
  let importedCount = 0;
  let skippedDuplicateCount = 0;
  let photosQueued = 0;

  // Pass 1 — validate and normalise every row up front, with no database
  // work at all. Rows that can't be saved are reported here; what survives
  // is inserted in chunks below.
  const prepared: PreparedRow[] = [];
  const preparedByKey = new Map<string, PreparedRow>();

  for (const row of rows) {
    const legacyId = normalizeProductId(row.productId);
    const product =
      productsByHandle.resolved.get(row.productHandle) ??
      (legacyId ? productsByLegacyId.resolved.get(legacyId) : undefined);

    if (!product) {
      const lookupFailed =
        productsByHandle.failed.has(row.productHandle) ||
        (legacyId !== null && productsByLegacyId.failed.has(legacyId));
      if (lookupFailed) {
        errors.push({
          rowNumber: row.rowNumber,
          reason:
            "We couldn't reach Shopify to look up this row's product, so it wasn't imported. Your file is fine — upload it again in a few minutes; reviews already imported will be skipped as duplicates.",
        });
        continue;
      }

      const reference = row.productHandle || row.productId || "(empty)";
      errors.push({
        rowNumber: row.rowNumber,
        reason: `No product matching "${reference}" in this store. Check the product handle or id in your file.`,
      });
      continue;
    }

    const rating = normalizeRating(row.rating);
    if (rating === null) {
      errors.push({
        rowNumber: row.rowNumber,
        reason: `"${row.rating}" isn't a rating we can read. Use a number from 1 to 5.`,
      });
      continue;
    }

    const body = composeBody(row.reviewTitle, row.reviewText, MAX_BODY_LENGTH);
    if (!body) {
      errors.push({
        rowNumber: row.rowNumber,
        reason: "This review has no text — star-only reviews aren't imported.",
      });
      continue;
    }

    // An empty author becomes Anonymous rather than a rejected row: the
    // merchant would rather keep the review than lose it over a blank name,
    // and it's what the app they're leaving does with the same file.
    const authorName = cleanText(row.authorName, MAX_NAME_LENGTH) || "Anonymous";
    const sourceCreatedAt = parseOptionalDate(row.reviewDate);

    // The hash input stays the GID form it was computed from before
    // Review.productId became numeric. It is an opaque identity, not a
    // stored column, and changing what goes into it would give every review
    // already imported a new key — re-uploading the same file would then
    // insert all of them again instead of skipping them as duplicates.
    const dedupeKey = computeDedupeKey({
      shopId: params.shopId,
      productId: toProductGid(product.id),
      authorName,
      rating,
      body,
      sourceCreatedAt,
    });

    // The same review twice inside one file. The database's unique index
    // would catch it anyway, but counting it here keeps the row-by-row
    // report accurate about which upload it came from.
    // Its photos are not thrown away with it: the second row may carry
    // photos the first one lacked, so they are folded into the row already
    // prepared.
    const photoUrls = parsePhotoUrls(row.photoUrls);
    const earlier = preparedByKey.get(dedupeKey);
    if (earlier) {
      skippedDuplicateCount += 1;
      earlier.photoUrls = mergePhotoUrls(earlier.photoUrls, photoUrls);
      continue;
    }

    const preparedRow: PreparedRow = {
      rowNumber: row.rowNumber,
      dedupeKey,
      productId: product.id,
      productTitle: product.title ? cleanText(product.title) : null,
      rating,
      authorName,
      body,
      sourceCreatedAt,
      sourceReviewUrl: cleanText(row.sourceReviewUrl) || null,
      photoUrls,
    };
    preparedByKey.set(dedupeKey, preparedRow);
    prepared.push(preparedRow);
  }

  // Pass 2 — insert. Each chunk's cap check and insert run inside one short
  // transaction, serialized per shop by a Postgres advisory lock: two
  // imports for the same shop racing each other (two tabs, or a retried
  // request) can't both read "capacity available" and jointly overshoot.
  // Scoping the lock to a chunk rather than the whole file keeps one slow
  // import from blocking another for minutes, and keeps each transaction
  // far inside Prisma's timeout.
  let capReached = false;

  try {
    for (let i = 0; i < prepared.length; i += INSERT_CHUNK_SIZE) {
      if (capReached) {
        for (const row of prepared.slice(i)) {
          errors.push({
            rowNumber: row.rowNumber,
            reason: "Skipped: this store's imported-review storage limit was reached.",
          });
        }
        break;
      }

      const chunk = prepared.slice(i, i + INSERT_CHUNK_SIZE);

      const outcome = await db.$transaction(
        async (tx) => {
          // $executeRaw, not $queryRaw: pg_advisory_xact_lock() returns void,
          // which $queryRaw can't deserialize into a Prisma value.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${params.shopId})::bigint)`;

          let writable = chunk;
          let overflow: PreparedRow[] = [];

          if (cap !== null) {
            const currentCount = await tx.review.count({
              where: { shopId: params.shopId, source: "IMPORTED" },
            });
            const room = Math.max(0, cap - currentCount);
            if (room < chunk.length) {
              writable = chunk.slice(0, room);
              overflow = chunk.slice(room);
            }
          }

          if (writable.length === 0) {
            return { insertedKeys: new Set<string>(), attempted: writable, overflow, photosInserted: 0 };
          }

          const created = await tx.review.createManyAndReturn({
            // skipDuplicates turns the unique index on
            // (shopId, importDedupeKey) into "insert what's new, ignore what
            // we already have", which is what re-uploading an overlapping
            // export should do. createManyAndReturn (Prisma 6, Postgres)
            // hands back the rows that actually went in, so the ones it
            // leaves out are exactly the duplicates — the count stays honest
            // without a second query.
            skipDuplicates: true,
            select: { id: true, importDedupeKey: true },
            data: writable.map((row) => ({
              shopId: params.shopId,
              productId: row.productId,
              productTitle: row.productTitle,
              rating: row.rating,
              authorName: row.authorName,
              body: row.body,
              status: "APPROVED" as const,
              source: "IMPORTED" as const,
              importMarketplace: params.marketplace,
              importBatchId: batch.id,
              importDedupeKey: row.dedupeKey,
              sourceCreatedAt: row.sourceCreatedAt,
              // Null when the file gave no usable date: the review is kept,
              // but it sorts after everything whose date we do know rather
              // than jumping ahead of reviews the store earned today.
              displayedAt: row.sourceCreatedAt,
              sourceReviewUrl: row.sourceReviewUrl,
            })),
          });

          const insertedKeys = new Set(
            created
              .map((review) => review.importDedupeKey)
              .filter((key): key is string => key !== null),
          );

          // Photos are written for every row of the chunk, not only the new
          // reviews: a review that already exists (a re-upload) may be
          // missing photos the file now carries. One query reads the chunk's
          // reviews with their photos, so the cost does not grow per row.
          // createMany can't write nested relations, so the photos go in as
          // their own bulk insert, in this same transaction.
          const withPhotos = writable.filter((row) => row.photoUrls.length > 0);
          let photosInserted = 0;

          if (withPhotos.length > 0) {
            const reviews = await tx.review.findMany({
              where: {
                shopId: params.shopId,
                importDedupeKey: { in: withPhotos.map((row) => row.dedupeKey) },
              },
              select: {
                id: true,
                importDedupeKey: true,
                photos: { select: { url: true, sourceUrl: true } },
              },
            });
            const rowsByKey = new Map(withPhotos.map((row) => [row.dedupeKey, row]));

            const photoRows = reviews.flatMap((review) => {
              const row = rowsByKey.get(review.importDedupeKey ?? "");
              if (!row) return [];

              // A stored photo counts under both its URL and its original
              // URL: after a copy, `url` is Shopify's and `sourceUrl` is the
              // CSV's, and an exported file brings back either. Photos of any
              // status count toward the cap.
              const known = new Set(
                review.photos.flatMap((photo) =>
                  photo.sourceUrl
                    ? [photoIdentity(photo.url), photoIdentity(photo.sourceUrl)]
                    : [photoIdentity(photo.url)],
                ),
              );
              const room = MAX_PHOTOS_PER_REVIEW - review.photos.length;
              const fresh = takeNewPhotoUrls(known, row.photoUrls, room);

              return fresh.map((url) => ({
                reviewId: review.id,
                shopId: params.shopId,
                url,
                sourceUrl: url,
                copyStatus: "PENDING" as const,
              }));
            });

            if (photoRows.length > 0) {
              const result = await tx.reviewPhoto.createMany({
                data: photoRows,
                skipDuplicates: true,
              });
              photosInserted = result.count;
            }
          }

          return { insertedKeys, attempted: writable, overflow, photosInserted };
        },
        { timeout: 30_000, maxWait: 10_000 },
      );

      importedCount += outcome.insertedKeys.size;
      photosQueued += outcome.photosInserted;
      skippedDuplicateCount +=
        outcome.attempted.length - outcome.insertedKeys.size;

      if (outcome.overflow.length > 0) {
        capReached = true;
        for (const row of outcome.overflow) {
          errors.push({
            rowNumber: row.rowNumber,
            reason: "Skipped: this store's imported-review storage limit was reached.",
          });
        }
      }

      // Checkpoint after every chunk, so a crash mid-import (Render restarts
      // the process on every deploy, per rate-limit.server.ts) leaves the
      // batch's counts close to reality instead of stuck at
      // status=PROCESSING with importedCount=0 while some reviews from this
      // run are already live.
      await db.reviewImportBatch
        .update({
          where: { id: batch.id },
          data: { importedCount, skippedDuplicateCount, errorCount: errors.length },
        })
        .catch((checkpointError) => {
          console.error(
            `Failed to checkpoint import batch ${batch.id}: ${describeFailure(checkpointError)}`,
          );
        });
    }
  } catch (error) {
    // A chunk's transaction failed outright (the database became
    // unreachable, a deadlock, a timeout). Mark the batch FAILED with
    // whatever counts we have instead of leaving it stuck at PROCESSING
    // forever with no code path that will ever change it — then still
    // surface the error to the caller. Chunks that already committed stay
    // committed; re-uploading the same file imports only what's missing,
    // because the dedupe key makes the whole operation repeatable.
    await db.reviewImportBatch
      .update({
        where: { id: batch.id },
        data: {
          status: "FAILED",
          importedCount,
          skippedDuplicateCount,
          errorCount: errors.length,
          errorSummary: JSON.stringify(errors.slice(0, MAX_ERROR_SUMMARY_ROWS)),
          completedAt: new Date(),
        },
      })
      .catch((updateError) => {
        console.error(
          `Failed to mark import batch ${batch.id} as FAILED: ${describeFailure(updateError)}`,
        );
      });
    throw error;
  }

  await db.reviewImportBatch.update({
    where: { id: batch.id },
    data: {
      status: "COMPLETED",
      importedCount,
      skippedDuplicateCount,
      errorCount: errors.length,
      errorSummary: JSON.stringify(errors.slice(0, MAX_ERROR_SUMMARY_ROWS)),
      completedAt: new Date(),
    },
  });

  logAudit({
    shopId: params.shopId,
    actor: params.actor,
    action: "review.import_batch_completed",
    detail: `marketplace=${params.marketplace} imported=${importedCount} duplicates=${skippedDuplicateCount} errors=${errors.length}`,
  });

  return {
    batchId: batch.id,
    totalRows: rows.length + rowErrors.length,
    importedCount,
    skippedDuplicateCount,
    photosQueued,
    errorCount: errors.length,
    errors: errors.slice(0, MAX_ERROR_SUMMARY_ROWS),
  };
}

/** Recent import batches for the history table on /app/reviews/import. */
export async function listRecentImportBatches(shopId: string) {
  return db.reviewImportBatch.findMany({
    where: { shopId },
    orderBy: { createdAt: "desc" },
    take: 10,
  });
}
