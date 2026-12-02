# ADR-0012: Payment and fulfilment boundaries in Phase 2

## Context

Phase 2 builds orders, payments, the ledger and refunds before any VTU provider adapter exists (Phase 3) and before live gateway credentials are available. ADR-0006 forbids fabricated provider responses outside development and test. The original plan listed Bull Board for queue inspection.

## Decision

1. **No mock payment gateway, in any environment.**
   - The Paystack and Monnify adapters are real HTTP clients.
   - An adapter without credentials reports `isConfigured() = false`, and payment initialization returns 503 `PAYMENT_GATEWAY_NOT_CONFIGURED`.
   - Integration tests exercise the real Paystack adapter against a local HTTP server, written in test code, that reproduces Paystack's documented responses.
   - Monnify is unit-tested with stubbed HTTP and stays *awaiting credentials* until it is validated in the sandbox.
2. **Fulfilment registry.**
   - Services become orderable only when a `ServiceFulfilmentSpec` (input validation) and a `VtuProviderAdapter` for an active route are both registered.
   - In Phase 2 nothing is registered in production code, so every order returns `SERVICE_UNAVAILABLE`.
   - Tests register scripted fakes. Phase 3 registers real adapters.
3. **Provider outcomes.**
   - Adapters return SUCCESS/FAILED only for definitive answers and throw on anything ambiguous.
   - The pipeline never sends a second purchase while an attempt is unresolved: it requeries the same `requestId`.
   - Failover happens only after a confirmed failure.
4. **Queue console instead of Bull Board.**
   - Three permissioned, audited endpoints under `/admin/jobs` (queue counts, dead-letter list, retry) replace Bull Board.
   - This avoids a second UI with its own session handling inside the API; the admin app (Phase 6) renders them.

## Consequences

- Nothing can be sold until Phase 3 adapters exist. This is intended.
- Live payment behaviour still needs a Paystack test-key run and Monnify sandbox validation once credentials are provided.
- Operations get fewer queue features than Bull Board offers (no job editing or log tailing); logs remain in the structured application logs.
