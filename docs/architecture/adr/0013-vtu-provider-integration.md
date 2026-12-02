# ADR-0013: VTU provider integration

## Context

Phase 3 makes airtime, data, electricity and cable TV sellable. Nigerian VTU aggregators differ in their APIs, but they share some risks:
- Responses can be ambiguous or lost.
- "Delivered" may arrive before an electricity token does.
- Plan lists and prices change without notice.
- The prepaid float can run out.

No provider sandbox credentials were available while this phase was built. ADR-0006 allows mocks only in development and test.

## Decision

1. **VTpass is the first real adapter.** It is registered only when `VTPASS_API_KEY`, `VTPASS_SECRET_KEY` and `VTPASS_PUBLIC_KEY` are all set.
   - Its provider row is created `DISABLED`, and staff enable it with step-up.
   - Production refuses the sandbox URL.
   - Route product codes are `serviceID|variation`, e.g. `mtn-data|mtn-10mb-100`, `ikeja-electric|prepaid` or `dstv|renew`.
2. **Response mapping is conservative.**
   - Only codes documented as "not processed" are definitive failures.
   - `099` and pending statuses are PENDING.
   - Requery `015` is NOT_FOUND.
   - Anything else, including `014` "request id exists", `083`, unknown codes, 5xx, unparseable bodies and answers about a different request id, is thrown as *unknown*, and the pipeline requeries.
   - The mapping is pinned by contract tests over fixtures. These are derived from VTpass's public docs and must be replaced with recorded sandbox responses.
3. **NOT_FOUND counts only after 10 minutes.** Until then it is treated as unknown; afterwards the attempt is FAILED and failover follows.
4. **Settle at the provider-reported cost** when it is plausible; otherwise use the route's configured cost. Routes created by catalogue sync start at `costBps = 0`.
5. **Customer verification is required for electricity and cable.**
   - The verified result is cached in Redis (`svc-verify:{productId}:{number}`, 30 minutes by default).
   - Orders are checked against it: the meter's minimum amount, and an exact renewal amount for pay-TV "renew".
   - Verification calls go through the product's active routes, in priority order.
6. **Catalogue sync never overrides staff.**
   - It creates missing products and routes, updates face values and reports the changes.
   - It retires routes the provider stops listing, and the product too if no active route remains.
   - It never touches names, active flags, min/max or route costs, and an empty provider list changes nothing.
   - New products have no price, so they are hidden from customers until a price is published. Bulk pricing (`pricing.publish_bulk`) goes through the same four-eyes approval as single prices.
7. **Float.**
   - The reported balance is polled. Below a per-provider threshold, or on a low-balance decline, `provider.low_balance` is raised (at most hourly).
   - Top-ups are posted only through maker–checker approval (Dr `PROVIDER_FLOAT` / Cr `BANK:OPERATING`).
8. **The development mock (`MOCK_VTU`, `VTU_MOCK_ENABLED`) is refused in staging and production** by env validation, and again in the module factory.

## Consequences

- Nothing can be sold in production until VTpass keys are configured, the provider is enabled, and prices are approved. This is intended.
- A provider repricing a plan changes our cost basis immediately. A FIXED customer price could then run at a loss until staff reprice. The sync summary and audit log list each face-value change so staff can act on it.
- Adding a second aggregator means writing one adapter and a route per product. The pipeline, verification and float handling need no changes.
- Meter and smartcard numbers are stored in plain text, masked in display: they are account identifiers, not secrets. Tokens are encrypted with the attempt id as associated data, and staff access to a token is audited.
