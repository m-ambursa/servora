# Phase 2 report — Core infrastructure

Status: **complete**. The test suites pass, lint and typecheck are clean, and the built API and worker processes boot.

## 1. Completed work

**Platform**
- **Settings service**: a typed registry of runtime settings with fail-safe fallbacks. `GET/PUT /admin/settings` needs `settings:manage` and step-up; every change is validated and audited with before/after values.
- **Idempotency-Key interceptor** (`@Idempotent()`):
  - Keys are scoped per user, and the request hash is taken over method, path and a canonical JSON body.
  - A retry with the same key and body replays the stored response (`Idempotent-Replayed: true`).
  - The same key with a different body returns 422; a concurrent duplicate returns 409.
  - A failed request releases the key, and a stale lock is taken over.
  - Business tables keep their own unique constraints as a second guard.
- **Jobs**:
  - Transactional outbox, relayed to BullMQ by the worker with `SKIP LOCKED` and deterministic job ids.
  - Queues: `payments`, `fulfilment`, `requery`, `refunds`, `maintenance`, plus `dead-letter`.
  - Exponential backoff, repeatable schedules, and an `onExhausted` hook.
  - A separate worker entry point (`dist/worker.js`, also a compose `worker` service).
  - Admin queue endpoints for counts, dead-letter list and retry.
  - `drainInline()` runs jobs deterministically in tests.

**Money**
- **LedgerService**:
  - Idempotent postings, balance validation, and accounts locked in ascending id order.
  - Non-negative pre-check, which surfaces as `INSUFFICIENT_BALANCE`.
  - Provider float accounts are created on first use.
  - The database triggers from Phase 1 remain the final guard.
- **Customer activity feed**: `transactions` rows for purchases, wallet funding, refunds and adjustments.
- **Wallets**:
  - Created lazily, with one ledger account per wallet.
  - Customer wallets are gated by `wallets.customer.enabled` (default **off**). Agent wallets need an approved agent.
  - Transaction PIN: Argon2id, requires the account password to set, rejects trivial PINs, and locks for 30 minutes after 5 failures.
  - Funding through the gateway, `pay-with-wallet`, and history endpoints.
  - Admin adjustments go through maker–checker against `EXPENSE:WALLET_ADJUSTMENTS`.
- **Approvals**: a generic maker–checker engine. The approver must differ from the requester and hold the action's approve permission. Approval and execution happen in one transaction, and expiry is supported.

**Commerce**
- **Catalogue and pricing**:
  - Public catalogue at `GET /services` and `GET /services/:id/products`.
  - Server-side quotes in three modes (`FIXED`, `DISCOUNT_BPS`, `MARKUP_BPS`) plus a fee. Agent tier pricing is preferred over the audience default, and cost comes from the best active route.
  - Admin endpoints for services, products, providers and routes.
  - Pricing changes are published only through approval: the currently effective row is closed and a new one opened.
- **Orders**:
  - `POST /orders` (Idempotency-Key, price computed server-side), quote, list, detail, cancel.
  - A compare-and-set state machine with append-only history.
  - Admin list and detail, including payments, provider attempts and refunds.
- **Fulfilment pipeline**:
  - The fulfilment job claims an order with CAS `PAID → PROCESSING` and creates one attempt per route with a stable `requestId`.
  - SUCCESS settles the order: escrow → provider float + margin + fees.
  - A definitive FAILED triggers failover; if every route fails, the order is failed and refunded.
  - An unknown outcome or timeout triggers a **requery of the same request**, never a re-purchase, with a bounded schedule and then `REQUIRES_REVIEW`.
  - Admin requery and resolve (step-up, audited).
  - Crashed attempts are recovered by the sweeper through requery.
- **Payments**:
  - Paystack and Monnify adapters behind a port.
  - Initialization reuses the open payment for an order.
  - A single verification path (webhook, customer redirect and sweeper all use it), serialised by a row lock.
  - Amount and currency rules: overpayment is refunded, underpayment or a late payment is set aside and refunded, and a currency mismatch is held for review without posting.
  - Webhooks: raw-body HMAC-SHA512 check (constant time), stored de-duplicated, then a verify job is queued. Invalid signatures get 401 and are not stored.
  - Sweeper: re-verify open payments, abandon after 24 hours, cancel expired orders, recover stuck fulfilment.
- **Refunds**:
  - Source model (`ORDER_ESCROW` or `REFUNDS_PAYABLE`, new column and migration).
  - Destination rules, cumulative cap, auto-approval for system refunds under the limit, and four-eyes approval for staff refunds.
  - Wallet refunds; gateway refunds with status checks (no blind re-send); reject and retry.

**Reconciliation**
- A daily ledger invariant job, which can also be triggered from the API:
  - Cached balance against the sum of entries.
  - Trial balance.
  - Per-order escrow against order status.
  - Every successful payment has been posted.
- Findings are stored as `reconciliation_items` with a resolve endpoint. Ledger and reconciliation read endpoints are available to admins.

## 2. Files

- `apps/api/src/common/`:
  - `idempotency/`
  - `jobs/` (registry, outbox, service, controller, module)
  - `settings/` (service, controller, module)
  - `db/locks.ts`, `money/kobo.ts`
- `apps/api/src/integrations/`:
  - `payments/`: port, Paystack and Monnify adapters, HTTP helper, module.
  - `vtu/vtu-provider.port.ts`
- `apps/api/src/modules/`:
  - `ledger/`, `wallets/`, `approvals/`, `catalogue/`
  - `orders/`: service, state machine, fulfilment, registry, controllers.
  - `payments/`, `refunds/`
- `apps/api/src/worker.ts`
- Migration `20261202202319_refund_source`, and the seed account `EXPENSE:WALLET_ADJUSTMENTS`.
- Tests:
  - Integration: `apps/api/test/{payments,wallets-refunds,fulfilment,catalogue-jobs}.int.test.ts`.
  - Test support: `apps/api/test/support/{fake-paystack,fake-vtu,commerce}.ts`.
  - Unit specs for the Paystack and Monnify adapters, idempotency hashing, the order state machine and route cost, and the payment env rules.
- Docs: `docs/architecture/transactions.md` (recipes, refunds and jobs as built), ADR-0012, `docs/development.md` (worker, payments, selling a service), `.env.example`, `docker-compose.yml` (worker).

## 3. Tests executed

| Suite | Result |
|---|---|
| `packages/shared` unit | 63 passed |
| `apps/api` unit | 40 passed |
| `apps/api` integration (real PostgreSQL 16 + Redis 7) | 95 passed, **3 consecutive runs** |
| ESLint (type-aware), Prettier, `tsc` typecheck, production build | clean |
| Built bundle smoke test | API ready check OK, worker started all queues, unsigned webhook → 401 |

Critical scenarios from the plan:

| # | Scenario | Test |
|---|---|---|
| 1 | Payment success → PAID → fulfilment enqueued exactly once (webhook and redirect racing) | `payments.int` |
| 2 | Failed or abandoned payment → stays `PENDING_PAYMENT`, no postings → `CANCELLED` on expiry | `payments.int` |
| 3 | Duplicate webhook (same event id, and same reference with a different event) → applied once | `payments.int` |
| 4 | Same Idempotency-Key sequential and 10× concurrent → one order; key reuse with a different body → 422; per-user scope | `wallets-refunds.int` |
| 6 | Refund to wallet (automatic after a failed delivery) and to the original method (four-eyes, gateway pending → processed) → `REFUNDED`; over-refund blocked | `wallets-refunds.int` |
| 7 | Insufficient wallet balance → 422, no ledger entries, no payment row | `wallets-refunds.int` |
| 8 | 50 concurrent wallet purchases → exactly 30 succeed, final balance exact, no negative `balance_after`, no deadlocks | `wallets-refunds.int` |
| — | Webhook missing, invalid or tampered signature rejected and not stored; redirect alone never marks paid; under- and overpayment, currency mismatch, late payment, gateway outage | `payments.int` |
| (5, Phase 3) | Timeout → requery with the same request id, no second purchase → SUCCESS, failover, refund, or `REQUIRES_REVIEW` after a bounded schedule; crashed attempt recovery | `fulfilment.int`, using a scripted provider |

Each money test file ends with the ledger invariant job, which must report **zero** findings.

## 4. Not verified in this environment

- **No live gateway calls.**
  - The Paystack adapter is exercised against a local server that reproduces Paystack's documented responses.
  - Monnify has unit tests with stubbed HTTP only.
  - Both still need a run against real test credentials.
- **Docker image and compose `worker` service**: not built, because there is no Docker daemon here.
- **CI**: Phase 1 noted that GitHub Actions runs have not appeared on this repository yet.
- A `pg` deprecation warning ("client.query() when the client is already executing a query") appears during tests. It comes from inside Prisma 7's query engine when it loads relations within an interactive transaction, not from application code. It is harmless with `pg` 8, but Prisma should be upgraded before `pg` 9.

## 5. Outstanding / deferred

- **Phase 3**:
  - Real VTU/bills adapters and per-service validation specs. Nothing can be sold until these exist; this is intended.
  - Provider float top-ups and low-balance alerts.
  - Provider statement reconciliation.
- **Phase 4**: consumers for `order.completed`, `order.failed` and `refund.completed` (notifications), and WhatsApp signed wallet confirmation links.
- **Phase 6**: admin UI for queues, approvals, refunds and reconciliation; agent commissions (the `commission_rules` engine).
- **Not yet built**:
  - Refunds or goodwill for already delivered orders (use wallet adjustments for now).
  - Payment settlement reconciliation from gateway reports.
  - Monnify reserved accounts.
- **Encryption**: beneficiary attributes (phone numbers in Phase 2) are stored in plain text. Meter and smartcard numbers in Phase 3 will use field encryption where they are sensitive. Electricity tokens are already encrypted (`token_enc`).

## 6. External credentials required

| Credential | Needed for | Status |
|---|---|---|
| Paystack test secret key, then live key; webhook URL configured in the dashboard | Card/transfer payments, refunds | **Awaiting** — code complete and tested against a Paystack-shaped server |
| Monnify sandbox API key, secret and contract code, then live | Second gateway | **Awaiting** — adapter unit-tested only |
| VTU/bills aggregator sandbox keys | Fulfilment (Phase 3) | Awaiting |

## 7. Architectural decisions in this phase

1. **ADR-0012**:
   - No fabricated payment gateway in any environment; an unconfigured gateway returns 503.
   - Fulfilment registry: a service is sellable only when a real adapter is registered.
   - Requery-before-retry, with failover only after a confirmed failure.
   - Queue console endpoints instead of Bull Board.
2. **Refund `source`** (new column): money is refunded from `ORDER_ESCROW` (undelivered order) or `REFUNDS_PAYABLE` (received but not applied). Every money path has an explicit posting recipe.
3. **Unapplied payments are refunded automatically, not credited to a wallet**, because customer wallets are off by default pending regulatory confirmation. The payment is marked `REQUIRES_REVIEW`.
4. **Staff refunds always need a second approver**; only system-initiated refunds under the threshold are auto-approved.
5. **Prisma interactive transactions** now default to `maxWait` 10s and `timeout` 20s, so money transactions can queue on hot row locks. The 50-way concurrency test confirms correctness under contention.
