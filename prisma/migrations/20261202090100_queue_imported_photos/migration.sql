-- Queues the photos of already-imported reviews to be copied into the
-- merchant's Shopify Files.
--
-- Until a copy finishes, a photo keeps being served from the URL the CSV
-- carried, exactly as before: "legacyVisible" records that, so nothing a
-- storefront shows today disappears when this runs.
--
-- Exact repeats inside one review (same reviewId and url) are removed first,
-- keeping the oldest, because the unique index on (reviewId, sourceUrl)
-- already exists and would reject the second one. Older imports could store
-- the same URL twice for a review.
--
-- A url over 2,048 bytes is left as it is (NONE, no sourceUrl) and keeps
-- showing as today: sourceUrl sits in a unique index whose entries are
-- limited to 2,704 bytes, and one oversized value would make this migration
-- fail and block the deploy. The importer refuses such URLs for the same
-- reason.
--
-- Idempotent: only rows that are still NONE with no sourceUrl and a url of at
-- most 2,048 bytes, on IMPORTED reviews, are touched, and the first run
-- leaves none of those. Oversized rows stay NONE, as described above.
DELETE FROM "ReviewPhoto" p
USING "Review" r
WHERE p."reviewId" = r."id"
  AND r."source" = 'IMPORTED'
  AND p."copyStatus" = 'NONE'
  AND p."sourceUrl" IS NULL
  AND octet_length(p."url") <= 2048
  AND EXISTS (
    SELECT 1
    FROM "ReviewPhoto" older
    WHERE older."reviewId" = p."reviewId"
      AND older."url" = p."url"
      AND older."id" <> p."id"
      AND older."copyStatus" = 'NONE'
      AND older."sourceUrl" IS NULL
      AND (older."createdAt", older."id") < (p."createdAt", p."id")
  );

UPDATE "ReviewPhoto" p
SET "sourceUrl" = p."url",
    "copyStatus" = 'PENDING',
    "legacyVisible" = true
FROM "Review" r
WHERE p."reviewId" = r."id"
  AND r."source" = 'IMPORTED'
  AND p."copyStatus" = 'NONE'
  AND p."sourceUrl" IS NULL
  AND octet_length(p."url") <= 2048;
