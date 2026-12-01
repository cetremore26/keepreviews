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
-- Idempotent: only rows that are still NONE with no sourceUrl, on IMPORTED
-- reviews, are touched, and the first run leaves none of those.
DELETE FROM "ReviewPhoto" p
USING "Review" r
WHERE p."reviewId" = r."id"
  AND r."source" = 'IMPORTED'
  AND p."copyStatus" = 'NONE'
  AND p."sourceUrl" IS NULL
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
  AND p."sourceUrl" IS NULL;
