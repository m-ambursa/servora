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

1. `POST /payments/initialize {orderId}` → creates `payment_records` row (`INITIALIZED`, our unique `reference`, expected amount) and calls the gateway. A second call for the same order returns the existing open payment.
2. Customer pays on the gateway's hosted page.
3. Signals arrive by **any** of: webhook, the customer's redirect (`GET /payments/:reference/verify`), or the scheduled pending-payment sweeper. All three call the same `PaymentVerificationService.verify(reference)`:
   - Calls the gateway's verify API (the only trusted source).
   - Checks: status successful, **amount ≥ expected**, currency `NGN`, reference matches, not already applied.
   - In one DB transaction: lock payment row (`FOR UPDATE`), mark `SUCCESS`, post ledger entries, move order `PENDING_PAYMENT → PAID`, write outbox event `order.paid`.
   - Idempotent: re-running for an already-`SUCCESS` payment is a no-op.
4. Webhooks: raw-body HMAC-SHA512 verification (`x-paystack-signature` with the Paystack secret key; `monnify-signature` with the Monnify client secret), constant-time comparison, persisted to `webhook_events` with a unique `(provider, event_id)`; duplicates return 200 without reprocessing.

Over-payment is credited to wallet/refunded and flagged; under-payment leaves the order unpaid and flags `REQUIRES_REVIEW` on the payment.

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
| Fulfilment success | ORDER_ESCROW 1,000 | PROVIDER_FLOAT 970; SERVICE_MARGIN 30 |
| Fulfilment failed → refund to wallet | ORDER_ESCROW 1,000 | WALLET:user 1,000 |
| Fulfilment failed → refund to card | ORDER_ESCROW 1,000 | REFUNDS_PAYABLE 1,000 |
| Card refund settled by PSP | REFUNDS_PAYABLE 1,000 | PSP_CLEARING 1,000 |
| Agent commission | AGENT_COMMISSION c | WALLET:agent c |
| Provider float top-up (manual, maker–checker) | PROVIDER_FLOAT y | BANK:OPERATING y |
| PSP settlement | BANK:OPERATING n; PSP_FEES f | PSP_CLEARING n+f |

Each posting uses a deterministic idempotency key (e.g. `order:{id}:settle`), so replays from retries are harmless.

## 5. Wallets

- Closed-loop, NGN only, **non-withdrawable**, no P2P transfers (no withdrawal endpoint exists). Customer wallets are behind the `wallets.customer.enabled` setting; agent wallets are always on for approved agents.
- `wallets` row is a thin user-facing record pointing to its `ledger_account`; the balance shown is the ledger balance.
- Wallet debits require an authenticated session and a transaction PIN (Argon2-hashed, lockout after 5 failures). From WhatsApp, the debit is confirmed via a short-lived signed link to the web app.
- Manual adjustments (admin credit/debit) require `wallets:adjust`, a reason, step-up auth, and a second approver above the threshold.

## 6. Refunds

`refunds` rows: `PENDING_APPROVAL → APPROVED → PROCESSING → COMPLETED | FAILED`.
- Automatic refunds (confirmed provider failure) go straight to `APPROVED` with destination = wallet (default when wallets are enabled) or original payment method.
- Manual refunds and any refund above `refunds.auto_approve_max_kobo` require finance approval by someone other than the requester.
- Refund amount can never exceed amount paid minus previous refunds (checked under row lock).

## 7. Commissions and agent pricing

Two mechanisms, configurable per product/agent tier via `commission_rules`:
1. **Discounted price at point of sale** (default): agent tier price in `service_pricing`; the margin difference is not a commission entry.
2. **Post-sale commission**: flat or percentage (basis points), optional cap, credited after the order reaches `SUCCESS`; referral commissions for the referring agent.

`agent_commissions` stores rule id, rule snapshot, base amount, computed amount and ledger transaction id, so every figure is reproducible.

## 8. Background jobs

| Queue | Job id (dedupe) | Attempts / backoff | On final failure |
|---|---|---|---|
| `payment-verify` | `pv:{reference}` | 6, exp from 10s | payment `REQUIRES_REVIEW`, alert |
| `fulfilment` | `fulfil:{orderId}` | 1 (no retry — requery decides) | n/a |
| `provider-requery` | `rq:{attemptId}:{n}` | scheduled steps 30s→2m→5m→15m→1h | order `REQUIRES_REVIEW` |
| `refunds` | `refund:{refundId}` | 5, exp | refund `FAILED`, finance alert |
| `commissions` | `comm:{orderId}` | 5, exp | DLQ |
| `notifications` | `notif:{notificationId}` | 5, exp | notification `FAILED` |
| `whatsapp-inbound` | `wa:{wamid}` | 3 | DLQ, apology message |
| `outbox-relay` | repeatable | — | — |
| `reconciliation` | repeatable (hourly PSP, daily provider, nightly ledger) | 3 | alert |

Workers re-read state from PostgreSQL and act only if the state still requires it (idempotent consumers). Exhausted jobs are copied to a `dead-letter` queue with context and surfaced in the admin dashboard.

## 9. Reconciliation

- **Payments**: hourly, compare `payment_records` with gateway transaction listings; daily, match gateway settlement reports to `BANK:OPERATING` postings.
- **Providers**: daily, compare successful `provider_transactions` with provider statements; compare `PROVIDER_FLOAT` ledger balance with provider-reported balance.
- **Ledger**: nightly invariant check (§4.2).
Mismatches create `reconciliation_items` for finance to resolve (with audit trail).
