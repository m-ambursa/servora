# Phase 3 report — Digital services

Status: **complete in code and tests.**
- The test suites pass, lint and typecheck are clean, and the built API and worker boot.
- **Not yet verified against the real VTpass sandbox**: no credentials were available (see §4).

## 1. Completed work

**Provider adapters** (`apps/api/src/integrations/vtu/`)
- **VTpass adapter**, covering airtime, data, electricity (12 DisCos, prepaid and postpaid) and cable TV (DStv/GOtv renew and bouquet change, StarTimes).
  - Endpoints: pay, requery, merchant-verify, service variations (including VTpass's `varations` spelling) and wallet balance.
  - Auth headers: api-key + secret-key on POST, api-key + public-key on GET.
  - Request ids start with the Africa/Lagos `YYYYMMDDHHmm` stamp, as VTpass requires.
  - Conservative response mapping:
    - Only documented "not processed" codes are failures.
    - `018` is flagged as low float.
    - Requery `015` is "not found".
    - Ambiguous codes, 5xx, junk and answers for other request ids are thrown as *unknown*.
  - Prepaid electricity delivered without a token stays pending.
- **Development mock** (`MOCK_VTU`): behaviour depends on the number's last digits. It is refused in staging and production by env validation and by the module factory.
- `VtuModule` registers configured adapters. The VTpass provider row is created `DISABLED` until staff enable it.

**Services** (`apps/api/src/modules/vtu/`)
- **Validation specs** for AIRTIME, DATA, ELECTRICITY and CABLE_TV:
  - Whole-naira amounts and Nigerian phone normalisation.
  - The network prefix is a *warning* stored on the order, never a rejection (numbers can be ported).
  - Meter and smartcard numbers are normalised and masked for display.
  - A contact phone defaults to the account's own.
- **Customer verification**: `POST /services/verify-customer`.
  - The provider lookup is cached in Redis for 30 minutes and tries the active routes in order.
  - Electricity and cable orders without a cached verification get 422 `VERIFICATION_REQUIRED`.
  - The DisCo minimum amount is enforced, and a DStv/GOtv renewal must equal the quoted renewal amount.
- `GET /services/network-hint?phone=` returns the likely network, marked as a hint.
- **Catalogue sync**: a daily job, plus `POST /admin/providers/catalogue-sync`.
  - It creates missing products and routes (`costBps 0`) and applies provider face-value changes, which are reported and audited.
  - It retires routes and products the provider dropped.
  - It never overrides staff choices (name, active flag, min/max, route cost or priority), and ignores an empty provider list.
- Unpriced products are hidden from the public catalogue, and product listings now include `attributes` (meterType, subscriptionType).
- **Bulk pricing**: `POST /admin/catalogue/pricing/bulk` sets DISCOUNT_BPS or MARKUP_BPS for every product of a service, optionally one network or biller, optionally only unpriced ones.
  - It goes through four-eyes approval (`pricing.publish_bulk`), and the product set is re-evaluated at approval time.
- **Product PATCH** now accepts min and max amounts.
- **Tokens**:
  - `GET /orders/:id/token` lets the owner read their token.
  - `GET /admin/orders/:id/token` needs `orders:manage` and step-up, and is audited.
  - Tokens are AES-GCM encrypted with the attempt id as associated data. Order detail shows the units.

**Pipeline and float**
- Request ids now look like `202612022115S7K2M9Q4X1A1`.
- A requery "not found" is trusted only after 10 minutes, then the attempt fails over or the order is refunded.
- Units and provider cost are stored per attempt, and settlement books the **provider-reported cost** (bounds-checked; otherwise the route cost).
- **Float**:
  - The balance is polled every 15 minutes (`last_balance_kobo`).
  - `provider.low_balance` is raised when the balance falls below the per-provider threshold or a purchase is declined for low float. It is de-duplicated hourly and logged and audited; Phase 4 adds notifications.
  - Threshold PATCH endpoint.
  - Float top-up through maker–checker (`provider.float_topup`: request needs `providers:manage` + step-up, approval needs `reconciliation:manage`; posts Dr PROVIDER_FLOAT / Cr BANK:OPERATING).
  - `GET /admin/providers/:id/float` compares the ledger balance with the reported one.
- Migration `20261202214055_provider_balance_and_cost`: provider balance and threshold columns; attempt units and cost.

## 2. Files

- `apps/api/src/integrations/vtu/`:
  - `vtu-provider.port.ts` (extended), `vtpass.provider.ts`, `mock-vtu.provider.ts`, `vtu.module.ts`
  - Specs for the VTpass and mock adapters.
- `apps/api/src/modules/vtu/`:
  - `service-specs.ts`, `customer-verification.service.ts`, `catalogue-sync.service.ts`, `provider-float.service.ts`, `vtu-bootstrap.service.ts`
  - `vtu.controller.ts`, `vtu.module.ts`
- Changed:
  - `orders/fulfilment.service.ts` (request ids, NOT_FOUND, actual cost, low-balance alert)
  - `orders/orders.service.ts` (async validation with context; token)
  - `orders/orders.controller.ts`
  - `catalogue/catalogue-admin.service.ts` (bulk pricing)
  - `catalogue/admin-catalogue.controller.ts`, `catalogue/catalogue.controller.ts`
  - `common/config/env.schema.ts`, `app.module.ts`
- Tests:
  - `apps/api/test/vtu.int.test.ts`
  - `apps/api/test/support/fake-vtpass.ts`
  - `apps/api/test/fixtures/vtpass/*.json` with a README
  - Updated `payments.int.test.ts`, `support/fake-vtu.ts` and the env spec.
- Docs:
  - ADR-0013
  - `docs/architecture/transactions.md` (fulfilment as built, jobs, float)
  - `docs/development.md` (VTU in development, mock behaviour)
  - `.env.example`, `README.md`, `IMPLEMENTATION_PLAN.md`

## 3. Tests executed

| Suite | Result |
|---|---|
| `packages/shared` unit | 63 passed |
| `apps/api` unit (includes 13 VTpass contract tests, 3 mock tests, env guards) | 57 passed |
| `apps/api` integration (real PostgreSQL 16 + Redis 7) | 107 passed (12 new), **3 consecutive runs** |
| ESLint (type-aware), Prettier, `tsc` typecheck, production build | clean |
| Built bundle smoke test, `VTU_MOCK_ENABLED=true` | API ready check OK, `MOCK_VTU` registered, network hint OK; worker started all queues and the catalogue sync schedule |

The new integration tests drive the **real VTpass adapter over HTTP** against a local server shaped like VTpass's documented API:

| Scenario | Result |
|---|---|
| Catalogue sync → products hidden until priced → bulk price → approval → visible | ✅ |
| Re-sync keeps a staff rename, reports a provider price change, retires a dropped plan | ✅ |
| Data purchase settled at VTpass's charged cost (₦485 for a ₦500 plan); margin and float exact | ✅ |
| Airtime: kobo amounts rejected, network mismatch kept as a warning | ✅ |
| Electricity: order without verification → 422; invalid meter → 422; below the DisCo minimum → 422; token encrypted at rest; owner can read it, another customer gets 404; staff reveal needs step-up and is audited | ✅ |
| Cable: renewal must equal the quoted amount; bouquet change sends `change` + variation | ✅ |
| **(5)** Lost response → requery with the same id → SUCCESS, **exactly one** pay call | ✅ |
| "Not found" before 10 minutes → still unknown; after → FAILED → refunded | ✅ |
| Pending → requery → delivered | ✅ |
| Low VTpass balance (`018`) → failed → refund, **one** alert, audited | ✅ |
| Balance check stores the reported balance; threshold flags it low; float top-up posts only after a second approver | ✅ |
| Ledger invariants: **zero** findings at the end | ✅ |

## 4. Not verified in this environment

- **No calls to the real VTpass sandbox.**
  - The fixtures and the fake server follow VTpass's public documentation, from memory of it, not from recorded traffic.
  - Field names to confirm against the sandbox: `total_amount` as our cost, token fields (`purchased_code`, `mainToken`, `token`), `Min_Purchase_Amount`, `Renewal_Amount`, and the balance response shape.
  - Response codes to confirm: the full list of failure codes.
  - To confirm the adapter: replace the fixtures with recorded responses, then make one purchase per service in the sandbox.
- **DisCo and bouquet coverage**: the DisCo list is static in the adapter; bouquets come from VTpass's variations.
- **Docker / CI**: same as Phase 2 (no Docker daemon here; no GitHub Actions runs seen).

## 5. Outstanding / deferred

- **Phase 4**:
  - Notifications for `order.completed`, `order.failed`, `refund.completed` and `provider.low_balance`, including token delivery by WhatsApp/SMS.
  - The customer UI for verification and buying.
- **Provider statement reconciliation** (matching VTpass transaction history to `provider_transactions`) is not built. Float reconciliation is a report only and creates no findings.
- **Re-enabling routes**: a route retired by sync stays retired if the provider lists the plan again; staff re-enable it. This is deliberate.
- **Margin guard**: a provider price rise on a FIXED-priced product is reported, not blocked.
- **Second aggregator**: not built. The port, registry and failover support it.

## 6. External credentials required

| Credential | Needed for | Status |
|---|---|---|
| VTpass sandbox API key, secret key and public key | Verifying the adapter, then end-to-end tests per service | **Awaiting** |
| VTpass live keys + funded wallet + IP whitelisting | Production sales | Awaiting |
| Paystack / Monnify keys (from Phase 2) | Card and transfer payments | Awaiting |

## 7. Architectural decisions in this phase

ADR-0013 covers:
- VTpass adapter registration and its DISABLED start.
- Conservative response mapping, and the 10-minute rule for "not found".
- Settlement at actual cost.
- The verification cache.
- Catalogue sync that never overrides staff, and hidden unpriced products.
- Four-eyes bulk pricing and float top-ups.
- A mock that is refused outside development and test.
