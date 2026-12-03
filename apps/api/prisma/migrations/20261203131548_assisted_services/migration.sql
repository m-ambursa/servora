-- CreateEnum
CREATE TYPE "ServiceRequestEventKind" AS ENUM ('STATUS', 'NOTE', 'CUSTOMER_MESSAGE');

-- AlterTable
ALTER TABLE "documents" ADD COLUMN     "scan_detail" VARCHAR(200),
ADD COLUMN     "scanned_at" TIMESTAMPTZ,
ADD COLUMN     "upload_expires_at" TIMESTAMPTZ,
ADD COLUMN     "uploaded_by" UUID;

-- AlterTable
ALTER TABLE "partner_assignments" ADD COLUMN     "responded_at" TIMESTAMPTZ;

-- AlterTable
ALTER TABLE "partners" ADD COLUMN     "licence_expires_at" TIMESTAMPTZ;

-- AlterTable
ALTER TABLE "service_request_events" ADD COLUMN     "kind" "ServiceRequestEventKind" NOT NULL DEFAULT 'STATUS';

-- AlterTable
ALTER TABLE "service_requests" ADD COLUMN     "channel" "Channel" NOT NULL DEFAULT 'WEB',
ADD COLUMN     "closure_reason" TEXT,
ADD COLUMN     "disclaimer_accepted_at" TIMESTAMPTZ,
ADD COLUMN     "disclaimer_version" VARCHAR(32),
ADD COLUMN     "product_id" UUID;

-- CreateIndex
CREATE INDEX "documents_uploaded_at_upload_expires_at_idx" ON "documents"("uploaded_at", "upload_expires_at");

-- AddForeignKey
ALTER TABLE "service_requests" ADD CONSTRAINT "service_requests_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "service_products"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ── Integrity rules for assisted services (defence in depth; the app enforces them first) ──

-- At most one live (offered or accepted) partner assignment per request.
CREATE UNIQUE INDEX "partner_assignments_one_active_per_request"
  ON "partner_assignments" ("service_request_id")
  WHERE "status" IN ('OFFERED', 'ACCEPTED');

-- (service_request_events is already append-only: integrity_constraints migration.)

-- A CAC request cannot be COMPLETED without the official reference and a clean certificate the
-- customer can download.
CREATE OR REPLACE FUNCTION servora_service_request_completion_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'COMPLETED' AND OLD.status IS DISTINCT FROM 'COMPLETED'
     AND NEW.type IN ('CAC_BUSINESS_NAME', 'CAC_LIMITED_COMPANY') THEN
    IF NEW.official_reference IS NULL OR btrim(NEW.official_reference) = '' THEN
      RAISE EXCEPTION 'CAC request % cannot complete without an official reference', NEW.id
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM documents d
       WHERE d.service_request_id = NEW.id
         AND d.category = 'CERTIFICATE'
         AND d.scan_status = 'CLEAN'
         AND d.visibility = 'CUSTOMER'
         AND d.deleted_at IS NULL
    ) THEN
      RAISE EXCEPTION 'CAC request % cannot complete without a certificate', NEW.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER service_requests_completion_guard
  BEFORE UPDATE OF status ON "service_requests"
  FOR EACH ROW EXECUTE FUNCTION servora_service_request_completion_guard();
