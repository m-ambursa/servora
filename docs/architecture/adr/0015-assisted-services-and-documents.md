# ADR-0015: Assisted services, partners and document handling

## Context
Phase 5 adds services that people, not APIs, deliver: CAC business-name and company
registration, NIN enrolment and data-modification assistance, and sworn affidavits. These need
forms, document uploads, a workflow over days, licensed third parties (accredited CAC agents,
NIMC-licensed front-end partners, legal practitioners / commissioners for oaths) and careful
handling of identity documents and NINs. Servora is an intermediary: it must never present
itself as CAC, NIMC or a court, and must never issue or change a NIN itself.

## Decision

**Requests and workflow**
- One `service_requests` row per application, with a type (`CAC_BUSINESS_NAME`,
  `CAC_LIMITED_COMPANY`, `NIN_ENROLMENT`, `NIN_MODIFICATION`, `AFFIDAVIT`), a product (the
  priced option), non-sensitive `form_data` and encrypted `sensitive_data`.
- Form definitions live in `@servora/shared` (zod) and are used by both the API and the web form.
  Objects are strict, so a NIN can't be put in the plain details.
- States: `DRAFT → SUBMITTED → UNDER_REVIEW → (AWAITING_CUSTOMER_INFO) → ASSIGNED → IN_PROGRESS
  → SUBMITTED_TO_AUTHORITY → COMPLETED`, plus `REJECTED` and `CANCELLED`. A transition table
  says who may make each move: customer, staff, partner, or system (for a move caused by another
  action, such as payment, assignment or a customer reply). Every move is a compare-and-set
  update with an append-only `service_request_events` row. A disallowed move returns 409.
- Submission records the disclaimer version (`DISCLAIMER_VERSION`) and the time it was accepted,
  then creates an ordinary order to pay. The order's beneficiary holds only the request number.
- On payment, `OrdersService.markPaid` emits `service_request.paid` (not `order.paid`). Instant
  fulfilment ignores non-INSTANT orders. The request moves to `SUBMITTED`; a sweeper recovers
  missed events. Money stays in `LIABILITY:ORDER_ESCROW` until the request closes.
- Completion settles from escrow: partner fee → `LIABILITY:PARTNER_PAYABLE`, the remainder →
  `REVENUE:SERVICE_MARGIN`, fees → `REVENUE:SERVICE_FEES`. If a request is rejected or cancelled
  after payment, the order fails and an optional retained amount goes to margin. The rest is
  refunded through `RefundService` (source `ORDER_ESCROW`).
- **Completion guards** are enforced in the service and by a database trigger
  (`servora_service_request_completion_guard`). A CAC request cannot become `COMPLETED` without
  an official reference (BN/RC) and a clean, customer-visible `CERTIFICATE`. A NIN request needs
  the NIMC reference. An affidavit needs the sworn affidavit uploaded by the handling
  practitioner. Lock order: `service_requests` before `orders`.

**Partners**
- `partners` (type, licence number and expiry, status) are linked to a portal user with the new
  `PARTNER` role. That role holds only `partner_portal:access` and is not staff, but it requires
  MFA (`MFA_REQUIRED_ROLES`). Portal accounts start with a temporary password and must change it
  and enrol TOTP before seeing any request.
- Staff assign a request to an eligible partner: matching type, ACTIVE, licence not expired, a
  licence number for NIMC/legal work, and a portal user. A partial unique index allows one open
  (OFFERED/ACCEPTED) assignment per request.
- What a partner can see:
  - Open offer: a summary only.
  - After accepting: details, documents and protected fields (each reveal needs a reason and is
    audited).
  - After completion: the summary again, with no personal data and no documents.
  - Partners never see the customer's phone or email; they reach customers through notes and
    requests for information.

**Sensitive data**
- NINs, dates of birth for NIN work, and current/requested values are AES-256-GCM encrypted
  with AAD `service_request:{id}`. A keyed blind index (`HMAC(nin)`) allows look-up without
  decryption.
- Views show masked values. Staff reveal requires `documents:read_sensitive`, a fresh step-up
  and a reason. Every reveal is audited as `service_request.sensitive_access`.
- Notifications and WhatsApp messages carry only the request number, service title and status,
  never personal details.

**Documents**
- Storage port `ObjectStorage` with an S3 adapter (hand-written SigV4, presigned PUT/GET,
  optional SSE-S3/SSE-KMS) and a dev/test local adapter. The local adapter uses HMAC-signed URLs
  served by `/api/v1/storage/local/:token`. Staging and production refuse the local adapter.
- Upload flow:
  1. **Intent.** Validate the category, type (PDF/JPEG/PNG) and size (≤ 5 MB), and check the
     category is allowed for this actor. Customers cannot upload certificates or final outputs.
     Insert a pending row and return a presigned PUT into `quarantine/{requestId}/{docId}`. The
     URL expires after `UPLOAD_URL_TTL_SECONDS`.
  2. **Complete.** HEAD the object, require the exact declared size, sniff the type from the
     leading bytes, store a SHA-256, then enqueue `document.scan`. A mismatch deletes both the
     object and the row.
  3. **Scan** (`documents` queue). The scanner port has a ClamAV adapter (clamd `INSTREAM`) and
     a dev/test mock.
     - CLEAN: copy to `documents/…` and delete the quarantine copy.
     - INFECTED: delete the object and soft-delete the row, so the customer sees "failed our
       security check". This is audited.
     - Scanner errors retry, then fail closed (FAILED, deleted).
  4. **Sweeper.** Removes uploads never completed (URL expired plus 15 minutes). Abandoned or
     failed uploads leave no orphaned rows or objects.
- Only CLEAN documents can be downloaded, through short-lived presigned GETs
  (`DOWNLOAD_URL_TTL_SECONDS`, `Content-Disposition: attachment`). Every link is audited as
  `document.access`. Staff downloads require `documents:read` and a reason. Partners need an
  accepted assignment.

**Notifications and channels**
- `service_request.updated` (in-app, email, WhatsApp template `service_request_update`; SMS
  only for needs-info / completed / rejected) and `service_request.staff_attention`.
- The WhatsApp bot shows prices, required documents and a web link for each assisted service.
  Forms and uploads happen on the web, not in chat. It also tracks `SR-…` numbers.
- The web app has customer pages (`/requests`, `/requests/new/[slug]`, `/requests/[id]`), a
  partner portal (`/partner`), an MFA step at sign-in, and a `/security` page for required first
  steps (new password, authenticator enrolment, recovery codes).

## Consequences
- Fulfilment of assisted services depends on partner agreements. No partner, no assignment: the
  request waits in review.
- Production needs an S3-compatible bucket and a ClamAV daemon. Without them the API refuses to
  start (configuration validation).
- The bucket needs CORS for browser PUT/GET from the web origin and a lifecycle rule expiring
  `quarantine/` after a day as a backstop to the sweeper.
- Staff screens for review and assignment arrive with the admin app (Phase 7). Until then those
  steps are API-only, and are exercised by the integration and e2e tests.
