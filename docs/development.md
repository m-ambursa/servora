# Local development

## Prerequisites

- Node.js 22 (`.nvmrc`), pnpm 10 (`corepack enable`)
- PostgreSQL 16 and Redis 7 — easiest via `docker compose up -d` (also starts MinIO and Mailpit for later phases)

## First run

```bash
pnpm install
cp .env.example apps/api/.env
# Fill in the generated secrets:
#   JWT_ACCESS_SECRET  -> openssl rand -base64 48
#   ENCRYPTION_KEY     -> openssl rand -base64 32
#   HMAC_KEY           -> openssl rand -base64 32
#   BOOTSTRAP_ADMIN_EMAIL / BOOTSTRAP_ADMIN_PASSWORD (min 12 chars)
pnpm --filter @servora/shared build
pnpm --filter @servora/api prisma:deploy     # apply migrations
pnpm --filter @servora/api db:seed           # roles, permissions, ledger accounts, catalogue, first admin
pnpm --filter @servora/api build && pnpm --filter @servora/api start
```

- API: <http://localhost:4000/api/v1> — Swagger UI at <http://localhost:4000/api/docs> (OpenAPI JSON at `/api/docs/openapi.json`)
- Health: `/api/v1/health/live`, `/api/v1/health/ready`
- `pnpm --filter @servora/api dev` rebuilds with `tsc --watch` and restarts with `node --watch`.

With `SMS_PROVIDER=mock` no SMS is sent; OTPs are only held in memory by the mock sender (and never logged in plaintext). For manual testing, use the integration test helpers or temporarily configure a real Termii sandbox key.

### First admin sign-in

1. `POST /api/v1/auth/login` with the bootstrap email/password → `pending.passwordChange: true`.
2. `POST /api/v1/auth/password/change`.
3. `POST /api/v1/auth/mfa/totp/setup` → scan `otpauthUri` in an authenticator app.
4. `POST /api/v1/auth/mfa/totp/enable` with a code → store the recovery codes.
5. Admin endpoints are now available; sensitive ones also need `POST /api/v1/auth/step-up` within the last 5 minutes.

## Background worker (Phase 2)

Payments, fulfilment, refunds and the sweeper run in a separate process from the same build:

```bash
pnpm --filter @servora/api start:worker      # or: docker compose --profile app up worker
```

The API only writes outbox rows. The worker relays them to BullMQ queues and runs the handlers. Without a running worker:
- Paid orders stay `PAID`.
- Webhooks are stored but not applied.

Queue status is at `GET /api/v1/admin/jobs/queues` (`jobs:read`).

### Payments in development

- Set `PAYSTACK_SECRET_KEY` to a Paystack **test** key (`sk_test_…`), then point the dashboard webhook URL at `<API>/api/v1/webhooks/paystack` (use a tunnel such as `cloudflared` locally).
- With no key, `POST /orders/:id/pay` returns 503 `PAYMENT_GATEWAY_NOT_CONFIGURED`. There is no fake gateway (ADR-0012).
- Monnify works the same way with `MONNIFY_*` and webhook path `/api/v1/webhooks/monnify` (sandbox validation pending).

### Selling a service

Services are seeded inactive. A product can only be ordered when all of these hold:
1. The service is active (`PATCH /admin/catalogue/services/:id`).
2. The product has an approved price (`POST /admin/catalogue/products/:id/pricing`, then a second admin approves under `/admin/approvals`).
3. The product has a route to an active provider (`PUT /admin/catalogue/products/:id/routes/:providerId`).
4. A provider adapter for that provider is registered (VTpass when its keys are set, or the development mock).

Otherwise orders return 422 `SERVICE_UNAVAILABLE`.

### VTU and bills in development (Phase 3)

Without VTpass keys, use the mock provider:

```bash
# apps/api/.env
VTU_MOCK_ENABLED=true
```

Then, as a super admin:
1. Activate the services (`PATCH /admin/catalogue/services/:id` with `isActive: true`).
2. `POST /admin/providers/catalogue-sync` creates products and routes from the provider. New products have no price and are hidden from `GET /services/:id/products`.
3. Price them in bulk: `POST /admin/catalogue/pricing/bulk` (for example `{"serviceId": "...", "audience": "CUSTOMER", "mode": "DISCOUNT_BPS", "bps": 100, "reason": "..."}`), then a second admin approves under `/admin/approvals`.
4. Electricity and cable need `POST /services/verify-customer` before ordering (the answer is cached for `CUSTOMER_VERIFICATION_TTL_SECONDS`).

The mock's behaviour depends on the last four digits of the phone, meter or smartcard number:

| Ending | Behaviour |
|---|---|
| `0001` | Purchase fails |
| `0002` | Timeout; the requery finds it delivered |
| `0003` | Pending; the requery finds it delivered |
| `0000` | Customer verification fails |
| anything else | Delivered (prepaid electricity returns a `MOCK-…` token) |

With VTpass sandbox keys, set the three `VTPASS_*` keys and enable the `VTPASS` provider (`POST /admin/catalogue/providers/:id/status`, step-up). The integration tests run the real VTpass adapter against a local fake server (`apps/api/test/support/fake-vtpass.ts`).

### VMonie

VMonie (ADR-0016) is the bills provider in use for airtime, data, electricity and cable TV. **It has no sandbox**: never put a VMonie key in a development `.env` unless you mean to spend real money. Locally, use the mock provider; the integration tests drive the real VMonie adapter against a local fake server (`apps/api/test/support/fake-vmonie.ts`).

For staging/production:
1. Set `VMONIE_API_URL` (from VMonie), `VMONIE_API_KEY` (`vmk_live_…`) and `VMONIE_WEBHOOK_SECRET` (`whsec_…`). The API refuses to start with a key but no URL or secret.
2. In the VMonie dashboard, set the webhook URL to `https://<api-host>/api/v1/webhooks/vtu/vmonie` and send a test event. If the IP allowlist is on, add the API/worker egress IPs.
3. Fund the VMonie wallet, run a catalogue sync (`POST /admin/providers/catalogue-sync`), approve prices, then enable the `VMONIE` provider (step-up).
4. Commission is credited by VMonie later as a separate wallet entry; orders settle at `totalMinor` (what the wallet was charged). See ADR-0016 for reconciling commission.

## Checks (same as CI)

```bash
pnpm lint && pnpm format:check && pnpm typecheck
pnpm test               # unit tests
pnpm test:integration   # API + database tests against real PostgreSQL/Redis
pnpm build
```

Integration tests need a PostgreSQL role that can `CREATE DATABASE` (`TEST_DATABASE_ADMIN_URL`, default `postgresql://servora:servora@localhost:5432/postgres`). They build a migrated template database once and give every test file its own clone, so they never touch your development data.

## Database changes

```bash
# edit apps/api/prisma/schema.prisma, then:
pnpm --filter @servora/api exec prisma migrate dev --name <change>
```

Constraints Prisma cannot express (CHECKs, triggers) go in a hand-written SQL migration. Never edit a migration that has been applied in a shared environment; add a new one.

## Auth modes

- **Browsers**: tokens in HttpOnly cookies; send `credentials: 'include'` and the `csrfToken` from the login/refresh response as `X-CSRF-Token` on every non-GET request. Serve the web apps and API from the same site (e.g. Nginx proxying `/api` on the app domain).
- **Other clients**: send `X-Auth-Mode: bearer` to receive tokens in the response body; use `Authorization: Bearer …`.

## Customer web app (Phase 4)

```bash
pnpm --filter @servora/shared build
pnpm --filter @servora/web dev            # http://localhost:3000, proxies /api/v1 to API_ORIGIN
```

- The browser only talks to the web origin. `next.config.ts` rewrites `/api/v1/*` to `API_ORIGIN`
  (default `http://localhost:4000`), so the API's HttpOnly cookies stay first-party. `API_ORIGIN`
  is read at **build** time for `next build`.
- `NEXT_PUBLIC_WHATSAPP_NUMBER` (e.g. `2348012345678`) shows "Chat on WhatsApp" links.
- To buy in development, run the API **and the worker** with `VTU_MOCK_ENABLED=true`, prepare the
  catalogue as described above, and set a Paystack test key. Without a gateway key, card payment
  returns 503 and the order page says so; wallet payment works once the wallet is enabled
  (`wallets.customer.enabled`), funded and a PIN is set.
- Accounts created on WhatsApp have no usable password: use "Forgot password" to set one.

### End-to-end tests

```bash
pnpm --filter @servora/web exec playwright install chromium   # once, if no browser is installed
pnpm --filter @servora/web e2e
```

The script builds shared, the API and the web app, then Playwright starts the stack in
`apps/web/e2e/support/stack.mjs`:
- It recreates a throwaway database `servora_e2e` (from `TEST_DATABASE_ADMIN_URL`), applies the
  migrations and seed.
- `prepare.mjs` activates the services, syncs the mock VTU catalogue, publishes prices and creates
  three test customers.
- It starts a **fake Paystack** (REST API, a hosted checkout page with Pay/Cancel, and signed
  webhooks), then the API (port 4100) and worker. Next runs on port 3100.

The specs cover buying airtime (card), data (wallet + PIN), electricity (verify, card, token
reveal) and cable (verify, renew from wallet), a cancelled checkout, sign-in redirects, the
registration form, CSRF recovery after a reload, and axe WCAG 2.1 A/AA audits of every page in
light and dark, on mobile and desktop.

## WhatsApp bot (Phase 4)

With `WHATSAPP_PROVIDER=mock` nothing is sent. Replies are recorded in memory and logged as
`[MOCK WHATSAPP] to=…1234 kind=list`. Every inbound and outbound message is stored in `messages`.

To drive the bot by hand, sign a payload with your `WHATSAPP_APP_SECRET` and post it:

```bash
BODY='{"object":"whatsapp_business_account","entry":[{"changes":[{"value":{"contacts":[{"wa_id":"2348031234567","profile":{"name":"Test User"}}],"messages":[{"id":"wamid.dev1","from":"2348031234567","timestamp":"'"$(date +%s)"'","type":"text","text":{"body":"hi"}}]}}]}]}'
SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$WHATSAPP_APP_SECRET" | cut -d' ' -f2)"
curl -s -X POST localhost:4000/api/v1/whatsapp/webhook -H 'Content-Type: application/json' -H "X-Hub-Signature-256: $SIG" -d "$BODY"
```

Use a new message `id` for every message (ids are de-duplicated). The worker must be running.
Tapped buttons or list rows are `"type":"interactive","interactive":{"type":"button_reply","button_reply":{"id":"x:confirm","title":"…"}}`.

**Connecting Meta (when credentials arrive)**
1. Set `WHATSAPP_PROVIDER=meta` and the phone number id, permanent access token, app secret and
   verify token.
2. In the Meta app, set the callback URL to `<API>/api/v1/whatsapp/webhook` with the same verify
   token, and subscribe to the `messages` field.
3. Get these templates approved (body parameters in order):

| Template | Parameters |
|---|---|
| `payment_received` | order number, total |
| `order_completed` | service, total, order number |
| `electricity_token` | order number, token, units |
| `order_failed` | order number, total |
| `refund_completed` | refund amount, order number |
| `service_request_update` | request number, service title |

Outside Meta's 24-hour customer-service window the bot can only send these templates; staff
replies from the support inbox are refused there (422 `WHATSAPP_WINDOW_CLOSED`).

## Business services and documents (Phase 5)

**Trying it locally**
1. Open the assisted services and give each option a price (admin API, or SQL in development):
   `UPDATE services SET is_active = true WHERE kind = 'ASSISTED';`, then add a `FIXED` customer
   price per product (`POST /api/v1/admin/catalogue/products/:id/pricing`, maker–checker as for other services).
2. Start a request at `http://localhost:3000/requests`, upload documents, accept the notice and pay.
3. A service manager claims and assigns it (`/api/v1/admin/service-requests/:id/claim` and
   `/assign`, see Swagger). The partner works in the portal at `/partner`.

**Partners**: create the partner (`POST /admin/partners`), then the portal account
(`POST /admin/partners/:id/portal-account`, step-up required). This returns a one-time temporary
password. On first sign-in the partner chooses a new password and sets up an authenticator app
(`/security`), then signs in with a code every time.

**Local storage and the mock scanner** (`STORAGE_PROVIDER=local`, `SCANNER_PROVIDER=mock`):
files go under `STORAGE_LOCAL_DIR` (`apps/api/var/storage`, git-ignored), through HMAC-signed URLs at
`/api/v1/storage/local/…`. Set `STORAGE_PUBLIC_URL` to the origin the browser uses. Behind the
web app's proxy that is the web origin. Any file containing `EICAR-STANDARD-ANTIVIRUS-TEST-FILE`
is reported as infected. Files containing `SERVORA-MOCK-SCANNER-ERROR` make the scan fail, to
exercise retries. Both adapters refuse to start in staging/production.

**Production storage (S3-compatible)**
- Bucket private, versioning optional. Set `S3_SSE=aws:kms` plus `S3_KMS_KEY_ID`, or `AES256`.
- CORS for the web origin, so browsers can upload and download directly:

```json
[{ "AllowedOrigins": ["https://app.example.com"], "AllowedMethods": ["PUT", "GET", "HEAD"],
   "AllowedHeaders": ["content-type", "x-amz-*"], "MaxAgeSeconds": 600 }]
```

- Lifecycle rule: expire objects under `quarantine/` after 1 day. The sweeper already removes
  abandoned uploads; this is a backstop.
- IAM for the API/worker key: `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject`, `s3:CopyObject`
  (via PutObject) and `kms:GenerateDataKey`/`kms:Decrypt` on the key. Nothing else.

**ClamAV**: run `clamd` next to the worker (for example the `clamav/clamav` image, port 3310)
and set `SCANNER_PROVIDER=clamav`, `CLAMAV_HOST`, `CLAMAV_PORT`. Keep `freshclam` updating
signatures. If clamd is down, scans retry and then fail closed: the document is rejected and the
customer is asked to upload again.

## Agents, commissions and business accounts (Phase 6)

**Agents**: a customer applies at `/agent`. Staff approve with `POST /api/v1/admin/agents/:id/approve`
(`agents:approve` + step-up; see Swagger). Agents only see products that have an **AGENT price**:
add `audience: AGENT` pricing rows (optionally per tier) through the normal maker–checker pricing
flow. There is no fallback to customer prices.

**Commission rules**: `POST /api/v1/admin/commissions/rules/preview` shows what a rule would pay,
which rule it replaces and margin warnings. `POST /admin/commissions/rules` (step-up) only
requests the rule; a second person approves it under `/admin/approvals`. Rules are never edited:
add a new one with a later start, or retire the old one. Settings:
- `commissions.hold_hours` (default 24; 0 credits at once). Credits run every 10 minutes
  (`commission.release`).
- `referrals.window_days`: how long after sign-up referral commission is earned.

**Business accounts**: open one at `/business`. Staff verify it with
`POST /api/v1/admin/organizations/:id/verify` (`customers:manage` + step-up), which creates the
business wallet. `wallets.organization.enabled` turns business wallets off entirely.

**Reserved accounts (bank-transfer funding)** use Monnify (`MONNIFY_API_KEY`, `MONNIFY_SECRET_KEY`,
`MONNIFY_CONTRACT_CODE`, `MONNIFY_BASE_URL`). In the Monnify dashboard:
- point the webhook URL at `https://<api>/api/v1/webhooks/monnify`;
- enable reserved accounts on the contract.

In development, without Monnify credentials, the "open a transfer account" button returns 503
`RESERVED_ACCOUNTS_UNAVAILABLE`; card funding still works. The integration tests use a local fake
Monnify (`apps/api/test/support/fake-monnify.ts`). The BVN/NIN is sent to Monnify and never stored.

**Reversing a delivered order** (provider reversed it after reporting success):
confirm with the provider first, then
`POST /api/v1/admin/orders/:id/reverse-delivery` with `{ "providerReversalConfirmed": true, "reason": "…" }`
(step-up). The customer is refunded and commissions are reversed.

## Admin console and operations (Phase 7)

**Admin console** (`apps/admin`, port 3001): `pnpm --filter @servora/admin dev`. Sign in with the
bootstrap admin; staff need an authenticator app. Pages follow the permissions of the signed-in
role, and sensitive actions ask for a fresh code (step-up). Browser tests:
`pnpm --filter @servora/admin e2e` (desktop, mobile and an axe scan of every page in light and
dark themes; uses its own stack on ports 3200/4200 and database `servora_e2e_admin`).

**Security checks**: `pnpm audit --audit-level high`; the authorisation matrix is part of the
integration suite; ZAP: see [operations/security-testing.md](operations/security-testing.md).

**Load tests**: `loadtest/run.sh` (k6); see [operations/load-testing.md](operations/load-testing.md).

**Metrics**: set `METRICS_TOKEN` (32+ chars) and scrape `GET /api/v1/health/metrics` with
`Authorization: Bearer <token>`.

**Retention**: the worker runs `ops.retention` daily. Periods are in
`apps/api/src/modules/retention/retention.service.ts` and must match
[compliance/retention-schedule.md](compliance/retention-schedule.md).

**Production**: [deployment guide](operations/deployment.md), [monitoring](operations/monitoring.md),
[runbook](operations/runbook.md), [backups and restore drills](operations/backup-restore.md).
Build the images locally with `docker compose -f infra/docker-compose.prod.yml build`.

