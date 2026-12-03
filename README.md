# Servora

A Nigerian digital-services platform: airtime, data, electricity, cable TV, plus assisted CAC registration, NIN assistance (through licensed NIMC partners) and affidavit services, available through WhatsApp, a customer web app, an agent/reseller portal and an admin dashboard.

> **Status:** Phase 5 (business services) complete: CAC, NIN-assistance and affidavit requests with shared forms, a workflow state machine, licensed partners and a partner portal (MFA), encrypted NINs, and document uploads that are quarantined, malware-scanned and audited — on top of Phase 4's web app and WhatsApp bot, Phase 3's VTU services and Phase 2's orders, payments, ledger and wallets. S3, ClamAV, partner agreements, Meta, SMTP, Paystack and VTpass credentials are still awaited. See the [Phase 5 report](docs/phase-reports/phase-5.md) ([Phase 4](docs/phase-reports/phase-4.md), [Phase 3](docs/phase-reports/phase-3.md), [Phase 2](docs/phase-reports/phase-2.md), [Phase 1](docs/phase-reports/phase-1.md)).

## Documentation

- [Local development](docs/development.md)

- [Implementation plan](docs/IMPLEMENTATION_PLAN.md): phases, assumptions, credentials needed, open decisions
- [System architecture](docs/architecture/overview.md)
- [Orders, payments, wallets & ledger](docs/architecture/transactions.md)
- [Security architecture](docs/architecture/security.md)
- [Database ERD](docs/database/erd.md)
- [Architecture decision records](docs/architecture/adr/README.md)

## Apps

| Path              | What                                                          |
| ----------------- | ------------------------------------------------------------- |
| `apps/api`        | NestJS API and background worker                              |
| `apps/web`        | Customer web app (Next.js) — `pnpm --filter @servora/web dev` |
| `packages/shared` | Money, phone and validation shared by API and web             |
| `packages/ui`     | Design system: tokens and accessible React primitives         |

## Planned stack

NestJS · Prisma · PostgreSQL 16 · Redis 7 / BullMQ · Next.js (App Router) · Tailwind · shadcn/ui · Docker · Nginx · S3-compatible storage · Paystack · Monnify · Meta WhatsApp Cloud API
