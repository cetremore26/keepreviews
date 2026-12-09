-- Stores each photo's shop on the photo itself. Until now a photo belonged to
-- a shop only through its review, so every queue query looked the shop up in
-- "Review" for each queued photo of every shop: with 50,000 queued photos of
-- another shop, claiming or counting a handful took 115-205 ms. With the
-- column and the indexes below, a shop's queue reads only its own rows.
--
-- Reviews never move between shops, so the value never changes once set.
-- The queue of one shop trusts this column, so the database keeps it equal
-- to the review's shop (see the trigger below).
--
-- The file runs as one transaction. Adding the column takes an ACCESS
-- EXCLUSIVE lock on "ReviewPhoto" until the end, so no photo can be inserted
-- between the backfill and NOT NULL. The work itself is short at the table's
-- size; the real risk is waiting for that lock behind a transaction already
-- open on the table, such as an import chunk or a plan change (up to 30 s),
-- while every storefront photo read queues behind the migration. Deploy when
-- no import is running. No lock_timeout on purpose: a failed migration would
-- block every later deploy (P3009) until resolved by hand.
--
-- Lock order: "Shop" first, then "ReviewPhoto", as the app does (a plan
-- downgrade and a shop redaction lock the shop and then its photos). Taking
-- them the other way round, the foreign key below would wait for "Shop" while
-- holding "ReviewPhoto", and a deadlock would make this migration the loser.

-- Same order as the app: Shop before ReviewPhoto.
LOCK TABLE "Shop" IN SHARE ROW EXCLUSIVE MODE;

-- AlterTable
ALTER TABLE "ReviewPhoto" ADD COLUMN "shopId" TEXT;

-- Every existing photo gets its review's shop. Repeatable: it only fills rows
-- that have none, and the first run leaves none.
UPDATE "ReviewPhoto" p
SET "shopId" = r."shopId"
FROM "Review" r
WHERE r."id" = p."reviewId"
  AND p."shopId" IS NULL;

-- Keeps every photo's shopId equal to its review's shop, on insert and when
-- either column is updated:
--   * no shopId (the previous app version, while a deploy rolls out): it is
--     filled from the review, the same way the backfill does;
--   * a different shop: refused, as a check violation. A wrong value would
--     let one shop's queue copy a photo into another merchant's Files;
--   * a review that does not exist: refused with the foreign key error the
--     reviewId constraint would give.
-- It stays after the deploy: the app passes shopId on every insert, and this
-- is what makes the column safe to scope by. The messages carry no values.
-- Other updates (the copy queue's) do not name these columns and do not fire
-- it.
CREATE OR REPLACE FUNCTION "ReviewPhoto_shop_from_review"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  review_shop TEXT;
BEGIN
  SELECT r."shopId" INTO review_shop FROM "Review" r WHERE r."id" = NEW."reviewId";
  IF review_shop IS NULL THEN
    RAISE EXCEPTION 'A review photo needs an existing review.'
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NEW."shopId" IS NULL THEN
    NEW."shopId" := review_shop;
  ELSIF NEW."shopId" <> review_shop THEN
    RAISE EXCEPTION 'A review photo must belong to its review''s shop.'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "ReviewPhoto_shop_from_review"
BEFORE INSERT OR UPDATE OF "reviewId", "shopId" ON "ReviewPhoto"
FOR EACH ROW EXECUTE FUNCTION "ReviewPhoto_shop_from_review"();

-- AlterTable
ALTER TABLE "ReviewPhoto" ALTER COLUMN "shopId" SET NOT NULL;

-- CreateIndex
CREATE INDEX "ReviewPhoto_shopId_copyStatus_createdAt_id_idx" ON "ReviewPhoto"("shopId", "copyStatus", "createdAt", "id");

-- CreateIndex
CREATE INDEX "ReviewPhoto_shopId_copyStatus_nextAttemptAt_idx" ON "ReviewPhoto"("shopId", "copyStatus", "nextAttemptAt");

-- AddForeignKey
ALTER TABLE "ReviewPhoto" ADD CONSTRAINT "ReviewPhoto_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Every row was just rewritten; fresh statistics let the first copy passes
-- after the deploy plan with the new column's real values.
ANALYZE "ReviewPhoto";
