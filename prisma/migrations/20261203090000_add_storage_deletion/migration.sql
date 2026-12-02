-- Photos to erase when Shopify asks us to (shop/redact, customers/redact):
-- the webhook writes a row, and the delete-stored-photos cron works on it
-- until nothing is left.
--
-- Additive only: a new type and a new table, so the previous app version
-- keeps working against this schema while a deploy rolls out.

-- CreateEnum
CREATE TYPE "StorageDeletionKind" AS ENUM ('SUPABASE_PREFIX', 'SUPABASE_PATHS', 'SHOPIFY_FILES');

-- CreateTable
CREATE TABLE "StorageDeletion" (
    "id" TEXT NOT NULL,
    "kind" "StorageDeletionKind" NOT NULL,
    "shopDomain" TEXT NOT NULL,
    "prefix" TEXT,
    "paths" TEXT[],
    "fileIds" TEXT[],
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastWarnedAt" TIMESTAMP(3),
    "doneAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StorageDeletion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "StorageDeletion_doneAt_nextAttemptAt_idx" ON "StorageDeletion"("doneAt", "nextAttemptAt");

