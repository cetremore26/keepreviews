-- Lets a copy pass read the queue oldest first and stop after one batch.
-- Without it every claim reads and sorts all the queued photos, and a shop
-- with 50,000 of them needs a thousand claims.
--
-- Additive only: the previous app version keeps working against this schema
-- while a deploy rolls out.

-- CreateIndex
CREATE INDEX "ReviewPhoto_copyStatus_createdAt_id_idx" ON "ReviewPhoto"("copyStatus", "createdAt", "id");
