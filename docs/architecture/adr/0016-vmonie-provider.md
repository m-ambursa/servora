# ADR-0016: VMonie as a bills/VTU provider

## Context
The business buys airtime, data, electricity and cable TV through the VMonie Business API
(docs.vmonieweb.com). VMonie differs from VTpass (ADR-0013) in ways that matter for safety:

- **No sandbox.** Every call made with a key moves real money.
- Purchases take a required `Idempotency-Key` (16–64 of `[A-Za-z0-9_-]`). The same key with the
  same body returns the original bill; the same key with a different body is a 409.
- A lost response can be recovered with `GET /bills/by-key/{key}` (404 if no bill was created).
- Statuses are `PENDING`, `SUCCESSFUL`, `FAILED` and `REVERSED`. `FAILED` and `REVERSED` are
  refunded to the VMonie wallet in full.
- Electricity billers are one per DisCo. The meter type comes from `POST /bills/validate`, not
  from the purchase request.
- Webhooks are signed: `Vmonie-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "t.body">`. They are
  retried for 24 hours and can arrive out of order.
- Commission is credited later as a separate `COMMISSION` wallet entry; the bill is charged at
  `totalMinor`.

## Decision
- `VmonieProvider` (`src/integrations/vtu/vmonie.provider.ts`) implements the existing
  `VtuProviderAdapter` port. The pipeline is unchanged.
  - Our attempt `requestId` (Lagos minute stamp + order number + attempt, about 24 alphanumeric
    characters) is the `Idempotency-Key`. One attempt = one key = at most one bill.
  - **Definitive failures** are only the documented errors that charge nothing: insufficient
    funds (→ `PROVIDER_LOW_BALANCE`, raising the low-balance alert), invalid phone/meter, amount
    limits, unknown product/biller, rejected quotes/bills, and auth/IP/suspension/rate-limit
    refusals (→ `PROVIDER_UNAVAILABLE`). These fail over to the next route.
  - **Everything else is unknown** and the adapter throws: 5xx, timeouts, unparseable bodies,
    409 `IDEMPOTENCY_KEY_REUSED`, undocumented codes, unknown statuses, and a bill whose
    `idempotencyKey` is not ours. The pipeline then requeries by key; it never buys again.
  - Requery is `GET /bills/by-key/{requestId}`. 404 maps to `NOT_FOUND`, which the pipeline
    trusts only after 10 minutes.
  - `SUCCESSFUL` prepaid electricity without a token stays `PENDING`, as with VTpass.
  - Data purchases send `amountMinor` equal to the price we sold at, so a plan VMonie has
    repriced is refused (`AMOUNT_MISMATCH`) instead of charged at a new price.
- **Electricity meter type.** Our catalogue keeps prepaid and postpaid products per DisCo; both
  route to the same VMonie biller (`power-ikedc|prepaid`, `power-ikedc|postpaid`). Verification
  calls `/bills/validate` and refuses a meter of the other type with `METER_TYPE_MISMATCH`, so
  the customer is told to pick the right option before paying.
- **Catalogue.** Billers and fixed-price products are synced. Airtime and electricity reuse the
  shared product codes (`AIRTIME_MTN`, `ELECTRICITY_IKEDC_PREPAID`), so VMonie and VTpass can
  be routes for the same product. Data and cable plans are VMonie's own and get a `VM` marker
  (`DATA_MTN_VM_MTN_1GB_30D`). VMonie biller ids are mapped to our network/DisCo codes by an
  alias table, falling back to the id itself. Cable "renew current bouquet" is not offered
  through VMonie (no such product in its API).
- **Webhooks** arrive at `POST /api/v1/webhooks/vtu/:provider` (`/webhooks/vtu/vmonie`). The
  port gained an optional `parseWebhook`, so business modules never import the vendor adapter.
  - The signature and its age (±5 minutes) are checked in constant time. Anything else is
    rejected with 401 and not stored.
  - Each delivery is stored once (`webhook_events`, unique on source + delivery id), without the
    token or the customer's number and name.
  - A job then calls `FulfilmentService.requeryOnProviderEvent`, which asks VMonie by key and
    applies that answer through the normal path. **The webhook body never settles an order.**
    It only makes the requery happen now rather than at the next scheduled time. It also resumes
    orders parked in `REQUIRES_REVIEW`.
  - A `bill.reversed` for an attempt we already settled cannot be undone automatically (the
    customer may have used the airtime). It is logged as an error and audited as
    `provider.reversed_after_success` for a person to handle.
- **Configuration.** `VMONIE_API_URL`, `VMONIE_API_KEY`, `VMONIE_WEBHOOK_SECRET`. A key without
  the URL or the secret fails validation in every environment. The provider row starts
  `DISABLED`.
- **Testing.** VMonie has no sandbox, so no test calls it. Unit tests check the contract
  against documented shapes; integration tests drive the real adapter through a local fake
  (`test/support/fake-vmonie.ts`) that implements key replay, by-key, validate, catalogue,
  wallet and signed webhooks.

## Consequences
- First live use needs care: start with small amounts, compare each bill in the VMonie
  dashboard, and keep the provider at low priority until the outcome mapping is confirmed with
  real responses.
- Orders settle at `totalMinor`. Commission arrives later as a wallet entry, so the provider
  float in our ledger runs slightly below VMonie's real wallet balance. The float check
  (`GET /wallet`) shows the drift. Booking commission as revenue (from VMonie's statement) is
  left for the Phase 6 commissions/settlement work.
- A reversal after success needs a person; there is no admin screen for it until Phase 7.
