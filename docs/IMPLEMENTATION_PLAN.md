# Implementation Plan

## 0. Repository inspection (done)

- Repository `servora` on branch `claude/whatsapp-digital-services-gdb76y`: **empty** (no commits, no files). There is no existing functionality to preserve, so this is a greenfield build.
- Build environment: Node 22, pnpm 10, PostgreSQL 16, Redis 7, Docker available. Integration tests will run against real PostgreSQL and Redis.

Architecture documents produced in this step:

| Document | Contents |
|---|---|
| [architecture/overview.md](architecture/overview.md) | System context, modules, process model, adapters, WhatsApp, assisted services, deployment, observability, compliance notes |
| [architecture/transactions.md](architecture/transactions.md) | Order state machine, payment verification, fulfilment/requery, ledger, chart of accounts, posting recipes, wallets, refunds, commissions, jobs, reconciliation |
| [architecture/security.md](architecture/security.md) | Threat model, authn/authz, hardening, NDPA, audit, secrets |
| [database/erd.md](database/erd.md) | ERD by domain, table catalogue, constraints, indexes |
| [architecture/adr/](architecture/adr/README.md) | ADR-0001 … ADR-0010 |

## 1. Assumptions (secure defaults — change if wrong)

| # | Assumption | Impact if changed |
|---|---|---|
| A1 | Working brand name is **Servora** (`PLATFORM_NAME` env var) | Cosmetic |
| A2 | Order status `CANCELLED` is added for unpaid, expired orders | Small |
| A3 | Wallets are closed-loop, non-withdrawable, no P2P transfers; customer wallets ship behind a feature flag, **off** in production until regulatory confirmation | Regulatory |
| A4 | Agents get **discounted pricing at point of sale** by default; post-sale and referral commissions are also supported via rules | Pricing model |
| A5 | WhatsApp payments use hosted checkout links or a signed web confirmation for wallet debits; no PINs in chat (ADR-0009) | UX |
| A6 | First VTU/bills aggregator adapter targets VTpass (public sandbox); others are added via the same interface | Vendor |
| A7 | SMS vendor: Termii adapter first; email via SMTP (any provider) | Vendor |
| A8 | Hosting region undecided; architecture is cloud-agnostic (Docker + managed PostgreSQL/Redis/S3) | NDPA transfer assessment |
| A9 | Assisted services are paid upfront (service fee + government/partner fees itemised); refunds per a published policy if rejected before submission to the authority | Business |
| A10 | Customer and agent portals share one Next.js app; admin is a separate app (ADR-0007) | Small |

## 2. Phases

Each phase ends with: summary, files created/modified, test results, outstanding items, required credentials, decisions. **A phase is not started until the previous one's critical tests pass.**

### Phase 1 — Foundation ✅ complete ([report](phase-reports/phase-1.md))

**Scope**
1. Monorepo scaffold: pnpm workspaces, strict TypeScript (`strict`, `noUncheckedIndexedAccess`), ESLint (with module-boundary rules), Prettier, `.editorconfig`, `.gitignore`, gitleaks config.
2. `apps/api`: NestJS bootstrap with `/api/v1` prefix, Zod-validated config (fails fast; forbids mock adapters outside dev/test), pino logging with redaction and correlation IDs, problem-JSON exception filter, Helmet, CORS, Redis-backed throttler, health checks, Swagger at `/api/docs` (disabled in production unless authenticated).
3. `packages/shared`: `Money` (bigint kobo + bps), Nigerian phone normalisation and network-prefix hints, shared enums and Zod schemas.
4. Prisma schema for the **whole** data model in [erd.md](database/erd.md) (so later phases don't churn foundational tables), initial migration plus raw-SQL migration for CHECKs, append-only triggers, the deferred ledger balance trigger, and partial indexes.
5. Seed script: roles, permissions, role-permission matrix, system ledger accounts, service categories/services, bootstrap super admin (credentials from env, forced password change + TOTP enrolment).
6. Auth module: register (phone/email), phone OTP verification (SMS adapter + mock), login, refresh rotation with reuse detection, logout/logout-all, password reset, staff TOTP enrolment/verification, step-up tokens, cookie + CSRF support.
7. RBAC: `PermissionsGuard`, `@RequirePermissions`, `@Public`, ownership helpers; audit-log service (transactional).
8. Docker: `docker-compose.yml` for PostgreSQL, Redis, MinIO, Mailpit; API Dockerfile (multi-stage, non-root).
9. CI workflow (GitHub Actions): install, lint, typecheck, unit + integration tests with Postgres/Redis services, gitleaks.

**Tests / acceptance**
- Unit: Money arithmetic & rounding, phone validation, config validation (mock adapter rejected in production).
- Integration: migrations apply cleanly; DB rejects unbalanced ledger transaction, ledger UPDATE/DELETE, negative wallet balance.
- API: register/login/refresh/reuse-detection/logout; OTP throttling; staff without TOTP cannot access admin routes; **unauthorised administrator action → 403 and audit entry** (critical scenario 9); validation errors return problem JSON.

### Phase 2 — Core infrastructure ✅ complete ([report](phase-reports/phase-2.md))

**Scope**: catalogue & pricing (admin CRUD with maker–checker publish), orders + state machine + idempotency middleware, payments (Paystack + Monnify adapters, initialise/verify/webhooks/sweeper), ledger service + wallet service (funding, debit with PIN, credit, reversal), refunds, transactional outbox + relay, BullMQ setup (queues, DLQ, backoff, job IDs), admin queue endpoints (in place of Bull Board, see report), reconciliation skeleton, nightly ledger invariant job.

**Tests / acceptance** (critical scenarios)
- (1) Successful payment → order PAID → fulfilment job enqueued exactly once (fulfilment via mock VTU here).
- (2) Failed/abandoned payment → order stays PENDING_PAYMENT → CANCELLED on expiry; no ledger postings.
- (3) Duplicate webhook (same event id, and same reference with different event id) → applied once.
- (4) Duplicate order submission with same Idempotency-Key (sequential and concurrent) → one order.
- (6) Refund to wallet and to original method → ledger balanced, order REFUNDED, cannot over-refund.
- (7) Insufficient wallet balance → 422, no partial postings.
- (8) 50 concurrent debits on one wallet → final balance exact, never negative, no deadlocks.
- Webhook signature: tampered body/invalid signature rejected; frontend "success" redirect alone never marks paid; amount mismatch flagged.

### Phase 3 — Digital services ✅ complete ([report](phase-reports/phase-3.md))

**Scope**: VTU/bills provider adapter (sandbox) + mock; airtime (network detection hint, min/max), data (plan sync job + cached catalogue + admin overrides), electricity (DisCo list, prepaid/postpaid, meter verification with cache, encrypted token storage and delivery), cable TV (DStv/GOtv/StarTimes, smartcard verification, bouquet catalogue, renew vs change). Fulfilment worker with requery schedule, provider failover after confirmed failure, REQUIRES_REVIEW handling, admin requery/resolve actions, provider float tracking and low-balance alerts.

**Tests / acceptance**
- (5) Provider timeout → requery (no second purchase) → SUCCESS / FAILED+refund / REQUIRES_REVIEW after bounded attempts.
- Adapter contract tests against recorded sandbox fixtures; response-mapping unit tests (ambiguous → UNKNOWN).
- End-to-end in sandbox for each service when credentials are available.

### Phase 4 — Customer channels ✅ complete ([report](phase-reports/phase-4.md))

**Scope**
- `packages/ui` design system (shadcn/ui, Tailwind tokens, WhatsApp-green accent with AA contrast, light/dark).
- `apps/web`: home, auth pages, dashboard, airtime, data, electricity, cable TV, wallet, transactions, order details + receipt (PDF), profile, support. TanStack Query, React Hook Form + Zod, loading/empty/error states, mobile-first.
- WhatsApp: webhook verify + signature, inbound dedupe, Redis state machine, flows for menu items 1–9, hosted payment links, signed wallet confirmation links, order tracking, template messages for receipts/status, human handover to support inbox, session expiry, error recovery ("reply MENU").
- Notifications module: templates, WhatsApp/SMS/email/in-app, user preferences, dedupe.

**Tests / acceptance**: WhatsApp webhook tests (verification, bad signature, duplicates, each flow via simulated payloads, expiry, handover); Playwright e2e for buy-airtime/data/electricity/cable with mock providers and Paystack test mode; accessibility checks (axe) on key pages.

### Phase 5 — Business (assisted) services ✅ complete ([report](phase-reports/phase-5.md))

**Scope**: service-request engine & workflow state machine, CAC (business name / LTD) forms and document requirements, NIN assistance (enrolment / modification **through licensed NIMC partners only**, field encryption), affidavits (types, legal review, commissioner assignment), partners & assignments (partner portal pages), documents (presigned uploads, quarantine, malware scan, presigned downloads, access logging), status timeline notifications, final document delivery, clear "intermediary" disclaimers.

**Tests / acceptance**: (10) failed document upload (wrong type, oversize, scan failure, expired URL) handled without orphaned records; workflow transition guards; CAC cannot be COMPLETED without official reference + certificate; staff document access is permission-checked and audited.

### Phase 6 — Commercial features ✅ complete ([report](phase-reports/phase-6.md))

**Scope**: agent registration → verification → approval; agent tiers and pricing; agent wallet funding (incl. Monnify reserved accounts); agent portal (dashboard, buy for customers, sales reports, commissions, referrals); commission rules admin with preview; referral tracking; corporate accounts (organisations, members, consolidated wallet/billing, statements).

**Tests / acceptance**: commission calculations (flat, bps, caps, tier overrides, effective dates) unit-tested; commission reversal on refund; referral attribution; agent cannot see other agents' data.

### Phase 7 — Administration & production ✅ complete ([report](phase-reports/phase-7.md))

**Scope**: complete admin dashboard (overview KPIs, all listed pages, filters/pagination/date ranges/CSV export, confirmations, maker–checker UI), reports & analytics (revenue, margins, provider performance, agent performance), security testing (OWASP ZAP baseline, dependency audit, authz matrix tests), k6 load tests for purchase and webhook paths, production Dockerfiles for web/admin, Nginx config (TLS, HSTS, rate limits, admin allow-list), monitoring/alerting, backup & restore scripts and runbook, deployment guide, NDPA artefacts (privacy notice template, retention schedule, DSR procedure).

**Tests / acceptance**: full regression; load test targets (initial): p95 < 300 ms for catalogue/order APIs at 100 RPS, webhook ingestion 200 RPS without loss; restore drill documented with timings.

## 3. External credentials & accounts required

| Integration | Needed for | Environment |
|---|---|---|
| Paystack test + live secret keys | Payments, refunds, webhooks | Phase 2 |
| Monnify sandbox + live API key, secret, contract code | Payments, reserved accounts | Phase 2 / 6 |
| VTU/bills aggregator sandbox + live keys (e.g. VTpass) and funded float | Airtime, data, electricity, cable | Phase 3 |
| Meta Business account, WhatsApp Business phone number, app secret, permanent access token, verify token, approved templates | WhatsApp bot | Phase 4 |
| SMS vendor API key and approved sender ID | OTP, notifications | Phase 1 (mock until provided) |
| SMTP / transactional email credentials and verified domain | Email notifications | Phase 4 |
| S3-compatible bucket + KMS/encryption keys | Documents | Phase 5 |
| Partner agreements: accredited CAC agent(s), licensed NIMC front-end partner(s), legal practitioners/commissioners | Assisted services | Phase 5 |
| Domain, TLS, hosting account, managed PostgreSQL/Redis | Deployment | Phase 7 |

Until credentials exist, the corresponding adapters run in **mock mode in development/test only** and are listed as "awaiting credentials" in each phase report.

## 4. Decisions needed from the business

1. **Wallet regulation (A3)**: confirm with counsel whether customer stored-value wallets need a CBN licence or a licensed partner before enabling them in production.
2. **WhatsApp payment UX (A5)**: approve link-based payment/confirmation (recommended) versus anything that would collect PINs in chat (not recommended).
3. **Agent economics (A4)**: discount at point of sale vs post-sale commission as the default; initial tier structure.
4. **Vendors (A6, A7)**: which VTU/bills aggregator(s) you have or will sign with.
5. **Hosting region (A8)** for NDPA cross-border transfer assessment.
6. **Brand name (A1)**.

## 5. Risks

| Risk | Mitigation |
|---|---|
| Provider ambiguous outcomes → double delivery or lost money | Requery-before-retry, unique request IDs, REQUIRES_REVIEW queue, daily provider reconciliation |
| Ledger hot-account contention at scale | Sharded system accounts (ADR-0008) once measured |
| WhatsApp template approval delays | Design bot to work inside the 24 h window; submit templates early in Phase 4 |
| Regulatory exposure (wallets, NIN, legal services) | Feature flags, partner-only workflows, disclaimers, legal review before launch |
| Scope size | Strict phase gates; each phase ships tested, usable increments |
