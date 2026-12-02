# ADR-0006: Provider adapters and mock policy

## Context
VTU/bill aggregators, PSPs, WhatsApp and notification vendors change over time and differ by commercial terms. We must not fabricate provider responses in real environments.

## Decision
- Core logic depends on interfaces (`PaymentGateway`, `VtuProvider`, `BillsProvider`, `MessagingChannel`, `SmsSender`, `EmailSender`, `ObjectStorage`, `MalwareScanner`). Implementations live in `src/integrations/<vendor>`.
- Provider selection is data-driven (`product_provider_routes`, priorities, enable/disable from admin).
- Timeouts and ambiguous responses map to `UNKNOWN`, never `FAILED`. Every adapter must implement `requery`.
- `Mock*` adapters are clearly labelled, deterministic, and **only** selectable when `APP_ENV ∈ {development, test}`; config validation fails at boot otherwise. Staging uses vendor sandboxes.
- Initial vendor targets (subject to commercial confirmation): Paystack and Monnify for payments; an aggregator with a public sandbox (VTpass is the first candidate) for airtime/data/electricity/cable; Meta WhatsApp Cloud API; an SMS vendor (e.g. Termii) and SMTP/transactional email.
- Adapter contract tests run against recorded sandbox fixtures; live sandbox smoke tests run only when credentials are present.

## Consequences
Swapping a vendor = new adapter + route config. Integrations awaiting real credentials are listed in the implementation plan.
