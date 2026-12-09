-- Stores each photo's shop on the photo itself. Until now a photo belonged to
-- a shop only through its review, so every queue query looked the shop up in
-- "Review" for each queued photo of every shop: with 50,000 queued photos of
-- another shop, claiming or counting a handful took 115-205 ms. With the
-- column and the indexes below, a shop's queue reads only its own rows.
--
-- Reviews never move between shops, so the value never changes once set.
--
-- The file runs as one transaction. Adding the column locks the table until
-- the end, so no photo can be inserted between the backfill and NOT NULL.
-- Photo reads (the storefront widget) wait for that too; the table is small
-- enough for it to take well under a second.

-- AlterTable
ALTER TABLE "ReviewPhoto" ADD COLUMN "shopId" TEXT;

-- Every existing photo gets its review's shop. Repeatable: it only fills rows
-- that have none, and the first run leaves none.
UPDATE "ReviewPhoto" p
SET "shopId" = r."shopId"
FROM "Review" r
WHERE r."id" = p."reviewId"
  AND p."shopId" IS NULL;

-- The previous app version keeps inserting photos without a shop while a
-- deploy rolls out; this fills it from the review, the same way the backfill
-- does. It stays afterwards as a safety net: the app passes shopId on every
-- insert, and a value given is kept. A photo of a review that does not exist
-- is refused with the foreign key error the reviewId constraint would give,
-- and with no value in the message.
CREATE OR REPLACE FUNCTION "ReviewPhoto_fill_shopId"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."shopId" IS NULL THEN
    SELECT r."shopId" INTO NEW."shopId" FROM "Review" r WHERE r."id" = NEW."reviewId";
    IF NEW."shopId" IS NULL THEN
      RAISE EXCEPTION 'A review photo needs an existing review.'
        USING ERRCODE = 'foreign_key_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "ReviewPhoto_fill_shopId"
BEFORE INSERT ON "ReviewPhoto"
FOR EACH ROW EXECUTE FUNCTION "ReviewPhoto_fill_shopId"();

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
