# ADR-0003: Money as integer kobo

## Context
Floating-point arithmetic is unsafe for money. `int4` kobo overflows at ₦21.4m, which aggregate balances and reports can exceed.

## Decision
- All amounts are integer **kobo** in PostgreSQL `BIGINT`, Prisma `BigInt`, TypeScript `bigint` in the domain layer.
- Percentages are integer **basis points**; rounding uses an explicit, documented rule (half-up, at the final step only) in a single `Money` utility in `packages/shared`.
- JSON APIs serialise amounts as **decimal strings of kobo** (e.g. `"amountKobo": "150000"`); UIs format for display with `Intl.NumberFormat('en-NG', { currency: 'NGN' })`.
- Currency column fixed to `NGN` now, kept to allow future currencies.

## Consequences
No `number` arithmetic on money anywhere; a lint rule/test guards the `Money` utility. Slight friction converting at API boundaries.
