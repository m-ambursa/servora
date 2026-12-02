-- CreateEnum
CREATE TYPE "RefundSource" AS ENUM ('ORDER_ESCROW', 'REFUNDS_PAYABLE');

-- AlterTable
ALTER TABLE "refunds" ADD COLUMN     "source" "RefundSource" NOT NULL DEFAULT 'ORDER_ESCROW';
