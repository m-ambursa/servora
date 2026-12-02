# Servora — System Architecture

> Status: **Proposed** (Phase 0). Platform working name: **Servora** (taken from the repository name; replaceable via `PLATFORM_NAME`).

## 1. Context

Servora is a Nigerian digital-services platform (NGN only) offering:

- **Instant digital services**: airtime, data, electricity tokens, cable TV subscriptions.
- **Assisted administrative services**: CAC business registration, NIN enrolment/modification *assistance* through licensed NIMC partners, and affidavits through qualified legal practitioners.

Channels: WhatsApp chatbot, customer web app, agent/reseller portal, admin dashboard.

```mermaid
flowchart LR
  subgraph Channels
    WA[WhatsApp users]
    WEB[Customer & Agent web app<br/>Next.js]
    ADM[Admin dashboard<br/>Next.js]
  end
  WA -->|Meta Cloud API webhooks| NGINX
  WEB --> NGINX
  ADM --> NGINX
  NGINX[Nginx<br/>TLS, rate limits, headers] --> API

  subgraph Core["Servora backend (NestJS modular monolith)"]
    API[API process<br/>REST /api/v1]
    WRK[Worker process<br/>BullMQ consumers + schedulers]
  end

  API <--> PG[(PostgreSQL<br/>source of truth)]
  WRK <--> PG
  API <--> RD[(Redis<br/>queues, conversation state,<br/>rate limits, caches)]
  WRK <--> RD
  API --> S3[(S3-compatible storage<br/>private documents)]
  WRK --> S3

  WRK --> PSP[Paystack / Monnify]
  API --> PSP
  PSP -->|signed webhooks| NGINX
  WRK --> VTU[VTU & bills aggregators]
  WRK --> META[Meta WhatsApp Cloud API]
  WRK --> NOTIF[Email / SMS providers]
```

## 2. Architectural style: modular monolith

One NestJS codebase, deployed as **two process types from the same image**:

| Process | Entrypoint | Responsibility |
|---|---|---|
| `api` | `main.ts` | HTTP: REST API, webhooks (persist + acknowledge fast), auth |
| `worker` | `worker.ts` | BullMQ consumers: fulfilment, payment verification, requery, refunds, commissions, notifications, outbound WhatsApp, reconciliation, outbox relay |

Both scale horizontally and independently. Webhook handlers never do slow work inline: they verify the signature, persist a `webhook_events` row (unique on provider event id), and enqueue.

Rationale and exit path to services: see [ADR-0001](adr/0001-modular-monolith.md).

### 2.1 Module layout and rules

```
apps/api/src/
  common/            cross-cutting: config, prisma, redis, logging, errors, guards, money, crypto
  modules/
    auth/ users/ customers/ agents/ admin/ rbac/
    catalog/         services, categories, products, pricing, provider routing
    airtime/ data/ electricity/ cable-tv/      thin service-specific validation + product mapping
    orders/          universal order state machine
    payments/        payment intents, PSP adapters, webhooks, verification, refunds
    wallets/ ledger/ commissions/
    service-requests/ cac/ nin/ affidavits/ partners/ documents/
    whatsapp/        webhook, state machine, flows, outbound sender
    notifications/ support/ reports/ audit/ settings/ providers/
  integrations/      adapter implementations (paystack, monnify, vtpass, …, mock)
```

Each module exposes a **public service facade** (`*.facade.ts` / exported providers in its Nest module). Rules, enforced with ESLint `no-restricted-imports` boundaries:

1. Controllers contain no business logic: validate → call application service → map response.
2. Modules talk to each other only through exported services or domain events, never by reaching into another module's repository/Prisma models.
3. External APIs are reachable **only** through adapter interfaces in `providers/` (see §5).
4. Only `ledger` writes ledger tables; only `orders` changes order status (via its state machine).

### 2.2 Monorepo

pnpm workspaces (no extra build orchestrator initially). Shared TypeScript/ESLint/Prettier configuration lives at the repository root rather than in a `packages/config` package — simpler with ESLint flat config:

```
apps/api        NestJS API + worker
apps/web        Next.js — customer app + agent portal (route groups)
apps/admin      Next.js — admin dashboard (separate deployable, separate origin)
packages/shared Zod schemas, enums, money & phone utilities shared by all apps
packages/ui     shadcn/ui-based component library + design tokens
infra/          docker, nginx, backup scripts
docs/           architecture, ADRs, ERD, runbooks
```

The admin dashboard is a separate app so it can sit on its own origin with a stricter CSP, optional IP allow-listing and independent deploys ([ADR-0007](adr/0007-separate-admin-app.md)).

## 3. Core domain flows

Detailed in [transactions.md](transactions.md). Summary:

```mermaid
sequenceDiagram
  autonumber
  participant C as Customer (web/WhatsApp)
  participant API
  participant PG as PostgreSQL
  participant Q as BullMQ
  participant PSP as Paystack/Monnify
  participant V as VTU provider

  C->>API: POST /orders (Idempotency-Key)
  API->>PG: create order PENDING_PAYMENT + price snapshot
  C->>API: POST /payments/initialize
  API->>PSP: initialize (our reference)
  PSP-->>C: checkout
  PSP->>API: webhook (signed)
  API->>PG: webhook_events (dedupe) ; enqueue verify
  Q->>PSP: GET verify(reference)  (never trust webhook/frontend alone)
  Q->>PG: tx: payment SUCCESS, ledger entries, order PAID, outbox(fulfil)
  Q->>V: purchase (unique request id)
  alt success
    Q->>PG: order SUCCESS, ledger settle, commission
  else timeout / unknown
    Q->>V: requery same request id (never blind retry)
    Q->>PG: REQUIRES_REVIEW if still unknown after bounded attempts
  else definite failure
    Q->>PG: FAILED → REFUND_PENDING → REFUNDED (ledger reversal)
  end
  Q->>C: notification (WhatsApp/SMS/email)
```

## 4. Data & state

| Store | Holds | Durability rule |
|---|---|---|
| PostgreSQL 16 | Users, orders, payments, ledger, requests, audit, conversations (durable copy) | **Source of truth for all money and order state** |
| Redis 7 | BullMQ queues, WhatsApp conversation state (TTL), rate-limit counters, short caches (plans, meter lookups) | Losing Redis must never lose money or orders; outbox + reconciliation recover jobs |
| S3-compatible (MinIO in dev) | KYC/CAC/affidavit documents, generated receipts | Private bucket, SSE, presigned URLs (≤5 min) |

Reliable job dispatch uses a **transactional outbox** (`outbox_events`): state changes and the "enqueue X" intent commit atomically; a relay publishes to BullMQ with deterministic job IDs. A scheduled sweeper re-enqueues orders stuck in `PAID`/`PROCESSING` beyond SLA. See [ADR-0005](adr/0005-outbox-and-jobs.md).

## 5. Provider adapter layer

Business logic depends on interfaces; implementations are selected per environment through configuration and a provider registry.

```ts
interface PaymentGateway {
  readonly code: 'PAYSTACK' | 'MONNIFY';
  initialize(input: InitPaymentInput): Promise<InitPaymentResult>;
  verify(reference: string): Promise<VerifiedPayment>;          // authoritative check
  verifyWebhook(rawBody: Buffer, headers: Headers): boolean;    // HMAC-SHA512
  parseWebhook(rawBody: Buffer): GatewayEvent;
  refund(input: RefundInput): Promise<RefundResult>;
}

interface VtuProvider {          // airtime + data
  purchaseAirtime(i: AirtimeInput): Promise<ProviderResult>;
  purchaseData(i: DataInput): Promise<ProviderResult>;
  listDataPlans(network: Network): Promise<ProviderPlan[]>;
  requery(requestId: string): Promise<ProviderResult>;          // mandatory before any retry
  getBalance(): Promise<bigint>;
}

interface BillsProvider {        // electricity + cable
  verifyCustomer(i: BillVerifyInput): Promise<BillCustomer>;
  pay(i: BillPayInput): Promise<ProviderResult>;
  requery(requestId: string): Promise<ProviderResult>;
}

type ProviderResult =
  | { status: 'SUCCESS'; providerRef: string; token?: string; raw: unknown }
  | { status: 'FAILED'; reason: string; retryable: false; raw: unknown }
  | { status: 'PENDING' | 'UNKNOWN'; raw: unknown };            // timeouts map here, never to FAILED
```

Also: `MessagingChannel` (WhatsApp), `SmsSender`, `EmailSender`, `ObjectStorage`, `MalwareScanner`.

**Mock adapters** exist for development/test only. The config validator **refuses to boot** if any mock adapter is selected when `APP_ENV` is `staging` or `production` ([ADR-0006](adr/0006-provider-adapters.md)). Every raw provider request/response is stored (secrets redacted) in `provider_transactions` for audit and dispute handling.

## 6. Identity, access and security

- Users have one identity and one or more roles: `CUSTOMER`, `AGENT`, `SUPER_ADMIN`, `OPERATIONS_ADMIN`, `FINANCE_ADMIN`, `SUPPORT`, `SERVICE_MANAGER`. Roles map to fine-grained permissions (`orders:read`, `refunds:approve`, `wallets:adjust`, …) checked server-side by a `PermissionsGuard`.
- Auth: short-lived access JWT (15 min) + rotating opaque refresh token (hashed in `sessions`, reuse detection revokes the whole family). Web clients receive tokens in `HttpOnly; Secure; SameSite` cookies with CSRF double-submit protection. See [ADR-0004](adr/0004-auth-sessions.md).
- Staff accounts require TOTP 2FA; sensitive actions (refund approval, manual wallet adjustment, pricing changes, role changes) require step-up re-authentication and, above configurable thresholds, **maker–checker** approval by a second admin.
- Full controls list in [security.md](security.md).

## 7. WhatsApp channel

- `GET /api/v1/whatsapp/webhook` answers Meta's verification challenge; `POST` verifies `X-Hub-Signature-256` against the raw body, dedupes by message id (`wamid`), persists, enqueues, and returns 200 immediately.
- A deterministic **conversation state machine** (per `wa_id`) lives in Redis with a sliding TTL (default 15 min); transcripts and outcomes are stored in `conversations`/`messages` in PostgreSQL.
- Menus use interactive *list* (≤10 rows) and *reply button* (≤3) messages, with numeric fallbacks ("reply 1–9").
- Payment from WhatsApp is via a **hosted checkout link** (Paystack/Monnify) or a **wallet confirmation link** that opens an authenticated web page. Wallet PINs and passwords are **never** collected in chat ([ADR-0009](adr/0009-whatsapp-payments.md)).
- Outside the 24-hour customer-service window only approved templates are sent (payment receipts, order status).
- Messages never contain full NIN, full meter-owner details, document links without expiry, or other sensitive data.
- "Talk to support" creates a `support_ticket`, pauses the bot for that conversation, and routes replies from the admin support inbox through the same number.

## 8. Assisted services (CAC, NIN, affidavits)

Modelled as `service_requests` (with an optional linked paid `order`) and a separate workflow state machine:

`DRAFT → SUBMITTED → UNDER_REVIEW → (AWAITING_CUSTOMER_INFO ↔ UNDER_REVIEW) → ASSIGNED → IN_PROGRESS → SUBMITTED_TO_AUTHORITY → COMPLETED | REJECTED | CANCELLED`

- Work is assigned to vetted `partners` (accredited CAC agents, licensed NIMC front-end partners, legal practitioners/commissioners for oaths) via `partner_assignments`.
- `COMPLETED` for CAC may only be set when an official certificate/registration number is uploaded; the UI always states the platform is an intermediary and **not** CAC, NIMC or a court.
- NIN data: Servora only collects what the partner needs, encrypts NIN at field level, never calls NIMC systems directly, and never offers "modification" outside official NIMC processes.

## 9. Deployment topology

```mermaid
flowchart TB
  Internet --> LB[Nginx :443<br/>TLS, HSTS, limit_req]
  LB --> WEBC[web container]
  LB --> ADMC[admin container<br/>optional IP allow-list]
  LB --> APIC[api containers ×N]
  WRKC[worker containers ×N]
  APIC & WRKC --> PGM[(Managed PostgreSQL<br/>PITR backups)]
  APIC & WRKC --> RDM[(Redis<br/>AOF enabled)]
  APIC & WRKC --> OBJ[(Object storage)]
```

Environments: `development` (docker compose, mocks allowed), `staging` (provider sandboxes, separate DB/keys), `production` (live keys only). Config is validated with Zod at boot; secrets come from environment/secret manager only. Details will be in `docs/deployment.md` (Phase 7).

## 10. Observability

- Structured JSON logs (pino) with request/correlation IDs propagated into jobs; PII and secrets redacted by a logger serializer.
- Prometheus metrics (`/metrics`, internal only): order outcomes by service/provider, provider latency, queue depth, DLQ size, webhook failures, ledger invariant status.
- Health: `/health/live`, `/health/ready` (DB, Redis).
- Queue dashboard (Bull Board) mounted in the admin app behind `jobs:read` permission.
- Alerts: DLQ non-empty, ledger imbalance, provider float below threshold, reconciliation mismatch, spike in `REQUIRES_REVIEW`.

## 11. Compliance notes (must be reviewed by counsel)

- **NDPA 2023**: lawful basis and consent capture, privacy notice, data minimisation, retention schedule, data-subject request handling, breach response, DPO designation, and cross-border transfer assessment for hosting/providers.
- **Stored value**: wallets are designed as **closed-loop, non-withdrawable, service-only prepaid balances** with no P2P transfers or cash-out. Whether this requires CBN licensing or a licensed partner must be confirmed before enabling customer wallets in production. Agent float wallets are the same.
- **Professional services**: CAC filings via accredited agents; affidavits sworn before authorised commissioners; NIN services only through licensed NIMC partners.
