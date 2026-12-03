# Orders, Payments, Wallets and Ledger

This document defines the money-moving core. All amounts are **integer kobo** stored as PostgreSQL `BIGINT` (Prisma `BigInt`) and serialised over the API as decimal strings ([ADR-0003](adr/0003-money-representation.md)).

## 1. Order state machine

```mermaid
stateDiagram-v2
  [*] --> PENDING_PAYMENT
  PENDING_PAYMENT --> PAID: payment independently verified\n(or wallet debit committed)
  PENDING_PAYMENT --> CANCELLED: expired / abandoned (no money received)
  PAID --> PROCESSING: worker claims order (CAS update)
  PROCESSING --> SUCCESS: provider confirms
  PROCESSING --> FAILED: provider definitively rejects
  PROCESSING --> REQUIRES_REVIEW: status unknown after bounded requery
  REQUIRES_REVIEW --> SUCCESS: requery/manual confirmation
  REQUIRES_REVIEW --> FAILED: confirmed not delivered
  FAILED --> REFUND_PENDING: refund created
  REFUND_PENDING --> REFUNDED: refund settled (wallet credit or PSP refund)
  SUCCESS --> [*]
  REFUNDED --> [*]
  CANCELLED --> [*]
```

`CANCELLED` is an **addition** to the specified status list: unpaid orders must be closable without implying a failed delivery or a refund. It is only reachable from `PENDING_PAYMENT`.

Rules:

- Transitions go through `OrderStateMachine.transition(orderId, from, to, ctx)` which executes `UPDATE orders SET status=$to … WHERE id=$id AND status=$from` (compare-and-set). Zero rows updated ⇒ another worker won; the caller stops. Every transition appends to `order_status_history`.
- A late payment for a `CANCELLED` order is **not** silently fulfilled: it is credited to the payer's wallet (if enabled) or queued for refund, and flagged for review.
- Price is snapshotted into `order_items` at creation (unit price, cost price, discount, commission rule id). Later price changes never affect existing orders.
- Every order has `idempotency_key` scoped per user (unique). Re-submitting returns the original order.

## 2. Payment flow

1. `POST /orders/:id/pay {gateway?}` (or `POST /wallet/fund {amountKobo}`; both require `Idempotency-Key`) → creates `payment_records` row (`INITIALIZED`, our unique `reference`, expected amount) and calls the gateway. A second call for the same order returns the existing open payment.
2. Customer pays on the gateway's hosted page.
3. Signals arrive by **any** of: webhook, the customer's redirect (`GET /payments/:reference/verify`), or the scheduled pending-payment sweeper. All three call the same `PaymentsService.verify(reference)`:
   - Calls the gateway's verify API (the only trusted source).
   - Checks: status successful, **amount ≥ expected**, currency `NGN`, reference matches, not already applied.
   - In one DB transaction: lock payment row (`FOR UPDATE`), mark `SUCCESS`, post ledger entries, move order `PENDING_PAYMENT → PAID`, write outbox event `order.paid`.
   - Idempotent: re-running for an already-`SUCCESS` payment is a no-op.
4. Webhooks: raw-body HMAC-SHA512 verification (`x-paystack-signature` with the Paystack secret key; `monnify-signature` with the Monnify client secret), constant-time comparison, persisted to `webhook_events` with a unique `(provider, event_id)`; duplicates return 200 without reprocessing.

Amount and state handling (as implemented):
- **Overpayment**: the order is paid, and the excess goes to `REFUNDS_PAYABLE` with an automatic refund.
- **Underpayment**: the order stays `PENDING_PAYMENT`, and the payment is set to `REQUIRES_REVIEW`. The money received goes to `REFUNDS_PAYABLE` with a refund, and the customer can pay again.
- **Payment for a cancelled or already-paid order**: handled like underpayment, with the full amount refunded.
- **Currency mismatch**: the payment is set to `REQUIRES_REVIEW` with **no** ledger posting.
- **Gateway unreachable**: nothing changes; the customer gets 202 `PAYMENT_VERIFICATION_UNAVAILABLE`, and the sweeper retries.
- **Abandoned payment**: a payment can still be applied if the gateway later reports success.
- **No mock gateway**: a gateway without credentials returns 503 `PAYMENT_GATEWAY_NOT_CONFIGURED`.

## 3. Fulfilment, timeouts and requery

```mermaid
flowchart TD
  A[order.paid outbox event] --> B[fulfilment job<br/>jobId = fulfil:orderId]
  B --> C{CAS PAID→PROCESSING}
  C -- lost --> X[stop]
  C -- won --> D[create provider_transactions attempt<br/>unique request_id]
  D --> E[call provider]
  E -->|SUCCESS| S[SUCCESS + settle ledger + commission + notify]
  E -->|FAILED definitive| F[FAILED → refund flow]
  E -->|timeout / PENDING / 5xx| R[requery job with backoff<br/>same request_id]
  R -->|SUCCESS| S
  R -->|FAILED| G{failover allowed?}
  G -- yes, provider confirmed failure --> D2[new attempt, next provider in route]
  G -- no --> F
  R -->|still unknown after N attempts| RV[REQUIRES_REVIEW + alert]
```

- **Never blind-retry.** A new purchase attempt is created only after the previous attempt is *confirmed failed* by requery. Unknown outcomes go to `REQUIRES_REVIEW` for operations staff, who can trigger requery or resolve with evidence (audited).
- Provider failover across a product's route list is only allowed after confirmed failure.
- Provider credentials, raw request/response (redacted) and latency are stored per attempt.

**As built (Phase 3):**
- **Request ids** are `YYYYMMDDHHmm` (Africa/Lagos) + order number + `A{attempt}`, e.g. `202612022115S7K2M9Q4X1A1`. VTpass requires the date prefix. The id is fixed for an attempt; requeries reuse it.
- **Requery saying "not found"** (VTpass `015`) is trusted only once the attempt is 10 minutes old. Before that it counts as unknown, because a provider may not have indexed a request it just received. After that the attempt is `FAILED`, and failover or a refund follows.
- **Paid but not finished**: prepaid electricity reported delivered without a token stays pending and is requeried.
- **Settlement at actual cost**: the provider-reported charge (`provider_transactions.cost_kobo`, VTpass `total_amount`) is booked to `PROVIDER_FLOAT` when present and plausible (above 0 and no more than 110% of face value). Otherwise the route's configured cost is used. Any difference from the route cost shows up in `SERVICE_MARGIN`.
- **Low provider float**: a purchase declined for low balance (VTpass `018`) is a definitive failure and triggers failover. It also raises `provider.low_balance`, at most once an hour per provider.

## 4. Double-entry ledger

### 4.1 Model

- `ledger_accounts`: `id, code, type (ASSET|LIABILITY|REVENUE|EXPENSE|EQUITY), normal_side, owner_type, owner_id, currency, balance_kobo, allow_negative, version`.
- `ledger_transactions`: header — `id, kind, idempotency_key UNIQUE, order_id?, payment_id?, refund_id?, description, created_by, created_at`. Reversals reference `reverses_transaction_id`.
- `ledger_entries`: `id, ledger_transaction_id, account_id, direction (DEBIT|CREDIT), amount_kobo > 0, balance_after_kobo, created_at`.

### 4.2 Invariants (enforced in the database, not just code)

1. `ledger_entries.amount_kobo > 0` (CHECK).
2. Per transaction, Σdebits = Σcredits — **deferred constraint trigger** checked at commit.
3. `ledger_entries` and `ledger_transactions` are **append-only** — triggers reject `UPDATE`/`DELETE`. Corrections are new reversing transactions.
4. Accounts with `allow_negative = false` (all user wallets) have `CHECK (balance_kobo >= 0)` — an insufficient-balance race fails at the database even if application checks were bypassed.
5. `balance_kobo` is maintained by a `BEFORE INSERT` trigger on `ledger_entries` (which also stamps `balance_after_kobo`); any other attempt to change it is rejected by a guard trigger. The ledger service (Phase 2) additionally locks all affected accounts with `SELECT … FOR UPDATE` **in ascending id order** before inserting entries (deadlock avoidance).
6. Nightly invariant job: for every account, cached `balance_kobo` = Σ entries; global trial balance = 0. Any mismatch alerts finance and blocks wallet debits for that account.

### 4.3 Chart of accounts (system accounts)

| Code | Type | Purpose |
|---|---|---|
| `ASSET:PSP_CLEARING:PAYSTACK` / `…:MONNIFY` | Asset | Money collected by gateway, not yet settled to bank |
| `ASSET:BANK:OPERATING` | Asset | Settled funds (updated from settlement reconciliation) |
| `ASSET:PROVIDER_FLOAT:<provider>` | Asset | Prepaid balance held with each VTU/bills aggregator |
| `LIABILITY:ORDER_ESCROW` | Liability | Customer money for paid-but-not-yet-fulfilled orders |
| `LIABILITY:WALLET:<user>` | Liability | Each customer/agent wallet (one account per wallet) |
| `LIABILITY:REFUNDS_PAYABLE` | Liability | Refunds owed back to card/bank |
| `REVENUE:SERVICE_MARGIN` | Revenue | Sell price − provider cost |
| `REVENUE:SERVICE_FEES` | Revenue | Fees for assisted services |
| `EXPENSE:AGENT_COMMISSION` | Expense | Commissions paid to agents |
| `EXPENSE:PSP_FEES` | Expense | Gateway charges |
| `EXPENSE:PARTNER_FEES` | Expense | Fees owed to CAC/legal/NIMC partners |
| `LIABILITY:PARTNER_PAYABLE` | Liability | Unpaid partner fees |

### 4.4 Posting recipes (examples, ₦1,000 airtime, provider cost ₦970)

| Event | Debit | Credit |
|---|---|---|
| Card payment verified | PSP_CLEARING 1,000 | ORDER_ESCROW 1,000 |
| Wallet funding verified | PSP_CLEARING X | WALLET:user X |
| Wallet purchase | WALLET:user 1,000 | ORDER_ESCROW 1,000 |
| Fulfilment success | ORDER_ESCROW 1,000 (+fee) | PROVIDER_FLOAT 970; SERVICE_MARGIN 30; SERVICE_FEES fee (a negative margin is a SERVICE_MARGIN debit) |
| Fulfilment failed → refund to wallet | ORDER_ESCROW 1,000 | WALLET:user 1,000 |
| Fulfilment failed → refund to card | ORDER_ESCROW 1,000 | REFUNDS_PAYABLE 1,000 |
| Card refund settled by PSP | REFUNDS_PAYABLE 1,000 | PSP_CLEARING 1,000 |
| Agent commission | AGENT_COMMISSION c | WALLET:agent c |
| Overpayment (excess e) / underpayment / payment for a cancelled or already-paid order (amount u) | PSP_CLEARING e or u | REFUNDS_PAYABLE e or u (a refund with source `REFUNDS_PAYABLE` is raised) |
| Refund to wallet | ORDER_ESCROW or REFUNDS_PAYABLE (the refund's `source`) | WALLET:user |
| Approved manual wallet credit / debit | WALLET_ADJUSTMENTS / WALLET:user | WALLET:user / WALLET_ADJUSTMENTS |
| Provider float top-up (manual, maker–checker) | PROVIDER_FLOAT y | BANK:OPERATING y |
| PSP settlement | BANK:OPERATING n; PSP_FEES f | PSP_CLEARING n+f |

Each posting uses a deterministic idempotency key (e.g. `order:{id}:settle`), so replays from retries are harmless.

Implemented keys (Phase 2): `order:{id}:paid`, `order:{id}:settle`, `payment:{id}:funding`, `payment:{id}:unapplied`, `refund:{id}:wallet`, `refund:{id}:payable`, `refund:{id}:settled`, `wallet-adjustment:{approvalId}`. `LedgerService.post` locks the affected accounts in ascending id order (no deadlocks), pre-checks non-negative accounts (clear `INSUFFICIENT_BALANCE` error before the database CHECK would fire), and returns the existing transaction when a key is replayed. Provider float accounts `ASSET:PROVIDER_FLOAT:<provider code>` are created on first use.

## 5. Wallets

- Closed-loop, NGN only, **non-withdrawable**, no P2P transfers (no withdrawal endpoint exists). Customer wallets are behind the `wallets.customer.enabled` setting; agent wallets are always on for approved agents.
- `wallets` row is a thin user-facing record pointing to its `ledger_account`; the balance shown is the ledger balance.
- Wallet debits require an authenticated session and a transaction PIN (Argon2-hashed, lockout after 5 failures). From WhatsApp, the debit is confirmed via a short-lived signed link to the web app.
- Manual adjustments (admin credit/debit) require `wallets:adjust`, a reason, step-up auth, and a second approver above the threshold.

## 6. Refunds

`refunds` rows: `PENDING_APPROVAL → APPROVED → PROCESSING → COMPLETED | FAILED`, or `REJECTED`.

- **Source** (`refunds.source`) says where the money comes from:
  - `ORDER_ESCROW`: a paid order that was not delivered. Always the full order amount. The order moves to `REFUND_PENDING`, and to `REFUNDED` when the refund completes.
  - `REFUNDS_PAYABLE`: money that was received but not applied (overpayment excess, underpayment, payment for a cancelled or already-paid order). The order status is not changed.
- **Destination**:
  - Wallet-paid orders are always refunded to the wallet.
  - Otherwise the default comes from `refunds.default_destination`.
  - `WALLET` falls back to `ORIGINAL_METHOD` while wallets are disabled for that user type.
- **Approval**:
  - System refunds (failed fulfilment, unapplied money) up to `refunds.auto_approve_max_kobo` are auto-approved.
  - Staff-requested refunds always need approval (`refunds:approve` + step-up) by someone other than the requester.
  - Rejecting an escrow refund moves the order to `REQUIRES_REVIEW`.
- **Cap**: refunds can never exceed what was paid. Cumulative active refunds per order and source are checked under the order row lock.
- **Original method**:
  1. Escrow → REFUNDS_PAYABLE.
  2. Gateway refund call.
  3. Confirmation from the API response, a webhook-triggered status check, or the scheduled status check.
  4. REFUNDS_PAYABLE → PSP_CLEARING.
- **Unknown outcome**: a timeout on the gateway refund call is never re-sent blindly; the status check asks the gateway.
  - If the gateway has no record of the refund, it is marked `FAILED` and is safe to retry (`POST /admin/refunds/:id/retry`).
- **Phase 2 limit**: refunds of already delivered (`SUCCESS`) orders, such as goodwill, use wallet adjustments rather than refunds.

## 7. Commissions and agent pricing

Two mechanisms (ADR-0017):
1. **Discounted price at point of sale**: agent prices are `service_pricing` rows with
   `audience = AGENT` (optionally per tier). The difference is lower margin, not a commission entry.
2. **Post-sale commission** from `commission_rules`: `flat + floor(base × bps / 10 000)`, optional
   cap, most specific rule wins (product + tier > product > tier > service), rule as it stood when
   the order was created. SALE for the selling agent; REFERRAL for the referring agent.

| Step | Trigger | Ledger |
|---|---|---|
| Accrue (PENDING) | `commission.accrue` written by the settlement transaction | none |
| Credit (CREDITED) | `commission.release` when `available_at` passes (`commissions.hold_hours`) | DEBIT `EXPENSE:AGENT_COMMISSION`; CREDIT `ASSET:AGENT_RECEIVABLE:{agent}` up to what is owed; CREDIT agent wallet with the rest |
| Reverse a PENDING one | order reversed, or staff | none |
| Reverse a CREDITED one (clawback) | order reversed, or staff | CREDIT expense; DEBIT agent wallet up to its balance; DEBIT the receivable for the shortfall |

`agent_commissions` stores the rule id and snapshot, base, amount, the credit and reversal ledger
transactions, so every figure is reproducible. Idempotency keys: `commission:{id}:credit`,
`commission:{id}:reverse`.

**Delivered order reversed by the provider** (`POST /admin/orders/:id/reverse-delivery`): posts the
mirror of `order:{id}:settle` as `order:{id}:unsettle` (escrow holds the money again), reverses the
commissions, then `SUCCESS → REQUIRES_REVIEW → FAILED` with a full escrow refund.

**Business wallets**: ORGANIZATION wallets are ledger liabilities like any wallet. A member's
purchase posts DEBIT organisation wallet → CREDIT `ORDER_ESCROW`; refunds return to the paying
wallet. **Reserved-account transfers** are verified with Monnify, recorded as `WALLET_FUNDING`
payments keyed on the transfer reference, and credited like card funding
(DEBIT `ASSET:PSP_CLEARING:MONNIFY` → CREDIT wallet).

## 8. Background jobs

The transactional outbox (`outbox_events`) is written in the same database transaction as the state change. The relay moves due rows to BullMQ:
- It runs in the worker process and polls every `OUTBOX_POLL_MS`.
- It uses `FOR UPDATE SKIP LOCKED`.
- The BullMQ job id is `ob-{outboxId}`, so a crash between enqueue and commit cannot create two jobs.
- `available_at` delays scheduled work, such as requeries.

| Topic | Queue | Attempts / backoff | On final failure |
|---|---|---|---|
| `payment.verify` (from webhooks) | `payments` | `PAYMENT_VERIFY_ATTEMPTS`, exp from 5s | dead-letter; the sweeper keeps re-verifying |
| `order.paid` | `fulfilment` | 5, exp (the handler is idempotent: CAS `PAID → PROCESSING`) | dead-letter; the sweeper re-enqueues stuck `PAID` orders |
| `provider.requery` | `requery` | scheduled by `REQUERY_SCHEDULE_SECONDS` (default 30s, 2m, 5m, 15m, 1h) | order `REQUIRES_REVIEW` |
| `refund.process`, `refund.status`, `refund.webhook` | `refunds` | 5, exp | refund `FAILED` (retryable by finance) |
| `payments.sweep` | `maintenance` | repeatable every `SWEEPER_INTERVAL_SECONDS` | — |
| `ledger.invariants` | `maintenance` | repeatable daily, also `POST /admin/reconciliation/ledger-invariants` | — |
| `catalogue.sync` | `maintenance` | repeatable every `CATALOGUE_SYNC_HOURS`, also `POST /admin/providers/catalogue-sync` | — |
| `provider.balance_check` | `maintenance` | repeatable every `PROVIDER_BALANCE_CHECK_SECONDS`, also `POST /admin/providers/balance-check` | — |
| `provider.low_balance` | `maintenance` | warning log and audit entry (staff notifications in Phase 4) | dead-letter |
| `commission.accrue` | `maintenance` | default (idempotent: one row per order, agent and kind) | dead-letter |
| `commission.release` | `maintenance` | repeatable every 10 min, 2 attempts; each commission in its own transaction | — |
| `payment.reserved_transfer` (from Monnify webhooks) | `payments` | 8, exp from 10s | dead-letter (the transfer stays at Monnify; replaying the job is safe) |
| `order.completed`, `order.failed`, `refund.completed` | — | consumed by notifications in Phase 4 (marked as having no handler until then) | — |

**What the sweeper does**:
- Re-verifies open payments older than 2 minutes.
- Abandons payments still unpaid after 24 hours.
- Cancels expired `PENDING_PAYMENT` orders.
- Converts provider attempts left `PENDING` by a crashed worker into the requery cycle (never a re-purchase).
- Re-enqueues orders stuck in `PAID`.

Workers re-read state from PostgreSQL and act only if the state still requires it. Exhausted jobs are copied to the `dead-letter` queue with context.

Queue operations are available at:
- `GET /admin/jobs/queues` and `GET /admin/jobs/dead-letter` (`jobs:read`).
- `POST /admin/jobs/dead-letter/:id/retry` (`jobs:manage`, audited).

These endpoints replace Bull Board, which would add a second UI and auth surface to secure. The admin app will render them in Phase 6.

## 9. Reconciliation

- **Payments**: hourly, compare `payment_records` with gateway transaction listings; daily, match gateway settlement reports to `BANK:OPERATING` postings.
- **Providers**: daily, compare successful `provider_transactions` with provider statements; compare `PROVIDER_FLOAT` ledger balance with provider-reported balance. Phase 3 stores the reported balance (`service_providers.last_balance_kobo`) and shows ledger vs reported at `GET /admin/providers/:id/float`. Float top-ups are recorded through maker–checker approval (`provider.float_topup`; key `approval:{id}`). Statement matching is not built yet.
- **Ledger** (implemented in Phase 2): daily invariant check. It covers cached balance = Σ entries per account, trial balance, per-order escrow consistent with order status, and every successful gateway payment posted. Findings become `reconciliation_items`; finance resolves them via `POST /admin/reconciliation/items/:id/resolve`.
Mismatches create `reconciliation_items` for finance to resolve (with audit trail).
