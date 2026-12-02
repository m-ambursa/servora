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
