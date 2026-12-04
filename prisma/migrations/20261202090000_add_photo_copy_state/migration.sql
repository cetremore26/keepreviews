-- Tracks where each review photo lives (the CSV's URL or the merchant's
-- Shopify Files) and when the storefront may show it.
--
-- Additive only: every new column is nullable or has a default, so the
-- previous app version keeps working against this schema while a deploy
-- rolls out.

-- CreateEnum
CREATE TYPE "PhotoCopyStatus" AS ENUM ('NONE', 'PENDING', 'SUBMITTED', 'COPIED', 'FAILED');

-- AlterTable
ALTER TABLE "ReviewPhoto" ADD COLUMN     "attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "copyStatus" "PhotoCopyStatus" NOT NULL DEFAULT 'NONE',
ADD COLUMN     "keepVisible" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "lastError" TEXT,
ADD COLUMN     "legacyVisible" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "nextAttemptAt" TIMESTAMP(3),
ADD COLUMN     "shopifyFileId" TEXT,
ADD COLUMN     "sourceUrl" TEXT,
ADD COLUMN     "submittedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "ReviewPhoto_copyStatus_nextAttemptAt_idx" ON "ReviewPhoto"("copyStatus", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "ReviewPhoto_reviewId_sourceUrl_key" ON "ReviewPhoto"("reviewId", "sourceUrl");
