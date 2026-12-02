# ADR-0008: Database-enforced double-entry ledger

## Context
Wallet balances, escrowed order funds, revenue, commissions and provider float must be auditable and race-free.

## Decision
- Append-only `ledger_transactions` + `ledger_entries`; balancing enforced by a deferred constraint trigger; UPDATE/DELETE blocked by triggers.
- Cached `ledger_accounts.balance_kobo` updated in the same transaction after `SELECT … FOR UPDATE` in ascending account-id order; non-negative CHECK for wallet accounts.
- Every posting has a deterministic idempotency key.
- Nightly invariant job recomputes balances from entries.
- See [transactions.md](../transactions.md) for chart of accounts and posting recipes.

## Consequences
Hot accounts (e.g. ORDER_ESCROW, REVENUE) become lock contention points at high volume. Mitigation if needed: shard system accounts (N sub-accounts chosen by hash) or move system-account balance updates to asynchronous aggregation. User wallets are naturally partitioned.
