-- CreateEnum
CREATE TYPE "OrganizationStatus" AS ENUM ('PENDING_VERIFICATION', 'ACTIVE', 'SUSPENDED', 'REJECTED');

-- CreateEnum
CREATE TYPE "OrganizationRole" AS ENUM ('OWNER', 'ADMIN', 'BUYER', 'VIEWER');

-- AlterEnum
ALTER TYPE "WalletType" ADD VALUE 'ORGANIZATION';

-- AlterTable
ALTER TABLE "agent_commissions" ADD COLUMN     "available_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "credited_at" TIMESTAMPTZ,
ADD COLUMN     "reversal_ledger_transaction_id" UUID,
ADD COLUMN     "reversal_reason" VARCHAR(255),
ADD COLUMN     "reversed_at" TIMESTAMPTZ;

-- AlterTable
ALTER TABLE "agents" ADD COLUMN     "business_address" JSONB NOT NULL DEFAULT '{}',
ADD COLUMN     "referred_at" TIMESTAMPTZ,
ADD COLUMN     "status_changed_at" TIMESTAMPTZ,
ADD COLUMN     "status_reason" VARCHAR(500);

-- AlterTable
ALTER TABLE "commission_rules" ADD COLUMN     "name" VARCHAR(120);

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "organization_id" UUID;

-- AlterTable
ALTER TABLE "organization_members" ADD COLUMN     "added_by" UUID,
ADD COLUMN     "monthly_spend_limit_kobo" BIGINT,
ADD COLUMN     "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP;
-- Keep existing memberships: the old free-text roles map onto the new enum.
ALTER TABLE "organization_members" ALTER COLUMN "role" DROP DEFAULT;
ALTER TABLE "organization_members" ALTER COLUMN "role" TYPE "OrganizationRole" USING (
  CASE "role" WHEN 'OWNER' THEN 'OWNER' WHEN 'ADMIN' THEN 'ADMIN' WHEN 'VIEWER' THEN 'VIEWER'
  ELSE 'BUYER' END
)::"OrganizationRole";
ALTER TABLE "organization_members" ALTER COLUMN "role" SET DEFAULT 'BUYER';

-- AlterTable
ALTER TABLE "organizations" ADD COLUMN     "address" JSONB NOT NULL DEFAULT '{}',
ADD COLUMN     "billing_email" VARCHAR(254),
ADD COLUMN     "created_by" UUID,
ADD COLUMN     "status_reason" VARCHAR(500),
ADD COLUMN     "verified_at" TIMESTAMPTZ,
ADD COLUMN     "verified_by" UUID;
ALTER TABLE "organizations" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "organizations" ALTER COLUMN "status" TYPE "OrganizationStatus" USING (
  CASE "status" WHEN 'ACTIVE' THEN 'ACTIVE' WHEN 'SUSPENDED' THEN 'SUSPENDED'
  WHEN 'REJECTED' THEN 'REJECTED' ELSE 'PENDING_VERIFICATION' END
)::"OrganizationStatus";
ALTER TABLE "organizations" ALTER COLUMN "status" SET DEFAULT 'PENDING_VERIFICATION';

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "referred_at" TIMESTAMPTZ,
ADD COLUMN     "referred_by_agent_id" UUID;

-- AlterTable
ALTER TABLE "wallets" ADD COLUMN     "organization_id" UUID,
ALTER COLUMN "user_id" DROP NOT NULL;

-- CreateTable
CREATE TABLE "reserved_accounts" (
    "id" UUID NOT NULL,
    "wallet_id" UUID NOT NULL,
    "gateway" "PaymentGateway" NOT NULL,
    "account_reference" VARCHAR(64) NOT NULL,
    "account_name" VARCHAR(160) NOT NULL,
    "accounts" JSONB NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'ACTIVE',
    "created_by" UUID,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "reserved_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "reserved_accounts_account_reference_key" ON "reserved_accounts"("account_reference");

-- CreateIndex
CREATE UNIQUE INDEX "reserved_accounts_wallet_id_gateway_key" ON "reserved_accounts"("wallet_id", "gateway");

-- CreateIndex
CREATE INDEX "agent_commissions_status_available_at_idx" ON "agent_commissions"("status", "available_at");

-- CreateIndex
CREATE INDEX "orders_organization_id_created_at_idx" ON "orders"("organization_id", "created_at");

-- CreateIndex
CREATE INDEX "organizations_status_idx" ON "organizations"("status");

-- CreateIndex
CREATE INDEX "users_referred_by_agent_id_idx" ON "users"("referred_by_agent_id");

-- CreateIndex
CREATE UNIQUE INDEX "wallets_organization_id_key" ON "wallets"("organization_id");

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_referred_by_agent_id_fkey" FOREIGN KEY ("referred_by_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organization_members" ADD CONSTRAINT "organization_members_added_by_fkey" FOREIGN KEY ("added_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reserved_accounts" ADD CONSTRAINT "reserved_accounts_wallet_id_fkey" FOREIGN KEY ("wallet_id") REFERENCES "wallets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wallets" ADD CONSTRAINT "wallets_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_commissions" ADD CONSTRAINT "agent_commissions_reversal_ledger_transaction_id_fkey" FOREIGN KEY ("reversal_ledger_transaction_id") REFERENCES "ledger_transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- ── Integrity (hand-written) ──

-- A wallet belongs to exactly one owner, matching its type. (Compared as text: the new enum
-- value cannot be used as a literal in the transaction that adds it.)
ALTER TABLE "wallets" ADD CONSTRAINT "wallets_owner_check" CHECK (
  num_nonnulls("user_id", "organization_id") = 1
  AND (("type"::text = 'ORGANIZATION') = ("organization_id" IS NOT NULL))
);

ALTER TABLE "commission_rules" ADD CONSTRAINT "commission_rules_amount_check" CHECK (
  ("bps" IS NOT NULL OR "flat_kobo" IS NOT NULL)
  AND ("bps" IS NULL OR "bps" BETWEEN 0 AND 10000)
  AND ("flat_kobo" IS NULL OR "flat_kobo" >= 0)
  AND ("cap_kobo" IS NULL OR "cap_kobo" > 0)
  AND ("effective_to" IS NULL OR "effective_to" > "effective_from")
);

ALTER TABLE "agent_commissions" ADD CONSTRAINT "agent_commissions_amount_check" CHECK (
  "amount_kobo" > 0 AND "base_kobo" >= 0
  AND ("status" <> 'CREDITED' OR ("ledger_transaction_id" IS NOT NULL AND "credited_at" IS NOT NULL))
  AND ("status" <> 'REVERSED' OR "reversed_at" IS NOT NULL)
);

ALTER TABLE "organization_members" ADD CONSTRAINT "organization_members_limit_check" CHECK (
  "monthly_spend_limit_kobo" IS NULL OR "monthly_spend_limit_kobo" >= 0
);

-- An agent cannot be its own referrer.
ALTER TABLE "agents" ADD CONSTRAINT "agents_not_self_referred" CHECK (
  "referred_by_agent_id" IS NULL OR "referred_by_agent_id" <> "id"
);
