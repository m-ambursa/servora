# Phase 4 report — Customer channels

Status: **complete in code and tests.**
- All suites pass, including a Playwright end-to-end suite that drives the real web app, API and worker.
- Lint, format, typecheck and the production builds are clean.
- **Not yet verified against Meta, SMTP or a real Paystack account**: no credentials were available (see §4).

## 1. Completed work

**WhatsApp intake** (`apps/api/src/modules/whatsapp/`, `src/integrations/whatsapp/`)
- `GET /whatsapp/webhook` answers Meta's verification challenge (text/plain) only for the configured verify token.
- `POST /whatsapp/webhook`:
  - Verifies `X-Hub-Signature-256` (HMAC-SHA256 over the raw body, constant-time). No app secret → 503; bad or missing signature → 401, and nothing is stored.
  - Parses text, interactive (button/list replies), template quick-reply buttons and delivery statuses.
  - Stores each message once (unique `wamid`), links the conversation to an existing account by phone, and queues `whatsapp.inbound` through the outbox.
  - Delivery statuses never move backwards.
- Meta Cloud API sender (text, reply buttons, lists, templates) with Meta's limits checked before sending.
- A mock sender for development and tests. Env validation and the module factory refuse it in staging and production.

**Bot** (`bot.service.ts`, `conversation-state.ts`)
- Menu 1–9: Buy Airtime, Buy Data, Pay Electricity, Pay Cable TV, CAC, NIN, Affidavit, Track Transaction, Talk to Support.
  - Items 5–7 say online requests open soon and offer support (Phase 5).
- Flows:
  - **Airtime**: network → number ("My number" button) → amount (whole naira, product min/max) → confirm.
  - **Data**: network → plan → number → confirm.
  - **Electricity**: DisCo → prepaid/postpaid → meter verified (name masked to initials) → amount (DisCo minimum) → confirm.
  - **Cable**: provider → smartcard verified → renew at the quoted amount, or change bouquet (re-verified for that bouquet) → confirm.
  - **Track**: last five orders as a list, or a typed order number → status, total, date and a link.
  - **Support**: opens a ticket and hands over to a human.
- Every confirmation shows the server quote (fee and total) and a terms link. Orders go through `OrdersService` with idempotency key `wa:{wamid}` and channel `WHATSAPP`.
- **Payment**:
  - Card/transfer/USSD → hosted checkout link.
  - Wallet (only when enabled, active and a PIN is set) → signed single-use link to the web.
  - "Cancel order" cancels the unpaid order.
  - The bot never asks for a PIN, password or card details.
- **Robustness**:
  - Redis state with a TTL; an expired flow is explained ("your session timed out… nothing was ordered").
  - Per-user Redis lock; messages are handled once even when a job retries.
  - MENU/HI/0 and CANCEL work everywhere.
  - Three invalid answers return to the menu.
  - Non-text messages get an explanation; unexpected errors say "nothing was charged — reply MENU".
  - Messages older than one hour are ignored.
- **First contact** creates a verified customer account with an unusable password (web sign-in starts with "Forgot password"). Consent `whatsapp-v1` is recorded at the first confirmation. A web account that never verified its phone is activated, since WhatsApp proved the number.

**Wallet links** (`wallet-links.service.ts`)
- `POST /wallet-links/describe` and `POST /wallet-links/confirm` (idempotent).
- Each link is an HMAC-signed token `{order, user, expiry, nonce}` with a key derived from `HMAC_KEY`, valid for `WALLET_LINK_TTL_SECONDS`.
- It is bound to the account (403 `LINK_WRONG_ACCOUNT`) and single use (410 `LINK_USED`, burned only after a successful payment).
- A Redis lock prevents double submission (409 `LINK_IN_USE`). Tampering → 400 `LINK_INVALID`; expiry → 410.

**Support inbox** (`apps/api/src/modules/support/`)
- **Customers**: open, list and read tickets (internal notes hidden) and reply. A ticket can be linked to one of the customer's own orders.
- **Staff** (`support:read`, `support:respond`, `support:escalate`):
  - Filtered inbox (status, channel, assigned to me); a ticket view that includes the WhatsApp transcript.
  - Replies and internal notes; assignment; status changes.
- **WhatsApp handover**:
  - While a conversation is HUMAN, the bot is silent and relays messages to the ticket.
  - Staff replies go out as "Support: …" only inside the 24-hour window (422 `WHATSAPP_WINDOW_CLOSED` otherwise).
  - Resolving or closing the ticket returns the conversation to the bot with a closing message.
  - Replies on web tickets notify the customer.

**Notifications** (`apps/api/src/modules/notifications/`)
- Templates for payment received, order completed (with the electricity token), order failed, refund completed, support reply and provider low balance.
  - Each template renders per channel: in-app, WhatsApp text plus an approved-template fallback, SMS, email.
- **Channel rules**:
  - In-app is always written.
  - WhatsApp when the user prefers it or has a conversation.
  - SMS only when WhatsApp is not used, and only for tokens, failures and refunds.
  - Email when an address exists.
  - Users can switch WhatsApp, SMS and email off (`PATCH /customers/me`; migration `notification_preferences`).
- Delivery is de-duplicated per `dedupeKey:channel` through the outbox (5 attempts, then FAILED). Tokens are decrypted only at send time.
- **Hooks**:
  - Orders now emit `order.payment_received` (not for wallet payments).
  - Provider low-balance alerts reach staff holding `providers:manage` (in-app + email, hourly de-duplication).
- `GET /notifications`, `GET /notifications/unread-count`, `POST /notifications/:id/read`, `POST /notifications/read-all`.
- Email: an SMTP adapter (nodemailer) and a mock.

**Other API additions**
- `GET /orders/:id/receipt.pdf`: a one-page PDF for the owner, once paid; 409 before payment, 404 for others. It is written by a small in-repo PDF writer (no dependency).
- `GET /auth/csrf`: returns the cookie session's CSRF token so the web app recovers it after a reload.

**Design system** (`packages/ui`)
- Tailwind v4 tokens as CSS variables, with light and dark values and a manual override (`data-theme`). WhatsApp green is the accent; text and controls use measured AA shades (ADR-0014).
- Components: Button, Field (label, hint and error wired with `aria-describedby`/`aria-invalid`), Input, Textarea, native Select, Card, Badge, Alert (role alert/status), Spinner, Skeleton, EmptyState, Toast (polite live region).
- Visible focus rings; motion turned off under `prefers-reduced-motion`.

**Customer web app** (`apps/web`, Next.js 16 App Router)
- **Pages**:
  - Home, sign in, register (with SMS code step), forgot password.
  - Dashboard, buy hub, airtime, data, electricity, cable TV.
  - Order details (payment, live status, token reveal, receipt download, timeline), transactions (filter, pagination).
  - Wallet (balance, funding, PIN, history), profile (name, notification switches, password).
  - Notifications, support (new request, list, conversation).
  - Wallet-link confirmation (`/pay/wallet`), payment callback (`/payments/callback`).
  - CAC/NIN/affidavit "coming soon" pages, terms and privacy.
- **Data and forms**:
  - TanStack Query for data; React Hook Form + Zod, reusing the shared schemas.
  - Server field errors are mapped onto the form fields.
  - Every data view has loading, empty and error states.
- **Buying**:
  - Prices always come from `POST /orders/quote`.
  - Order creation reuses its idempotency key for identical retries.
  - The network hint preselects the network and warns about a mismatch without blocking.
  - Meters and smartcards must be verified first; DisCo minimums are shown and enforced.
- **Payment and auth**:
  - The callback page trusts nothing from the redirect: it calls the API's server-side verify.
  - Auth uses cookies via a same-origin proxy, CSRF on every mutation, and one transparent refresh on 401.
  - Sign-in redirects only to relative paths.
- **Layout**: mobile-first, with a bottom tab bar on phones, a top navigation on desktop, a skip link, and a theme toggle (system/light/dark).
- **Security headers**: nosniff, frame DENY, referrer policy, permissions policy.

## 2. Files

- **API, new**:
  - `src/integrations/whatsapp/*`, `src/integrations/email/*`
  - `src/modules/whatsapp/*`, `src/modules/support/*`, `src/modules/notifications/*`
  - `src/modules/orders/receipt.service.ts`, `src/common/pdf/simple-pdf.ts`
  - Migration `20261203094621_notification_preferences`
- **API, changed**:
  - `app.module.ts`, `env.schema.ts` (+ spec), `job-registry.ts` (queues `notifications`, `whatsapp`)
  - `orders.service.ts`, `orders.controller.ts`, `orders.module.ts`, `auth.controller.ts`
  - `customers.controller.ts`, `provider-float.service.ts`
- **Web**: `packages/ui/**`, `apps/web/**` (including `e2e/**` and `playwright.config.ts`).
- **Tests**: `apps/api/test/whatsapp.int.test.ts`; `apps/web/e2e/*.spec.ts`, `apps/web/e2e/support/*` (stack, fake Paystack, prepare).
- **Tooling**:
  - `eslint.config.js` (browser globals, untyped `.mjs` scripts, the react-hook-form submit pattern)
  - `.prettierignore`, `.gitignore`
  - `.github/workflows/ci.yml` (new `e2e` job)
- **Docs**:
  - ADR-0014; ADR-0009 now Accepted; ADR index
  - `docs/development.md` (web app, e2e, driving the bot, connecting Meta, template list)
  - `.env.example`, `README.md`, `IMPLEMENTATION_PLAN.md`

## 3. Tests executed

| Suite | Result |
|---|---|
| `packages/shared` unit | 63 passed |
| `apps/api` unit (includes new env guards for WhatsApp and email) | 57 passed |
| `apps/api` integration (real PostgreSQL 16 + Redis 7) | 127 passed (20 new), **3 consecutive runs** |
| `apps/web` Playwright e2e (real Next build, API and worker; mock VTU; fake Paystack; axe) | 13 passed, **3 consecutive runs** |
| ESLint (type-aware), Prettier, `tsc` (api, web, ui), `next build`, API build | clean |

**WhatsApp integration tests** (signed simulated payloads against the real webhook, worker handlers run inline):

| Scenario | Result |
|---|---|
| Verification challenge: right token → challenge as text; wrong → 403 | ✅ |
| Bad, missing or mismatched signature → 401, nothing stored | ✅ |
| The same message delivered three times → stored once, one reply | ✅ |
| Delivery status "read" is not downgraded by a late "delivered" | ✅ |
| Greeting → 9-item list menu; unknown text → menu | ✅ |
| 5/6/7 → "talk to support" options | ✅ |
| Expired Redis state → "session timed out" + menu; CANCEL clears the flow | ✅ |
| Three invalid answers → back to the menu | ✅ |
| Image message → polite explanation | ✅ |
| Airtime: invalid number and kobo amounts re-prompted → quote → checkout link → Paystack webhook → delivered; "payment received" and "successful" sent on WhatsApp; in-app notifications written; account created with WhatsApp name and consent | ✅ |
| Data: network-mismatch warning → wallet link → other account 403, tampered 400, wrong PIN refused → paid once → reuse 410 | ✅ |
| Electricity: unknown meter re-prompted; name masked (`M*** C****`), no address in chat; minimum enforced; token delivered on WhatsApp after payment | ✅ |
| Cable: verify → renew at ₦10,500 quoted; change bouquet → DStv Padi | ✅ |
| Track: no orders; list of recent orders; typed order number | ✅ |
| Handover: ticket opened, bot silent, messages relayed; staff reply delivered; internal note not sent; resolve → bot again | ✅ |
| Staff reply after 25 hours → 422 `WHATSAPP_WINDOW_CLOSED` | ✅ |
| Web ticket: staff reply visible and notified; another customer gets 404 | ✅ |
| PDF receipt: 409 before payment, valid PDF with order number and amount after, 404 for others | ✅ |
| `GET /auth/csrf` → null without a session; matches the login token with one | ✅ |

**End-to-end (Playwright, Pixel 7 emulation; accessibility also on desktop):**

| Scenario | Result |
|---|---|
| Airtime paid by card through the fake hosted checkout → callback verifies → delivered → receipt is a PDF | ✅ |
| Cancelled checkout → "Payment not completed" → order still awaiting payment | ✅ |
| Data from the wallet: wrong PIN refused, right PIN → delivered | ✅ |
| Electricity: unknown meter error, verification, minimum shown, card payment, token revealed | ✅ |
| Cable: card verified, renewal preselected at ₦10,500, wallet payment → delivered | ✅ |
| Transactions and dashboard list the orders | ✅ |
| Protected page → sign-in with `next` → wrong password message → back to the page | ✅ |
| Registration validation → SMS code step | ✅ |
| Session survives a reload (CSRF recovered) and saves the profile | ✅ |
| axe WCAG 2.1 A/AA: 6 public and 11 signed-in pages, light and dark, mobile and desktop → **0 violations** | ✅ |

**Bugs found and fixed by these tests**
- **Bot**: a rule that stopped a flow before it began (for example, a non-Nigerian number) produced the generic error message. It now shows the specific reason.
- **Bot**: postpaid was listed before prepaid; prepaid now comes first.
- **Web**: after signing in from a protected page, a cached "signed out" answer bounced the user back to sign-in. The cache is now reset at sign-in, and the shell redirects only on a fresh answer.

## 4. Not verified in this environment

- **Meta WhatsApp Cloud API**: no credentials.
  - Payload shapes follow Meta's public documentation, from memory of it.
  - Field names to confirm with real traffic: `interactive.button_reply`/`list_reply`, template `button`, and the status names.
  - The five template names must be created and approved in Meta Business Manager; the parameter order is in `docs/development.md`.
- **Paystack**: the e2e suite uses a local fake (REST, hosted page, signed webhook), not Paystack test mode, because no test key is available. The Phase 2 adapter tests still apply.
- **SMTP**: email delivery has been exercised only with the mock sender.
- **Docker / GitHub Actions**: same as earlier phases. The new `e2e` CI job has not run on GitHub yet.
- **Real devices**: only Chromium mobile and desktop emulation; no Safari/iOS run.

## 5. Outstanding / deferred

- **Phase 5**: the CAC, NIN and affidavit flows (currently "coming soon" with a route to support).
- **Phase 6**: the agent portal.
- **Phase 7**: the admin dashboard UI, including a support inbox screen (the API exists now).
- **Media from WhatsApp**: images and documents are acknowledged but not downloaded. They will be needed for Phase 5 uploads.
- **Passwordless web sign-in for WhatsApp-created accounts** (OTP login): currently "Forgot password".
- **Wallet funding UI** sends the user to the gateway; Monnify reserved accounts are not offered yet.
- **Email receipts** are plain text; branded HTML emails come later.
- **Rate limits** apply per client IP. The web app relies on Nginx appending the client address (ADR-0014); confirm in the Phase 7 deployment.
- **shadcn/ui**: the plan named it. The primitives follow the same pattern (cva + tailwind-merge, copy-in components) but use native elements instead of Radix, to avoid dependencies. Radix-based components can be added if richer widgets (dialogs, comboboxes) are needed.

## 6. External credentials required

| Credential | Needed for | Status |
|---|---|---|
| Meta Business account, WhatsApp number, phone number id, permanent access token, app secret, verify token | WhatsApp bot | **Awaiting** |
| Approved WhatsApp templates (5, see development guide) | Messages outside the 24-hour window | **Awaiting** |
| SMTP credentials and a verified sending domain | Email notifications | **Awaiting** |
| Paystack test/live keys, Monnify keys | Card/transfer payments (web and WhatsApp links) | Awaiting (since Phase 2) |
| VTpass sandbox/live keys | Real deliveries | Awaiting (since Phase 3) |
| Business WhatsApp number for links (`NEXT_PUBLIC_WHATSAPP_NUMBER`) | "Chat on WhatsApp" buttons | Awaiting |

## 7. Architectural decisions in this phase

**ADR-0014** covers:
- WhatsApp intake (signature, de-duplication, outbox, stale messages).
- The Redis state machine with per-user locks.
- Masked names in chat; account creation on first contact.
- Signed single-use wallet links.
- Human handover and the 24-hour window.
- Notification channel rules and de-duplication.
- The same-origin web proxy with CSRF recovery and client-IP handling.
- The in-repo PDF writer and the design-system tokens and contrast.

**ADR-0009** (paying from WhatsApp) is now Accepted as implemented. Product sign-off is still requested.
