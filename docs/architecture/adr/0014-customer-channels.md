# ADR-0014: Customer channels — WhatsApp bot, notifications and the web app

## Context
Phase 4 puts customers in front of the Phase 2–3 core through two channels: a WhatsApp bot
(Meta Cloud API) and a Next.js web app. Both must reuse the same order, payment and wallet
rules, never expose secrets in chat (ADR-0009), and keep working when Meta redelivers
webhooks, users go silent mid-flow, or two messages arrive at once.

## Decision

**WhatsApp intake**
- `POST /whatsapp/webhook` verifies `X-Hub-Signature-256` (HMAC-SHA256 over the raw body,
  constant-time compare) before parsing. No app secret → 503; bad signature → 401.
- Each message is stored once (unique `wamid`), the conversation's `lastInboundAt` is updated, and
  a `whatsapp.inbound` outbox event is written in the same transaction. The webhook answers fast;
  the bot runs in the worker. Delivery statuses only move forward (sent → delivered → read).
- Messages older than one hour are ignored (Meta catches up after outages).

**Bot state machine**
- State lives in Redis (`wa:state:{waId}`, TTL `WHATSAPP_SESSION_TTL_SECONDS`). The conversation
  row remembers the last flow, so an expired session is detected and explained instead of
  silently restarting.
- A per-user Redis lock (`SET NX PX`, compare-and-delete release) serialises a user's messages; a
  busy lock makes the job retry. A reply already sent for an inbound message (`inReplyTo`) is not
  sent again on retry.
- Global words: MENU/HI/0 → menu; CANCEL → clear. Three invalid answers return to the menu. Any
  unexpected error clears the flow and says "nothing was charged — reply MENU".
- Choices use interactive buttons/lists with ids, plus a numeric fallback; long lists page.
- Orders are created through `OrdersService` with idempotency key `wa:{wamid}` and channel
  `WHATSAPP` — the same pricing, verification and limits as the web.
- Customer names from meter/smartcard lookups are masked (initials) in chat; full numbers are
  masked too.
- A first-time WhatsApp user gets a customer account (phone verified by WhatsApp, status ACTIVE)
  with an unusable random password; signing in on the web starts with a password reset by SMS.
  Consent (`whatsapp-v1`) is recorded when they confirm their first order.

**Paying from WhatsApp** (ADR-0009, now Accepted)
- Card/transfer/USSD: the hosted gateway checkout link. Fulfilment still waits for server-side
  verification (webhook or verify).
- Wallet: a signed link `WEB_APP_URL/pay/wallet?t=…` — HMAC (key derived from `HMAC_KEY`) over
  `{order, user, expiry, nonce}`, valid for `WALLET_LINK_TTL_SECONDS`, bound to the user (403 for
  other accounts), single use (nonce burned only after a successful payment), with a Redis lock
  against double submission. The PIN is typed only on the web page.

**Human handover**
- Menu 9 opens a WhatsApp support ticket and sets the conversation to HUMAN; the bot stays silent
  and relays messages to the ticket. Staff replies go out as free-form text only inside Meta's
  24-hour window (422 `WHATSAPP_WINDOW_CLOSED` otherwise). Resolving the ticket returns the
  conversation to the bot.

**Notifications**
- One module renders every template per channel (in-app, WhatsApp, SMS, email). In-app is always
  written; WhatsApp is used when the user prefers it or has a conversation, SMS only when WhatsApp
  is not used (and only for tokens, failures and refunds), email when an address exists. Users can
  switch WhatsApp/SMS/email off.
- Rows are unique per `dedupeKey:channel` and delivered by the outbox, so event redelivery never
  sends twice. WhatsApp uses free-form text inside the 24-hour window and an approved template
  outside it. Electricity tokens are decrypted only at send time and only for the owner's
  channels; stored notification payloads hold no token.

**Web app**
- The browser only talks to the web origin: Next rewrites `/api/v1/*` to the API. Auth stays in
  HttpOnly cookies; mutating requests send the CSRF token (double submit). `GET /auth/csrf`
  returns the current token so a reloaded page can recover it (cross-origin pages cannot read it).
  An expired access token is refreshed once, transparently.
- Next's proxy forwards client headers unchanged and adds no `X-Forwarded-For`. Behind Nginx
  (which appends the client address) the API's `TRUST_PROXY_HOPS=1` therefore still resolves the
  real client IP for rate limits.
- Money is formatted from integer kobo strings with the shared helpers; the client never computes
  prices — totals come from `POST /orders/quote`.
- Receipts are a one-page PDF written by a ~60-line generator (Helvetica, WinAnsi; "NGN" instead of
  "₦"), avoiding a PDF dependency.

**Design system**
- `packages/ui`: shadcn-style primitives (cva + tailwind-merge) written in-repo without Radix —
  native radios, selects and checkboxes give accessibility for free. Tokens are CSS variables with
  light/dark values; WhatsApp green `#25D366` is the accent, while text and filled controls use
  measured shades (light primary `#0E7A4D` 5.37:1 on white; dark primary `#25D366` with
  `#0B141A` text 9.38:1).

## Consequences
- Bot behaviour is fully testable with signed simulated payloads and a mock sender; nothing
  depends on Meta during development.
- Wallet payments from WhatsApp take one extra tap, in exchange for never handling PINs in chat.
- Template messages (outside the 24-hour window) need Meta-approved templates named
  `payment_received`, `order_completed`, `electricity_token`, `order_failed`, `refund_completed`.
- The web app has no server-side session logic of its own; changing API origin needs a rebuild.
