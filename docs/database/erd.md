# Database Design (ERD)

PostgreSQL 16 via Prisma. Conventions:

- Primary keys: `uuid` (UUIDv7 generated in the app for index locality; `gen_random_uuid()` default as fallback).
- Table names `snake_case` plural (Prisma `@@map`), columns `snake_case`.
- Every table has `created_at timestamptz default now()`; mutable tables also have `updated_at`.
- Money: `bigint` kobo columns suffixed `_kobo`. Currency column `char(3)` defaulting to `NGN`.
- Soft deletes only where business-required (`deleted_at`); financial tables are never deleted.
- Raw-SQL migrations add what Prisma cannot express: CHECK constraints, append-only triggers, the deferred ledger balance trigger, partial unique indexes.

Tables marked ➕ are additions to the required list, needed for correctness or security.

## 1. Identity & access

```mermaid
erDiagram
  users ||--o{ user_roles : has
  roles ||--o{ user_roles : grants
  roles ||--o{ role_permissions : includes
  permissions ||--o{ role_permissions : in
  users ||--o{ sessions : "logs in"
  users ||--o| customer_profiles : has
  users ||--o| agents : "may be"
  organizations ||--o{ organization_members : has
  users ||--o{ organization_members : joins
  agents ||--o{ agents : refers

  users {
    uuid id PK
    string phone UK "E.164, nullable"
    string email UK "nullable, citext"
    string password_hash
    string transaction_pin_hash
    enum status "ACTIVE|SUSPENDED|PENDING_VERIFICATION"
    timestamptz phone_verified_at
    string totp_secret_enc
    timestamptz last_login_at
  }
  sessions {
    uuid id PK
    uuid user_id FK
    uuid family_id
    string refresh_token_hash UK
    timestamptz expires_at
    timestamptz revoked_at
    string ip
    string user_agent
  }
  customer_profiles {
    uuid id PK
    uuid user_id FK,UK
    string first_name
    string last_name
    string whatsapp_wa_id UK
    timestamptz consent_accepted_at
    string consent_version
  }
  agents {
    uuid id PK
    uuid user_id FK,UK
    string business_name
    enum tier "BRONZE|SILVER|GOLD|CUSTOM"
    enum status "PENDING|APPROVED|SUSPENDED|REJECTED"
    string referral_code UK
    uuid referred_by_agent_id FK
    uuid approved_by FK
  }
  roles { uuid id PK
    string code UK }
  permissions { uuid id PK
    string code UK "resource:action" }
```

➕ `sessions`, `role_permissions`, `organizations`, `organization_members` (corporate accounts, Phase 6), `otp_codes` (hashed OTPs; omitted from diagram).

## 2. Catalogue & pricing

```mermaid
erDiagram
  service_categories ||--o{ services : groups
  services ||--o{ service_products : offers
  service_products ||--o{ service_pricing : "priced by"
  service_providers ||--o{ product_provider_routes : serves
  service_products ||--o{ product_provider_routes : "routed via"
  commission_rules }o--|| services : "applies to"

  services {
    uuid id PK
    uuid category_id FK
    string code UK "AIRTIME|DATA|ELECTRICITY|CABLE_TV|CAC_BN|CAC_LTD|NIN_ASSIST|AFFIDAVIT"
    enum kind "INSTANT|ASSISTED"
    bool is_active
  }
  service_products {
    uuid id PK
    uuid service_id FK
    string code UK "e.g. MTN-DATA-1GB-30D, IKEDC-PREPAID"
    string network_or_biller
    bigint face_value_kobo "null for variable amount"
    bigint min_amount_kobo
    bigint max_amount_kobo
    jsonb attributes
    bool is_active
  }
  service_pricing {
    uuid id PK
    uuid product_id FK
    enum audience "CUSTOMER|AGENT"
    string agent_tier "nullable"
    enum mode "FIXED|DISCOUNT_BPS|MARKUP_BPS"
    bigint price_kobo
    int bps
    bigint fee_kobo
    timestamptz effective_from
    timestamptz effective_to
  }
  service_providers {
    uuid id PK
    string code UK "VTPASS|..."
    enum status "ACTIVE|DISABLED"
    jsonb capabilities
  }
  product_provider_routes {
    uuid product_id FK
    uuid provider_id FK
    string provider_product_code
    bigint cost_kobo
    int bps_cost
    int priority
  }
  commission_rules {
    uuid id PK
    uuid service_id FK
    uuid product_id FK "nullable"
    string agent_tier "nullable"
    enum kind "SALE|REFERRAL"
    int bps
    bigint flat_kobo
    bigint cap_kobo
    timestamptz effective_from
    timestamptz effective_to
  }
```

➕ `product_provider_routes` (provider routing/failover and cost per provider).

## 3. Orders, payments, providers

```mermaid
erDiagram
  users ||--o{ orders : places
  orders ||--|{ order_items : contains
  orders ||--o{ order_status_history : logs
  orders ||--o{ payment_records : "paid by"
  orders ||--o{ provider_transactions : "fulfilled by"
  orders ||--o{ refunds : "refunded by"
  payment_records ||--o{ refunds : source
  orders ||--o{ transactions : "customer view"
  service_providers ||--o{ provider_transactions : executes

  orders {
    uuid id PK
    string order_number UK "human ref e.g. SVR-24K9F7Q2"
    uuid user_id FK
    uuid agent_id FK "nullable"
    uuid service_id FK
    enum channel "WEB|WHATSAPP|AGENT_PORTAL|ADMIN"
    enum status
    enum payment_method "CARD_TRANSFER|WALLET"
    bigint subtotal_kobo
    bigint fee_kobo
    bigint discount_kobo
    bigint total_kobo
    string idempotency_key "UK with user_id"
    string payment_reference
    string provider_reference
    jsonb beneficiary "phone/meter/smartcard (masked copy for display)"
    timestamptz paid_at
    timestamptz completed_at
    timestamptz expires_at
  }
  order_items {
    uuid id PK
    uuid order_id FK
    uuid product_id FK
    int quantity
    bigint unit_price_kobo
    bigint unit_cost_kobo
    uuid pricing_id FK
    jsonb pricing_snapshot
  }
  payment_records {
    uuid id PK
    uuid order_id FK "nullable (wallet funding)"
    uuid wallet_id FK "nullable"
    enum purpose "ORDER|WALLET_FUNDING"
    enum gateway "PAYSTACK|MONNIFY|WALLET"
    string reference UK
    string gateway_reference
    bigint expected_kobo
    bigint paid_kobo
    bigint fee_kobo
    enum status "INITIALIZED|PENDING|SUCCESS|FAILED|ABANDONED|REQUIRES_REVIEW"
    timestamptz verified_at
    jsonb verification_payload
  }
  provider_transactions {
    uuid id PK
    uuid order_id FK
    uuid provider_id FK
    int attempt_no
    string request_id UK
    string provider_reference
    enum status "PENDING|SUCCESS|FAILED|UNKNOWN"
    string token_enc "electricity token, encrypted"
    jsonb request_redacted
    jsonb response_redacted
    int latency_ms
    int requery_count
  }
  refunds {
    uuid id PK
    uuid order_id FK
    uuid payment_record_id FK
    bigint amount_kobo
    enum destination "WALLET|ORIGINAL_METHOD"
    enum status
    string reason
    uuid requested_by FK
    uuid approved_by FK
    string gateway_refund_ref
  }
  transactions {
    uuid id PK
    uuid user_id FK
    uuid order_id FK
    enum type "PURCHASE|WALLET_FUNDING|REFUND|COMMISSION|ADJUSTMENT"
    bigint amount_kobo
    enum direction "DEBIT|CREDIT"
    string description
  }
```

`transactions` is the **customer-facing activity feed** (denormalised, read-optimised). It is not the source of truth for balances — `ledger_*` is.

➕ `order_status_history`.

## 4. Wallets & ledger

```mermaid
erDiagram
  users ||--o{ wallets : owns
  wallets ||--|| ledger_accounts : "backed by"
  ledger_transactions ||--|{ ledger_entries : "balanced set"
  ledger_accounts ||--o{ ledger_entries : posts
  ledger_transactions o|--o| ledger_transactions : reverses
  agents ||--o{ agent_commissions : earns
  commission_rules ||--o{ agent_commissions : "computed by"
  orders ||--o{ agent_commissions : generates

  wallets {
    uuid id PK
    uuid user_id FK
    enum type "CUSTOMER|AGENT"
    uuid ledger_account_id FK,UK
    enum status "ACTIVE|FROZEN"
  }
  ledger_accounts {
    uuid id PK
    string code UK
    enum type "ASSET|LIABILITY|REVENUE|EXPENSE|EQUITY"
    enum normal_side "DEBIT|CREDIT"
    bigint balance_kobo "CHECK >=0 when allow_negative=false"
    bool allow_negative
    int version
  }
  ledger_transactions {
    uuid id PK
    string kind
    string idempotency_key UK
    uuid order_id FK
    uuid payment_record_id FK
    uuid refund_id FK
    uuid reverses_transaction_id FK
    uuid created_by FK
  }
  ledger_entries {
    uuid id PK
    uuid ledger_transaction_id FK
    uuid account_id FK
    enum direction "DEBIT|CREDIT"
    bigint amount_kobo "CHECK > 0"
    bigint balance_after_kobo
  }
  agent_commissions {
    uuid id PK
    uuid agent_id FK
    uuid order_id FK
    uuid rule_id FK
    jsonb rule_snapshot
    bigint base_kobo
    bigint amount_kobo
    enum status "PENDING|CREDITED|REVERSED"
    uuid ledger_transaction_id FK
  }
```

Unique: `agent_commissions (order_id, agent_id, kind)`; `wallets (user_id, type)`.

## 5. Assisted services & documents

```mermaid
erDiagram
  users ||--o{ service_requests : submits
  service_requests o|--o| orders : "paid via"
  service_requests ||--o{ service_request_events : timeline
  service_requests ||--o{ partner_assignments : "assigned to"
  partners ||--o{ partner_assignments : handles
  service_requests ||--o{ documents : attaches
  users ||--o{ documents : uploads

  service_requests {
    uuid id PK
    string request_number UK
    uuid user_id FK
    uuid service_id FK
    uuid order_id FK
    enum type "CAC_BUSINESS_NAME|CAC_LTD|NIN_ENROLMENT|NIN_MODIFICATION|AFFIDAVIT"
    enum status
    jsonb form_data "non-sensitive fields"
    bytea sensitive_data_enc "encrypted fields (e.g. NIN)"
    string nin_blind_index
    string official_reference "e.g. RC/BN number once issued"
    uuid assigned_manager_id FK
  }
  partners {
    uuid id PK
    enum type "CAC_AGENT|NIMC_PARTNER|LEGAL_PRACTITIONER"
    string name
    string licence_number
    enum status "ACTIVE|SUSPENDED"
    uuid user_id FK "partner portal login, nullable"
  }
  partner_assignments {
    uuid id PK
    uuid service_request_id FK
    uuid partner_id FK
    enum status "OFFERED|ACCEPTED|DECLINED|COMPLETED|REVOKED"
    bigint fee_kobo
    uuid assigned_by FK
  }
  documents {
    uuid id PK
    uuid owner_user_id FK
    uuid service_request_id FK
    enum category "ID_CARD|PASSPORT_PHOTO|SIGNATURE|CERTIFICATE|AFFIDAVIT_FINAL|RECEIPT|OTHER"
    string storage_key UK
    string mime_type
    bigint size_bytes
    string sha256
    enum scan_status "PENDING|CLEAN|INFECTED|FAILED"
    enum visibility "CUSTOMER|STAFF_ONLY"
    timestamptz deleted_at
  }
```

➕ `partners`, `service_request_events`.

## 6. Channels, support, platform

```mermaid
erDiagram
  customer_profiles ||--o{ conversations : has
  conversations ||--o{ messages : contains
  users ||--o{ support_tickets : opens
  support_tickets ||--o{ support_ticket_messages : thread
  conversations o|--o{ support_tickets : escalates
  users ||--o{ notifications : receives

  conversations {
    uuid id PK
    string wa_id
    uuid user_id FK
    enum status "BOT|HUMAN|CLOSED"
    string last_flow
    timestamptz last_inbound_at "24h window"
  }
  messages {
    uuid id PK
    uuid conversation_id FK
    string wamid UK
    enum direction "IN|OUT"
    string type
    jsonb content_redacted
    enum delivery_status "SENT|DELIVERED|READ|FAILED"
  }
  support_tickets {
    uuid id PK
    string ticket_number UK
    uuid user_id FK
    uuid order_id FK
    enum status "OPEN|PENDING_CUSTOMER|ESCALATED|RESOLVED|CLOSED"
    enum priority
    uuid assignee_id FK
  }
  notifications {
    uuid id PK
    uuid user_id FK
    enum channel "WHATSAPP|SMS|EMAIL|IN_APP"
    string template
    jsonb payload
    enum status "QUEUED|SENT|FAILED"
    string dedupe_key UK
  }
```

Platform tables (no diagram):

| Table | Purpose | Key constraints |
|---|---|---|
| `webhook_events` | Raw inbound webhooks (Paystack, Monnify, WhatsApp) | UNIQUE `(source, external_event_id)`; `signature_valid`, `processed_at`, `error` |
| `idempotency_keys` | API idempotency | UNIQUE `(scope_user_id, key)`; `request_hash`, `response_status`, `response_body`, `locked_until`, `expires_at` |
| ➕ `outbox_events` | Transactional outbox | `topic`, `payload`, `dedupe_key` UNIQUE, `published_at`, partial index on unpublished |
| ➕ `reconciliation_runs` / `reconciliation_items` | Recon results and exceptions | |
| ➕ `approval_requests` | Maker–checker | `action`, `payload`, `requested_by`, `approved_by` (≠ requested_by CHECK), `status` |
| `audit_logs` | Append-only audit trail | trigger blocks UPDATE/DELETE; index `(entity_type, entity_id)`, `(actor_id, created_at)` |
| `system_settings` | Typed key/value config with version history | `key` UNIQUE, `value jsonb`, `updated_by` |
| ➕ `otp_codes` | Hashed OTPs | `(user_id/phone, purpose)` index, `expires_at` |

## 7. Key indexes

- `orders (user_id, created_at desc)`, `orders (status, updated_at)` (sweepers), `orders (agent_id, created_at)`.
- `payment_records (status, created_at)` partial where status in (`INITIALIZED`,`PENDING`).
- `provider_transactions (status, updated_at)` partial where status in (`PENDING`,`UNKNOWN`).
- `ledger_entries (account_id, created_at)`, `ledger_entries (ledger_transaction_id)`.
- `service_requests (status, type, created_at)`, `(assigned_manager_id, status)`.
- `transactions (user_id, created_at desc)`.
- `audit_logs (created_at)` — candidate for monthly partitioning at scale.
