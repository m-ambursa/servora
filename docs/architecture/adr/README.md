# Architecture Decision Records

| # | Decision | Status |
|---|---|---|
| [0001](0001-modular-monolith.md) | Modular monolith (NestJS) with separate API and worker processes | Accepted |
| [0002](0002-monorepo-pnpm.md) | pnpm-workspace monorepo | Accepted |
| [0003](0003-money-representation.md) | Money as integer kobo (`BIGINT`), strings over JSON | Accepted |
| [0004](0004-auth-sessions.md) | Short-lived JWT + rotating refresh tokens in HttpOnly cookies | Accepted |
| [0005](0005-outbox-and-jobs.md) | Transactional outbox + BullMQ; PostgreSQL is the source of truth | Accepted |
| [0006](0006-provider-adapters.md) | Provider adapter interfaces; mocks forbidden outside dev/test | Accepted |
| [0007](0007-separate-admin-app.md) | Admin dashboard as a separate Next.js app | Accepted |
| [0008](0008-double-entry-ledger.md) | Database-enforced double-entry ledger with cached balances | Accepted |
| [0009](0009-whatsapp-payments.md) | WhatsApp payments via hosted checkout / signed web confirmation | Accepted (implemented in Phase 4; product sign-off still requested) |
| [0010](0010-testing-strategy.md) | Testing strategy: real PostgreSQL & Redis for integration tests | Accepted |
| [0011](0011-runtime-stack-and-esm.md) | Runtime stack versions, native ESM, Zod validation | Accepted |
| [0012](0012-payments-fulfilment-boundaries.md) | No fabricated payment gateway; fulfilment registry; queue console instead of Bull Board | Accepted |
| [0013](0013-vtu-provider-integration.md) | VTU provider integration: VTpass first, catalogue sync, verification cache, actual-cost settlement | Accepted |
| [0014](0014-customer-channels.md) | Customer channels: WhatsApp intake and state machine, signed wallet links, notifications, same-origin web app, in-repo design system | Accepted |
| [0015](0015-assisted-services-and-documents.md) | Assisted services: request workflow, licensed partners, encrypted sensitive fields, quarantined and scanned document uploads | Accepted |
| [0016](0016-vmonie-provider.md) | VMonie as a bills/VTU provider: idempotency-key requests, by-key requery, signed webhooks as requery triggers | Accepted |
| [0017](0017-agents-commissions-business-accounts.md) | Agents, referrals, commissions (hold, credit, clawback), reserved-account funding and business accounts | Accepted |
| [0018](0018-administration-and-production.md) | Admin console, authorisation matrix tests, scrape-time metrics, Compose + nginx production stack, verified backups, automated retention | Accepted |

Template: Context → Decision → Consequences.
