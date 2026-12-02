# Phase 1 report — Foundation

**Status:** complete. All critical Phase 1 tests pass (details below).

## 1. Completed work

| Area | Delivered |
|---|---|
| Monorepo | pnpm workspaces (`apps/api`, `packages/shared`), strict TypeScript 6 (`strict`, `noUncheckedIndexedAccess`), ESLint flat config with type-aware rules, Prettier, EditorConfig |
| Architecture rules | Lint-enforced: modules may only use integrations through `*.port.ts`; `parseFloat`/`Math.round` banned in money code |
| Shared package | `Money` (bigint kobo, basis points, explicit rounding), Nigerian phone normalisation/validation/masking + network hints, role & permission catalogue, Zod auth schemas |
| Database | Prisma schema for the **entire** data model (48 tables) + raw-SQL integrity migration: CHECK constraints, append-only triggers (ledger, audit, histories), trigger-maintained ledger balances, deferred "balanced transaction" constraint, non-negative wallet balances, one-open-payment-per-order, four-eyes approval |
| Seed | Idempotent: 7 roles, 43 permissions + role matrix, 12 system ledger accounts, service catalogue (inactive until Phase 3), default settings, bootstrap super admin |
| API platform | NestJS 12 (ESM), `/api/v1` prefix, Zod-validated config that refuses mock adapters / insecure cookies / placeholder secrets in staging & production, pino JSON logs with redaction + correlation IDs, RFC 9457 problem responses, Helmet + strict CSP, CORS allow-list, body limits, Redis-backed rate limiting, health/readiness, Swagger generated from Zod |
| Auth | Register → SMS OTP → verify; login by phone (any format) or email; Argon2id; common-password deny-list; account lockout; refresh-token rotation with reuse detection; logout / logout-all; password reset (no enumeration) and change; cookie mode with CSRF double-submit or bearer mode |
| Staff security | Mandatory TOTP (encrypted secret, replay protection, recovery codes), forced password change for bootstrapped/created staff, step-up re-authentication for sensitive actions |
| RBAC | Deny-by-default authentication guard; `@RequirePermissions` guard with audited denials; ownership enforced in customer endpoints |
| Admin API | List/search users, user detail, create staff (step-up), replace roles (step-up, revokes sessions, super-admin-only for SUPER_ADMIN, no self-change), suspend/reactivate (step-up, revokes sessions), roles & permissions, audit-log search |
| Customer API | `GET/PATCH /customers/me` |
| Integrations | SMS port; Termii adapter (**awaiting credentials**); mock adapter (dev/test only) |
| Delivery | API Dockerfile (multi-stage, non-root, tini, healthcheck), docker-compose (PostgreSQL, Redis AOF, MinIO, Mailpit), GitHub Actions CI (lint, format, typecheck, unit, integration with Postgres/Redis services, build, gitleaks) |

## 2. Files

Created (all new — repository was empty): see the commit. Key paths:
`apps/api/prisma/**`, `apps/api/src/**`, `apps/api/test/**`, `packages/shared/src/**`, `eslint.config.js`, `docker-compose.yml`, `apps/api/Dockerfile`, `.github/workflows/ci.yml`, `.env.example`, `docs/development.md`, `docs/architecture/adr/0011-runtime-stack-and-esm.md`.

Modified docs: ADR-0002, ADR-0010, ADR README, `overview.md`, `security.md`, `transactions.md` (aligned with what was built).

## 3. Tests executed

| Suite | Result |
|---|---|
| `packages/shared` unit (money, phone, schemas) | **63 passed** |
| `apps/api` unit (config validation, TOTP RFC vectors, encryption, Termii adapter) | **20 passed** |
| Integration — database constraints (real PostgreSQL) | **13 passed** |
| Integration — auth API | **19 passed** |
| Integration — RBAC & admin API | **15 passed** |
| Lint, format, typecheck, build | clean |

Integration suites were run 4 times consecutively without failures (concurrency and rate-limit tests are not flaky). The production bundle (`pnpm deploy --prod`) was started against PostgreSQL/Redis and reported ready.

Critical scenarios covered so far:
- **#8 concurrent wallet transactions** (database layer): 30 concurrent debits against a ₦1,000 balance → exactly 20 succeed, final balance exactly 0, never negative.
- **#7 insufficient balance** (database layer): overdraw rejected and fully rolled back.
- **#9 unauthorised administrator action**: customers and under-privileged staff receive 403; every denial is written to the audit log; privilege escalation to SUPER_ADMIN blocked.
- **#4 duplicate order submission** (database layer): `(user_id, idempotency_key)` uniqueness; API-level idempotency arrives with the orders module in Phase 2.

## 4. Not verified in this environment

- **Docker image build** and **GitHub Actions run**: no Docker daemon is available in this workspace and CI has not run yet. The bundle the Dockerfile produces was built and smoke-tested with the same `pnpm deploy` command.
- **gitleaks** was not run locally (runs in CI).
- **Termii** adapter is unit-tested with a stubbed `fetch` only.

## 5. Outstanding / deferred

- Maker–checker *workflow* (approval requests UI/API): table and DB constraint exist; workflow ships with refunds and wallet adjustments in Phase 2. Role changes currently require permission + step-up + audit.
- Customer transaction PIN endpoints: column exists; endpoints arrive with wallets (Phase 2).
- Email verification and email-based login OTPs (email adapter, Phase 4).
- Production image size (~400 MB, mostly the Prisma CLI kept for `migrate deploy`): split into a separate migration image in Phase 7.
- Session lookups hit PostgreSQL on every request; add a short Redis cache if profiling shows a need.
- Least-privilege DB roles (separate migration owner vs runtime DML-only role, so the app cannot disable the integrity triggers) — documented for Phase 7 deployment.

## 6. External credentials required

| Needed now? | Credential |
|---|---|
| Optional | Termii API key + approved sender ID (real OTP SMS; mock works for development) |
| Phase 2 | Paystack test keys; Monnify sandbox API key, secret, contract code |
| Phase 3 | VTU/bills aggregator sandbox keys (e.g. VTpass) |

## 7. Architectural decisions in this phase

- **ADR-0011**: NestJS 12 (ESM-only) + Prisma 7 + TypeScript 6 + Zod 4 as the single validation library; Vitest + SWC for tests.
- Ledger balances are maintained by a **database trigger** (not application code), with direct balance edits rejected; this makes the double-entry invariants hold even for buggy or malicious application code paths.
- Added order status **`CANCELLED`** (assumption A2) to the schema.
- Refresh tokens: absolute session lifetime fixed at login; concurrent refresh with the same token is treated as reuse.
- A refresh token sent in the request body implies a bearer client, so the response returns tokens in the body.
- Unknown request fields are rejected (422) rather than silently stripped, to surface client bugs and block mass assignment.
