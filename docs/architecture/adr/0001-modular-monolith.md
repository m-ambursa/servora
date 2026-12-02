# ADR-0001: Modular monolith with separate API and worker processes

## Context
A small team must ship many domains (payments, ledger, VTU, WhatsApp, assisted services) where cross-domain consistency (order + payment + ledger) matters more than independent scaling. Microservices would force distributed transactions/sagas around money from day one.

## Decision
One NestJS codebase with strictly bounded modules (public facades, lint-enforced import boundaries). Two runtime roles from the same Docker image: `api` (HTTP) and `worker` (BullMQ consumers and schedulers).

## Consequences
- Order/payment/ledger changes commit in a single PostgreSQL transaction.
- API latency is isolated from slow provider calls (those run in workers).
- A module can later be extracted (e.g. WhatsApp gateway, notifications) because it only communicates through facades and events.
- Discipline is required: boundary lint rules run in CI.
