# ADR-0010: Testing strategy

## Decision
- **Unit** (Vitest + SWC for decorator metadata — NestJS 12 is ESM-only, see ADR-0011): domain logic — money math, pricing, commission rules, state machines, adapters' response mapping.
- **Integration** (Vitest + real PostgreSQL 16 and Redis 7; migrations are applied once to a template database and each test file gets its own clone via `CREATE DATABASE … TEMPLATE`, plus its own Redis key prefix): ledger invariants, concurrency (parallel wallet debits), outbox, idempotency, webhook processing.
- **API** (Supertest against the Nest app): auth, RBAC (unauthorised admin actions), validation, error format.
- **Contract**: adapters against recorded sandbox fixtures; optional live-sandbox suite gated on credentials.
- **E2E** (Playwright): critical customer journeys on web; WhatsApp flows driven through signed webhook payloads.
- The 10 critical scenarios in the brief each have at least one named test; CI blocks merges on failure. Coverage target ≥ 80% for `payments`, `ledger`, `wallets`, `orders`.

## Consequences
CI needs PostgreSQL and Redis service containers. No SQLite/in-memory DB substitutes (behaviour differs for locks and constraints).
