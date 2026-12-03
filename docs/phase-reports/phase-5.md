# Phase 5 report — Business (assisted) services

Status: **complete in code and tests.**
- All suites pass. The end-to-end suite now drives a full CAC request: customer, payment, back office, partner portal with MFA, and certificate delivery.
- Lint, format, typecheck and production builds are clean.
- **Not yet run against real S3, ClamAV or partners**: no credentials or agreements yet (see §4). The local storage adapter and mock scanner are dev/test only and refused in staging/production.

## 1. Completed work

**Request engine** (`apps/api/src/modules/service-requests/`)
- Types:
  - CAC business name and private limited company (LTD).
  - NIN enrolment and NIN data-modification assistance.
  - Affidavits: change of name, loss of document, age declaration, general.
- **Forms** are shared zod schemas in `@servora/shared`, used by both the API and the web form.
  - Strict objects, so a NIN cannot slip into the plain details.
  - Rules: adult proprietors/directors; two different proposed names; LTD minimum share capital of ₦100,000, and shares allotted ≤ capital; real, non-future dates; 11-digit NINs.
- **Workflow state machine** (`service-request-state.ts`):
  - A transition table says who may make each move: customer, staff, partner or system.
  - Every move is compare-and-set with an append-only timeline event. A disallowed move returns 409.
- **Submit**: records the disclaimer version and time, then creates a normal order to pay. The order's beneficiary holds only the request number.
- **Payment** emits `service_request.paid`; instant fulfilment skips these orders. The request becomes SUBMITTED, and a sweeper recovers missed events.
- **Settlement on completion** (from escrow): partner fee → `LIABILITY:PARTNER_PAYABLE`, margin → `REVENUE:SERVICE_MARGIN`, fee → `REVENUE:SERVICE_FEES`.
- **Rejection or cancellation after payment** refunds the amount staff decide through `RefundService`; anything kept is booked as margin. Lock order: request, then order.
- **Completion guards**, in the service and enforced by a database trigger:
  - CAC needs the BN/RC number and a clean CAC certificate.
  - NIN needs the NIMC tracking ID.
  - An affidavit needs the sworn affidavit uploaded by the practitioner who handled it.

**Partners and assignments**
- New **PARTNER** role: portal access only, not staff, but MFA is mandatory.
- Admin endpoints: create, edit and suspend partners (licence number and expiry), and create a portal account (step-up). The portal account gets a temporary password, which must be changed, and TOTP must be enrolled before any request is visible.
- **Assignment eligibility**: matching partner type, ACTIVE, licence not expired, a licence number for NIMC and legal work, and a portal user. One open offer per request (partial unique index).
- **NIN work goes only to NIMC-licensed partners.** Servora never issues or changes NINs.
- What a partner sees:
  - Open offer: a summary.
  - After accepting: details and documents, plus protected fields revealed only with a reason (audited).
  - After completion: the summary again, with no personal data or documents.
  - Never the customer's phone or email.

**Sensitive data**
- NINs and related fields are AES-256-GCM encrypted with a per-request AAD. The NIN has a keyed blind index.
- Masked in every view, list, notification and WhatsApp message.
- Staff reveal needs `documents:read_sensitive`, a fresh step-up and a reason; every reveal is audited.

**Documents** (`src/integrations/storage`, `src/integrations/scanner`, `documents.service.ts`)
- `ObjectStorage` port:
  - **S3 adapter**: SigV4 signing written in-house and checked against AWS's published test vectors; presigned PUT/GET; SSE-S3 or SSE-KMS; works with R2/MinIO/Spaces.
  - **Local adapter** (dev/test): HMAC-signed URLs.
- `MalwareScanner` port: **ClamAV** (clamd `INSTREAM`, tested against a fake clamd) and a dev/test mock.
- Upload flow:
  1. A presigned PUT into `quarantine/`.
  2. `complete` checks the object exists and has the exact declared size, sniffs the real type from its bytes, and stores a SHA-256.
  3. The scan job:
     - CLEAN → moved to `documents/`.
     - INFECTED → deleted at once, soft-deleted row, audited.
     - Scanner errors → retried, then fail closed.
  4. A sweeper removes abandoned uploads.
- Downloads: CLEAN files only, through short-lived links with `Content-Disposition: attachment`. Every link is audited (`document.access`). Staff need permission and a reason; partners need an accepted assignment.

**Notifications and WhatsApp**
- `service_request.updated`:
  - Sent in-app, by email and by WhatsApp template.
  - SMS only for "needs your reply", completed and rejected.
  - Carries no personal details.
- `service_request.staff_attention` and `partner.assignment_offered`.
- Bot menu items 5–7 now list priced options ("from ₦X"), the documents needed, the intermediary notice and a link to start on the web. Track (8) accepts `SR-…` request numbers, even for users with no orders.

**Web app** (`apps/web`)
- `/services/cac|nin|affidavit`: real service pages with live prices, required documents, typical time and the full intermediary notice. They replace the "coming soon" pages, and fix the NIN tile, which previously promised slips and verification.
- `/requests`: start a request, plus your requests.
- `/requests/new/[slug]`: one form per type, driven by the shared schemas (LTD directors as a repeatable group). Protected fields are grouped and explained. Draft editing.
- `/requests/[id]`:
  - Document checklist and upload widget: presign → direct PUT → complete → live scan status.
  - Notice acceptance → pay through the existing order page.
  - Timeline, reply to "needs info", cancel (with refund wording), and certificate download.
- Order page: links back to the request, and does not poll or say "delivering" for assisted orders.
- **Partner portal** `/partner`:
  - Offers, in-progress and completed tabs.
  - Accept or decline; details; reveal protected fields with a reason.
  - Official reference; output uploads; status updates with customer-facing notes; internal and shared notes.
- **Sign-in**: an MFA code step (TOTP or recovery code), plus a `/security` page for first sign-in steps: new password, authenticator setup (setup link and key) and one-time recovery codes. Staff are still directed to the admin portal.

## 2. Files

| Area | Files |
|---|---|
| Shared | `packages/shared/src/schemas/service-requests.ts` (+ `.test.ts`), `enums.ts` (PARTNER role, `requiresMfa`) |
| API | `src/modules/service-requests/*` (service, state machine, documents, partners, controllers, file sniffing), `src/integrations/storage/*` (SigV4, S3, local, controller), `src/integrations/scanner/*`, `orders.service.ts` (assisted payment branch, `serviceRequestId` on order view), `fulfilment.service.ts`, `notification-templates.ts`, `bot.service.ts`, auth guard/service/controller (MFA for partners), env schema |
| Database | migration `20261203131548_assisted_services` (request product/channel/disclaimer/closure, event kinds, partner licence expiry, assignment response time, document scan fields, one-open-assignment index, completion trigger); seed: assisted products (unpriced) and PARTNER role |
| Web | `app/(app)/requests/**`, `app/(partner)/**`, `app/(auth)/security`, login MFA step, `components/request-form.tsx`, `components/request-bits.tsx`, `lib/requests.ts`, service pages |
| Tests | `apps/api/test/service-requests.int.test.ts` (22), `whatsapp.int.test.ts` (assisted info + SR tracking), unit specs (SigV4, ClamAV, local storage, file sniffing, transitions), `apps/web/e2e/services.spec.ts`, a11y pages |
| Docs | ADR-0015, `development.md` (storage, scanner, S3 CORS/lifecycle/IAM, ClamAV, partners), `.env.example` |

## 3. Tests run and results

| Suite | Result |
|---|---|
| Shared unit (vitest) | 75 passed |
| API unit | 71 passed |
| API integration (real PostgreSQL + Redis) | 149 passed, **3 consecutive runs** |
| End-to-end (Playwright: real Next build + API + worker) | 15 passed, **3 consecutive runs** |
| Accessibility (axe, WCAG 2.1 A/AA, light + dark) | New pages included: `/services/*`, `/requests`, four request forms |
| Lint / Prettier / typecheck / builds | clean |

**Phase 5 acceptance criteria**

| Criterion | Covered by |
|---|---|
| Failed uploads (wrong type, oversize, scan failure, expired URL) handled without orphaned records | Integration "document uploads" group (7 tests). Each one checks that no rows or objects are left. E2E "bad uploads are refused…": wrong type, oversize, a fake PNG, an infected file |
| Workflow transition guards | Unit tests on the transition table; integration tests get 409 for illegal moves, plus customer, partner and staff permission checks |
| CAC cannot be COMPLETED without official reference + certificate | API 422 `COMPLETION_REQUIREMENTS_NOT_MET` (integration and e2e), and the **database trigger** refuses a direct UPDATE (integration) |
| Staff document access permission-checked and audited | Integration "staff access to documents and NINs": support denied and the denial audited; manager needs a reason; NIN reveal needs step-up; expired links stop working |

**Bugs found and fixed while testing**
- WhatsApp Track: a user with no orders got stuck in the Track flow, so their next menu choice was lost.
- Shared date validation accepted impossible dates (30 Feb), and a single proposed name crashed validation instead of returning an error.
- Partners lost even the summary of work they had completed. They now see a summary, but no personal data or documents.

## 4. Outstanding items and credentials needed

**Credentials and agreements**
- **S3-compatible bucket**, plus a KMS key if SSE-KMS is used:
  - CORS for the web origin.
  - A 1-day lifecycle rule on `quarantine/`.
  - A least-privilege IAM key (see `development.md`).
- **ClamAV daemon** (`clamd` with `freshclam`) reachable from the worker.
- **Partner agreements**: accredited CAC agent(s), NIMC-licensed front-end partner(s), and legal practitioners / commissioners for oaths. Each needs a licence number and expiry and a portal account.
- **Prices** for each assisted option: official fees + service fee, set through the maker–checker pricing flow. The options stay hidden until priced.
- **WhatsApp template** `service_request_update` (request number, service title) for Meta approval.
- **Legal review** of the intermediary notices (version `2026-12-a`) and the affidavit wording guidance.

**Deferred by plan**
- Staff screens for review, assignment, rejection with refund amount, and partner management arrive with the admin app (Phase 7). These steps are API-only for now; the integration and e2e tests exercise them.
- Partner payouts: `PARTNER_PAYABLE` accrues per completed request, but the payout and reconciliation workflow is not built. A natural fit with Phase 6 commissions/settlements.
- QR code for authenticator setup: not added, to avoid a new dependency. The setup link (phones) and the key (manual entry) are provided.

## 5. Decisions made

1. **Intermediary first.**
   - Every assisted service shows the notice before payment, and acceptance is recorded with a version.
   - NIN work is routed only to NIMC-licensed partners; we never issue, print or change NINs.
   - The "NIN slips / verification" marketing text was removed because we don't offer those services.
2. **Uploads go straight to storage** through presigned URLs, which keeps files away from the API's memory and limits. Nothing is trusted until `complete` (size and real type) and the malware scan have passed.
3. **Fail closed.** A scanner outage rejects the file after retries; it never lets it through.
4. **Partners are not staff**, but are held to staff-level authentication (MFA), and see personal data only while they do the work.
5. **Payment rides on the existing order and payment pipeline.** One checkout, one refund path, one ledger.
6. **Forms are defined once**, in shared zod schemas. The web form and the API cannot disagree.
