# Servora

A Nigerian digital-services platform: airtime, data, electricity, cable TV, plus assisted CAC registration, NIN assistance (through licensed NIMC partners) and affidavit services, available through WhatsApp, a customer web app, an agent/reseller portal and an admin dashboard.

> **Status:** Phase 3 (digital services) complete: airtime, data, electricity and cable TV through a VTpass adapter (awaiting sandbox keys), catalogue sync, meter and smartcard verification, and provider float tracking, on top of Phase 2's orders, payments, ledger, wallets and refunds. See the [Phase 3 report](docs/phase-reports/phase-3.md) ([Phase 2](docs/phase-reports/phase-2.md), [Phase 1](docs/phase-reports/phase-1.md)).

## Documentation

- [Local development](docs/development.md)

- [Implementation plan](docs/IMPLEMENTATION_PLAN.md): phases, assumptions, credentials needed, open decisions
- [System architecture](docs/architecture/overview.md)
- [Orders, payments, wallets & ledger](docs/architecture/transactions.md)
- [Security architecture](docs/architecture/security.md)
- [Database ERD](docs/database/erd.md)
- [Architecture decision records](docs/architecture/adr/README.md)

## Planned stack

NestJS · Prisma · PostgreSQL 16 · Redis 7 / BullMQ · Next.js (App Router) · Tailwind · shadcn/ui · Docker · Nginx · S3-compatible storage · Paystack · Monnify · Meta WhatsApp Cloud API
