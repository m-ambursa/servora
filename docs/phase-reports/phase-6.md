# Phase 6 report — Commercial features

Status: **complete in code and tests.**
- All suites pass, including two new end-to-end journeys: an agent from application to a commission credit, and a business account from opening to a purchase on its wallet and a statement.
- Lint, format, typecheck and production builds are clean.
- **Reserved accounts have not been run against Monnify itself.** No Monnify sandbox credentials or contract with reserved accounts enabled yet (see §4). They are tested against a local fake that follows Monnify's documented responses.

Design: [ADR-0017](../architecture/adr/0017-agents-commissions-business-accounts.md). Money flows: [transactions.md §7](../architecture/transactions.md).

## 1. Completed work

**Agents** (`apps/api/src/modules/agents/`)
- Application (business name, address, state, accepted agent terms) → staff approve or reject → suspend and reinstate. A rejected applicant can re-apply. Staff and unverified phones cannot apply.
- Approval (`agents:approve` + step-up) grants the AGENT role, opens the agent wallet and switches pricing to **agent prices per tier**. Tiers are changed by staff.
- The portal is scoped to the caller's own agent record: no agent id appears in any agent-facing URL, and customers are shown as a masked beneficiary or "Ada O.".
- Portal API: dashboard for a date range (wallet balance, delivered sales by service, commission earned, held, credited and reversed), sales with CSV, commissions (with anything owed), referrals.

**Referrals**
- Each agent has a referral code and link (`/register?ref=CODE`). First touch is kept for good; self-referral is refused, also by a database CHECK.
- Referral commission is paid on purchases inside `referrals.window_days` of sign-up, to an APPROVED referrer who is not the buyer. For an agent's own sale, it goes to the agent who recruited them.

**Commissions** (`apps/api/src/modules/commissions/`, `packages/shared/src/commission.ts`)
- Rules: per service, optionally per product and/or tier; SALE or REFERRAL; flat + basis points; optional cap; effective from/to. The most specific rule wins (product + tier > product > tier > service), then the newest.
- Rules are never edited. Creating or retiring one is a **maker–checker approval**. The preview shows sample amounts, the rule it replaces per product and tier, and warns when commission would exceed the margin.
- Accrual once per (order, agent, kind) when an order is delivered, from the settlement transaction's outbox event, using the rule as it stood when the order was created; a snapshot is stored.
- Held for `commissions.hold_hours` (default 24 h), then credited by a job every 10 minutes: debt owed to us is repaid first, then the wallet is credited.
- **Reversal**: a held commission is cancelled; a credited one is taken back from the wallet, and any shortfall becomes a receivable recovered from later commissions. Wallets never go negative.
- **Reversing a delivered order** (provider reversed it after reporting success): staff confirm with the provider and call `POST /admin/orders/:id/reverse-delivery` (step-up). One transaction mirrors the settlement, reverses commissions, and fails and refunds the order.

**Reserved accounts** (`apps/api/src/modules/payments/reserved-accounts.*`, `monnify.gateway.ts`)
- Dedicated bank account numbers per wallet (agents and business wallets) through Monnify. The account reference is derived from the wallet, so a repeat or race can only find one account. A lost create response is recovered by looking the account up, never by retrying blindly.
- The BVN or NIN is sent to Monnify once and **never stored**: not in the database, the audit log or logs. A test searches the database for it.
- Incoming transfers: the webhook is checked (HMAC-SHA512), then the transfer is **verified with Monnify** by its transaction reference and credited through the same code as card funding. Redeliveries cannot credit twice; non-naira transfers are held for review; transfers to unknown accounts are audited.

**Business accounts** (`apps/api/src/modules/organizations/`)
- Open → staff verify (or reject); suspend and reinstate. RC numbers are unique.
- Roles: OWNER, ADMIN, BUYER, VIEWER, with an optional monthly spend limit per member. Only owners manage owners; the last owner is protected. Adding a member never reveals whether an account exists.
- One business wallet, funded by card or reserved account. A member pays their own order from it with their own PIN; role and month-to-date spend are re-checked under the wallet lock. Refunds go back to the business wallet.
- Statements: opening balance, money in and out, closing balance, CSV export. Every read is membership-scoped (non-members get 404).

**Web app** (`apps/web`)
- `/agent`: application, under review, rejected (re-apply), and the dashboard with the referral link and the bank-transfer account. `/agent/sales`, `/agent/commissions`, `/agent/referrals`.
- `/business`: list and open; `/business/[id]`: wallet (card or transfer funding), members, statement (CSV), purchases.
- Order page: "Pay from {business}" for members who may buy. Registration accepts a referral code. Dashboard cards for the agent portal and business accounts. Terms: agent and business sections.

## 2. Files

| Area | Files |
|---|---|
| Shared | `commission.ts` (+ `.test.ts`), `schemas/commercial.ts` |
| API | `modules/agents/*`, `modules/commissions/*`, `modules/organizations/*`, `modules/payments/reserved-accounts.*`, `payments.service.ts`, `integrations/payments/payment-gateway.port.ts`, `monnify.gateway.ts` (+ spec), `fulfilment.service.ts` (accrual, delivered-order reversal), `order-state.ts`, `wallet.service.ts` (business wallets), `service-requests.service.ts`, `common/reporting/send-csv.ts` |
| Database | migration `20261203190000_agents_commissions_organizations` |
| Web | `app/(app)/agent/**`, `app/(app)/business/**`, `components/agent-nav.tsx`, `components/commercial-bits.tsx`, `lib/commercial.ts`, order page, register, dashboard, payment callback, terms |
| Tests | `apps/api/test/agents-commissions.int.test.ts` (12), `reserved-accounts.int.test.ts` (8), `organizations.int.test.ts` (9), `support/fake-monnify.ts`, `support/agents.ts`; `apps/web/e2e/commercial.spec.ts`, a11y pages |
| Docs | ADR-0017, `transactions.md` §7 and jobs, `development.md`, this report |

## 3. Tests run and results

| Suite | Result |
|---|---|
| Shared unit (vitest) | 87 passed (12 new commission tests) |
| API unit | 99 passed |
| API integration (real PostgreSQL + Redis) | 184 passed (29 new) |
| End-to-end (Playwright: real Next build + API + worker) | 17 passed (2 new commercial journeys) |
| Accessibility (axe, WCAG 2.1 A/AA, light + dark) | `/agent` and `/business` added |
| Lint / Prettier / typecheck / builds | clean |

**Phase 6 acceptance criteria**

| Criterion | Covered by |
|---|---|
| Commission calculations (flat, bps, caps, tier overrides, effective dates) unit-tested | `packages/shared/src/commission.test.ts`: bps rounding, flat, flat + bps, caps, bigint amounts, specificity order, tier overrides, start inclusive / end exclusive at sale time, newest wins, input rules |
| Commission reversal on refund | Integration: reversing a delivered order claws back a credited commission; a shortfall becomes a receivable recovered from the next commission; a held commission is cancelled without a ledger posting. Ledger balances checked in each |
| Referral attribution | Integration: sign-up attribution and unknown codes; referred customer's purchase within the window only; recruiting agent paid on a recruited agent's sale, not on their own |
| Agent cannot see other agents' data | Integration: "an agent sees only their own sales, commissions and referrals" (lists, CSV and dashboard); there is no agent id in any agent route |

**Bugs found and fixed while testing**
- A business-wallet member who paid by card got 404 when the payment page checked the result. Owners and admins of the business can now confirm it; buyers cannot see it (tested).
- Earlier undrained jobs in a test consumed the scripted provider failures, hiding a refund path; the test now drains first.

## 4. Outstanding items and credentials needed

**Credentials**
- **Monnify** API key, secret and contract code with **reserved accounts enabled**, sandbox first; webhook URL `/api/v1/webhooks/monnify`. Until then, bank-transfer funding returns 503 and card funding is used.
- **Business decisions**: agent prices per tier, commission rules, `commissions.hold_hours`, `referrals.window_days`.
- **Legal review** of the agent and business sections of the terms. The wallet-regulation decision (plan §4 A3) also covers business wallets.

**Deferred by plan**
- Back-office screens (agent review, tiers, commission rules and approvals, business verification, delivered-order reversal) arrive with the admin app in Phase 7. These are API-only for now, exercised by the integration and e2e tests.
- Agent and partner payouts to bank accounts: commissions are paid into the agent wallet only.
- Agent performance reports belong to Phase 7 analytics.

## 5. Decisions made

1. **Agent discounts are prices, not commissions.** Commission is a separate, rule-driven expense with a snapshot, so every figure can be reproduced.
2. **Hold before paying** commission, because deliveries can still be reversed; clawbacks never push a wallet negative.
3. **First-touch referrals for a fixed window**, never reassigned.
4. **Transfers are verified with Monnify** before any credit; the webhook alone is never trusted.
5. **Identity numbers are passed through, never kept.**
6. **Business purchases are serialised on the business wallet**, so limits cannot be beaten by parallel orders.
