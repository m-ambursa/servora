# Phase 7 report: administration and production

Status: **complete in code, tests and documentation.**

- **Regression:** the full suite passes, including the new admin console browser tests (desktop,
  mobile and an accessibility scan of every page in both themes). Lint, format, typecheck and
  production builds are clean.
- **Load:** the targets are met with wide margins. Catalogue p95 is 7.6 ms and orders p95 is
  16.9 ms at 100 req/s. 12,001 webhooks were accepted at 200 req/s, with none lost or duplicated.
- **Restore drill:** a 2.3 GB, 5-million-row database was backed up and restored to an identical
  copy in 54.7 s, with timings recorded.
- **Production stack:** built and run end to end in the sandbox, with self-signed certificates and
  no outbound network. **It has not been deployed to real infrastructure.** No domain, host or
  production credentials exist yet (see §4).

Design: [ADR-0018](../architecture/adr/0018-administration-and-production.md).
Operations: [deployment](../operations/deployment.md) · [monitoring](../operations/monitoring.md) ·
[runbook](../operations/runbook.md) · [backups](../operations/backup-restore.md) ·
[load testing](../operations/load-testing.md) · [security testing](../operations/security-testing.md).
Compliance: [privacy notice template](../compliance/privacy-notice-template.md) ·
[retention schedule](../compliance/retention-schedule.md) · [DSR and breach procedure](../compliance/dsr-procedure.md).

## 1. Completed work

### Admin console (`apps/admin`)

The console is a separate Next.js app on its own host. Access control works like this:

- Sign-in requires MFA.
- Navigation and actions follow the signed-in role's permissions.
- Pages carry a nonce CSP, `no-store` and `noindex`.

It has 22 pages: an overview plus 21 sections.

- **Overview:** today, the last 7 days, and what needs attention.
- **Customers, Staff, Agents and Businesses.**
- **Orders, Payments, Refunds and Wallets.**
- **Catalogue:** services and products, the price history, provider routes, and maker–checker
  price proposals.
- **Providers:** balances, float detail, alert levels, recorded top-ups, catalogue sync, and
  enabling or disabling a provider.
- **Commissions:** rules and payouts.
- **Service requests and Partners:**
  - claim, move, assign and withdraw requests
  - step-up reveal of sensitive fields
  - document download with a reason
  - customer-visible notes
  - partner portal accounts
- **Support.**
- **Approvals:** a queue where nobody can approve their own request.
- **Ledger and Reconciliation.**
- **Jobs:** queues and dead letters with retry.
- **Settings.**
- **Audit log:** filters by action prefix, actor, entity, outcome and Lagos date range (at most
  92 days).
- **Reports:** revenue and margin, providers and agents, with CSV.

Every list has filters, pagination and date ranges where relevant. Every destructive or money
action goes through one confirmation component, which:

- asks for a reason
- handles step-up: `STEP_UP_REQUIRED` → code prompt → automatic retry
- sends an idempotency key where the endpoint takes one

### Reports and analytics (`apps/api/src/modules/reports`)

- **Overview KPIs.**
- **Revenue:** sales, fees, margin and commission by Lagos day and by service. Money figures come
  from ledger movements, so reversals are reflected.
- **Provider performance:** attempts, success rate over settled attempts, and unknown or pending
  outcomes.
- **Agent performance.**
- Every report has a CSV export, which needs `reports:export`.

### Security testing

All three run in CI:

- **Authorisation matrix:** a new test enumerates every route from Nest metadata (more than 150)
  and checks it against every role.
  - It found that approvals accepted customers' requests as far as validation. They now return
    `403` thanks to the new `@StaffOnly` guard.
  - Permission denials are audited.
- **`pnpm audit`:** clean. An `effect` override clears an advisory that arrives via Prisma.
- **OWASP ZAP baseline:** web, admin and API all scan with **0 failures**. It drove these fixes:
  - a nonce CSP for the customer web app
  - `method="post"` on every form
  - a tighter API CSP
  - a JSON 404 with security headers for unknown paths

### Load tests (`loadtest/`)

- k6 scripts cover catalogue and orders at 100 req/s, and webhooks at 200 req/s with a database
  loss check afterwards. Results are in §3.
- Two fixes came out of them:
  - Webhooks were being throttled by the global per-IP limit.
  - Signed webhooks for an unknown payment reference retried until they were dead-lettered. They
    are now closed with an error and no money moves.

### Production deployment

- **Images:**
  - API and worker: one image.
  - Web and admin: `infra/docker/next-app.Dockerfile`, using Next's standalone output.
  - All run multi-stage, non-root, under tini, with a healthcheck.
  - An optional build secret supports building behind a TLS-inspecting proxy.
- **Stack:** `infra/docker-compose.prod.yml` contains PostgreSQL, Redis (AOF, `noeviction`,
  password), ClamAV, a one-shot `migrate` release step, api, worker, web, admin and nginx. An
  optional monitoring profile adds Prometheus and Alertmanager.
  - Containers are read-only with all capabilities dropped, except the few the database images
    need.
  - Logs rotate.
- **nginx:**
  - TLS 1.2/1.3 with HSTS for two years; unknown hosts are refused at the TLS handshake.
  - It overwrites `X-Forwarded-For`, so clients cannot choose the IP the apps see.
  - It re-resolves Docker DNS, so a recreated container does not cause 502s. The smoke test found
    this problem and the fix was verified.
  - Per-IP limits: general traffic, logins at 10/min, and webhooks at 300/s.
  - The admin host sits behind an allow-list; webhooks are accepted on the customer host only.
  - The metrics path and the dev-only storage path return 404 at the edge.
- **Monitoring:** `GET /api/v1/health/metrics` is token-protected and returns 404 when unset.
  - It serves 14 gauge families built on each scrape from PostgreSQL and the queues: backlogs,
    stuck orders, refunds, provider float and the ledger check.
  - There are 12 Prometheus alert rules (validated with `promtool`), each linked to a runbook
    section.
- **Backups:** `scripts/ops/backup.sh`, `restore.sh` and `restore-drill.sh`.
  - Each backup has a checksum, a manifest (exact row counts, ledger totals and invariants) and
    optional `age` encryption.
  - Restores go only into an empty database and re-verify the ledger.

### NDPA

- **Privacy notice template:** see the compliance links above.
- **Retention schedule:** every table has a period and a method.
- **DSR and breach procedure:** includes the 30-day answer deadline and NDPC notification within
  72 hours.
- **Retention is enforced by code** for operational data. A nightly `ops.retention` job deletes, in
  batches, and audits the counts:
  - OTPs after 30 days
  - ended sessions after 90 days
  - idempotency keys after expiry
  - published outbox events after 30 days
  - notifications after 180 days
  - WhatsApp messages after 12 months
  - processed webhooks after 13 months

  Financial and statutory records are never deleted automatically.
- **Access requests:** `scripts/ops/dsr-export.sql` exports one user's data as JSON. It is
  read-only, leaves out secrets, and lists encrypted fields by name only. It was tested on real
  e2e data.

### Smaller fixes

- **Env files:** `KEY=` (empty) now means unset. Docker env files previously failed validation on
  blank optional URLs.
- **Providers list:** the admin providers endpoint returns kobo as strings. A raw bigint broke JSON
  serialisation.
- **Approvals list:** it returned 500 because it selected a name field from the wrong table.
- **Dark mode:** contrast on the danger buttons is fixed with a `--danger-foreground` token.

## 2. Files

| Area | Files |
| --- | --- |
| Admin console | `apps/admin/**` (new app, Playwright config and e2e) |
| API | `modules/reports/`, `modules/retention/`, `modules/health/metrics.service.ts` + `health.controller.ts`, `rbac/permissions.guard.ts` + `@StaffOnly`, `approvals`, `admin.controller.ts` (audit search), `app.factory.ts` (CSP, JSON 404), webhook controllers, `payments.service.ts`, `config/env.schema.ts` |
| Tests | `test/authz-matrix`, `admin-console`, `reports`, `metrics`, `retention`, `security-headers` (`*.int.test.ts`), `test/support/routes.ts`, `env.schema.spec.ts` |
| Web | `src/proxy.ts` (CSP), forms `method="post"`, `next.config.ts` (standalone builds) |
| Infra | `infra/docker-compose.prod.yml`, `infra/docker/next-app.Dockerfile`, `infra/nginx/**`, `infra/monitoring/**`, `infra/env/*.example`, `apps/api/Dockerfile`, `.dockerignore` |
| Scripts | `scripts/ops/` (backup, restore, drill, snapshot, DSR export), `scripts/security/` (ZAP), `loadtest/` |
| CI | `.github/workflows/ci.yml`: admin e2e job; security job (audit, ZAP) |
| Docs | `docs/operations/*`, `docs/compliance/*`, ADR-0018, `security.md`, `development.md`, this report |

## 3. Tests run and results

| Suite | Result |
| --- | --- |
| Lint, format, typecheck (all packages) | Clean |
| `@servora/shared` unit | 87 passed |
| API unit | 100 passed |
| API integration (20 files, including the authorisation matrix) | 207 passed |
| Web e2e (Playwright: desktop, mobile, axe) | 17 passed |
| Admin e2e (maker–checker price change, role-gated mobile nav, axe on 25 pages × 2 themes) | 5 passed |
| Production builds (api, web, admin; Docker images) | Built |
| OWASP ZAP baseline (web, admin, API) | 0 failures |
| `pnpm audit --audit-level high` | No advisories |
| `promtool check rules` | 12 rules OK |

### Load (targets from the plan)

| Path | Load | p95 | Errors | Target |
| --- | --- | ---: | ---: | --- |
| Catalogue | 100 req/s mixed | 7.6 ms | 0 % | < 300 ms ✅ |
| Orders | (same run) | 16.9 ms | 0 % | < 300 ms ✅ |
| Webhook ingestion | 200 req/s, 60 s | 3.9 ms | 0 % | No loss ✅ (12,001 sent, stored and processed; no duplicates) |

These ran with one API process and one worker on a 4-CPU sandbox. The worker drains about
100 webhooks/s, so sustained bursts need more workers; see the deployment guide.

### Restore drill

| Step | Seconds |
| --- | ---: |
| Fingerprint source | 1.0 |
| Backup (2.3 GB → 361 MB) | 31.8 |
| Create empty database | 0.1 |
| Restore (4 jobs) + verify | 20.9 |
| Compare with source | 0.8 |
| **Total** | **54.7** |

The result was **identical** (5,029,113 rows in 50 tables), with no ledger issues. The failure
paths behaved as intended:

- A non-empty target was refused.
- A tampered file was refused.
- An `age`-encrypted round trip succeeded.

### Production stack

The stack was run in the sandbox with self-signed certificates and no outbound network. Results:

| Check | Result |
| --- | --- |
| Migrations | Ran, then `migrate` exited 0; api, worker, web, admin and nginx all healthy |
| HTTP → HTTPS | 301 |
| Login page | 200, with HSTS and a nonce CSP |
| API via nginx | 200 |
| Metrics | 404 via nginx; 200 internally with the token |
| Unsigned webhook | 401 |
| Webhook path on the admin host | 404 |
| Unknown TLS host | Handshake refused |
| 25 rapid logins | 10 reached the API (401), 15 got 429 |
| Admin host from a non-listed IP | 403 |
| API recreated behind a running nginx | Still served (DNS re-resolution) |
| Prometheus | Scraped the API (`up=1`) |

## 4. Outstanding items and what is needed

| Item | Needed from the business |
| --- | --- |
| **Deploy to real infrastructure** | Host or cloud account in the chosen region (NDPA transfer assessment), two DNS names, TLS, the office/VPN IPs for the admin allow-list, an off-host backup location, an alert email or chat webhook |
| Production credentials | Paystack and Monnify live keys, VTpass and/or VMonie live keys (VMonie has no sandbox), Termii sender ID, Meta WhatsApp (approved templates), SMTP, S3 bucket |
| Legal review | Privacy notice, retention periods (AML ≥ 5 years, tax 6 years assumed) and the DSR procedure; NDPC registration; the wallet licensing question (plan §4 item 1) |
| After go-live | SSL Labs test; ZAP baseline against the real hosts; a load test against staging hardware; the first monthly restore drill on a production-sized copy |

These follow-ups are known and documented:

- **Erasure tooling:** pseudonymising a closed account is a reviewed manual procedure for now.
- **Re-consent:** there is no flow yet to re-ask existing customers when the privacy notice version
  changes.
- **`effect` override:** remove it from `pnpm-workspace.yaml` when Prisma ships a fixed range.
- **ZAP warning:** the API's remaining 10055 warning (`style-src`, on the `/api` path) was fixed
  after the last scan, and is covered by a test, but the scan has not been rerun.

## 5. Decisions made

See ADR-0018. In short:

- The console is a separate, allow-listed app.
- Authorisation is tested from route metadata.
- Metrics are computed when scraped, with no client library.
- Deployment is Compose plus nginx.
- Backups are logical dumps with a fingerprint manifest, and restores go only into an empty
  database.
- Operational data is purged automatically; financial and statutory records are handled by
  documented procedure.
