-- AlterTable
ALTER TABLE "provider_transactions" ADD COLUMN     "cost_kobo" BIGINT,
ADD COLUMN     "units" VARCHAR(32);

-- AlterTable
ALTER TABLE "service_providers" ADD COLUMN     "balance_checked_at" TIMESTAMPTZ,
ADD COLUMN     "last_balance_kobo" BIGINT,
ADD COLUMN     "low_balance_threshold_kobo" BIGINT;
