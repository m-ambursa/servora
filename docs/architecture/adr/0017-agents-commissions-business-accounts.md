# ADR-0017: Agents, commissions, referrals and business accounts

## Context
Phase 6 adds three commercial features on top of the existing order, wallet and ledger core:
1. **Agents** who buy for their customers at agent prices and earn commission.
2. **Referrals**: agents earn when people who joined with their link buy.
3. **Business (corporate) accounts**: a shared wallet that several people spend from, with
   limits and statements.

Agents and businesses also want to fund wallets by **bank transfer** to a dedicated account
number (Monnify reserved accounts), not only by card.

The rules from earlier phases still apply: integer kobo, double-entry ledger, server-side
verification of every payment, idempotent effects, no blind retries, and no personal data in
messages.

## Decision

### Agents
- `agents` row per user: PENDING → APPROVED | REJECTED; APPROVED ⇄ SUSPENDED. A rejected applicant
  may re-apply (same row, code and history). Staff and unverified phones cannot apply.
- Approval (`agents:approve` + step-up) grants the AGENT role and opens the AGENT wallet. An
  approved agent's orders are priced with `audience = AGENT` and their tier (there is no fallback
  to customer prices: products without an agent price are not sellable by agents), and are paid
  from the agent wallet. `order.agentId` records the seller.
- Every portal query is scoped by the caller's own agent row (`forUser`). There is no agent id in
  any agent-facing URL, so one agent cannot ask for another's data. Customer identities in the
  portal are the masked beneficiary or a short name (“Ada O.”); never a phone or email.

### Referrals
- Each agent has an 8-character code from an alphabet without look-alike characters.
  `/register?ref=CODE` pre-fills it; the API accepts only APPROVED agents' codes.
- **First touch, never changed**: `users.referred_by_agent_id` / `referred_at` at sign-up, and
  `agents.referred_by_agent_id` for agents recruited by agents. Self-referral is refused (and a
  database CHECK forbids an agent referring itself).
- A REFERRAL commission is due on an order when it is inside `referrals.window_days` of the
  referral, and the referrer is APPROVED and is not the buyer. For an agent's own sale, the
  referrer is the agent who recruited them; for anyone else's purchase, the agent whose code they
  signed up with.

### Commissions
- **Rules** (`commission_rules`): per service, optionally per product and/or tier, kind SALE or
  REFERRAL, `flat + floor(base × bps / 10 000)`, optional cap, `[effectiveFrom, effectiveTo)`.
  The applicable rule is the **most specific** (product + tier > product > tier > service), then
  the latest start, then the id, so the answer never depends on query order
  (`pickCommissionRule`, shared and unit-tested).
- Rules are never edited. A change is a new rule with a later start; retiring sets `effectiveTo`
  (or deletes a rule that never started). Creating and retiring go through **maker–checker
  approvals** (`commissions:manage`, a different person approves). The preview shows sample
  amounts, which existing rule it replaces per product and tier, and a warning when the commission
  exceeds the expected margin.
- **Accrual** happens once per (order, agent, kind) when an order reaches SUCCESS: the settlement
  transaction writes a `commission.accrue` outbox event. The base is the item price × quantity
  (fees excluded); the rule is chosen **as it stood when the order was created**, and a snapshot
  of it is stored with the figure.
- **Hold, then credit**: rows start PENDING with `available_at = now + commissions.hold_hours`
  (default 24 h). The `commission.release` job (every 10 minutes) credits due rows:
  `DEBIT EXPENSE:AGENT_COMMISSION`, `CREDIT` the agent wallet — after first paying off anything
  the agent owes (`ASSET:AGENT_RECEIVABLE:{agent}`). A hold of 0 credits immediately.
- **Reversal**: a PENDING commission is cancelled without a posting. A CREDITED one is clawed
  back: from the agent wallet up to its balance, and the rest is recorded as owed (receivable),
  recovered from later commissions. Wallet balances never go negative.

### Reversing a delivered order
`SUCCESS → REQUIRES_REVIEW` is now allowed for one case: the provider reversed a transaction after
reporting success (refunding our float). Staff confirm it with the provider, then
`POST /admin/orders/:id/reverse-delivery` (`orders:manage` + step-up) in one transaction:
- posts the exact mirror of the settlement (`order.unsettled`), so escrow holds the money again;
- reverses the order's commissions;
- fails the order and refunds it in full through the normal refund flow.

Assisted (service-request) orders are not reversed this way.

### Reserved accounts (bank-transfer funding)
- Per wallet, the account reference is deterministic (`SVRW{walletId}`), so a repeated or
  concurrent request can only ever find one account at the gateway. A lost create response is
  recovered by looking the reference up, never by retrying blindly.
- The BVN or NIN the bank needs is sent to Monnify once and **never stored** — not in the row,
  the audit log or logs. A test checks the database for it.
- A transfer webhook is only a hint. The worker **verifies the transaction with Monnify** by its
  transaction reference (`GET /api/v2/transactions/{ref}`), checks that it is a paid
  RESERVED_ACCOUNT transfer into one of our accounts, then records a `WALLET_FUNDING` payment keyed
  on `(gateway, transactionReference)` and credits it through the same code as card funding.
  Redelivered webhooks and replayed jobs cannot credit twice. Non-naira transfers are held for
  review; transfers to unknown accounts are audited and not credited.
- Available to approved agents and to business wallets.

### Business accounts
- `organizations` (PENDING_VERIFICATION → ACTIVE | REJECTED; ACTIVE ⇄ SUSPENDED), verified by
  staff (`customers:manage` + step-up). RC numbers are unique.
- Members with roles — OWNER, ADMIN (members, funding, statements), BUYER (buy only), VIEWER
  (statements only) — and an optional monthly spend limit per member. Only an owner can create or
  change owners, and the last owner can be neither demoted nor removed. Members are added by an
  existing customer account's phone or email; “not found” and “not eligible” (e.g. staff) give the
  same answer.
- One ORGANIZATION wallet per organisation (`wallets.organization_id`; a CHECK ties the wallet type
  to exactly one owner). It is funded by card or reserved account.
- A member pays **their own** pending order from it with their own PIN. Under the organisation
  wallet lock (which serialises the organisation's purchases) the role and the month-to-date
  spend (Lagos calendar month; paid, processing, delivered and in-review orders) are re-checked
  against the limit. `orders.organization_id` records it; refunds go back to the paying wallet.
- Statements are built from the wallet's ledger entries: opening balance (the balance after the
  last entry before the range), money in/out, closing balance, with CSV export (formula-injection
  safe). Every read is membership-scoped; non-members get 404.
- Gated by `wallets.organization.enabled`.

## Consequences
- Commission cost is visible in the ledger (`EXPENSE:AGENT_COMMISSION`), and every figure can be
  reproduced from its rule snapshot.
- Agent-price discounts are not commission entries; they show up as lower margin.
- A business wallet is stored value. The wallet-regulation decision (plan §4 A3) applies to it as
  it does to customer wallets.
- Back-office screens for agents, rules, approvals and organisations come with the admin app
  (Phase 7); in this phase they are API-only.
