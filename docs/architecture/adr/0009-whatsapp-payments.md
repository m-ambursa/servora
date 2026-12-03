# ADR-0009: Paying from WhatsApp

## Context
WhatsApp chat history is stored on devices and backups; collecting PINs/passwords in chat trains users into phishing-prone behaviour and leaks secrets.

## Decision (accepted — implemented in Phase 4, see ADR-0014)
- Card/transfer/USSD: bot sends a hosted checkout link (Paystack/Monnify) tied to the order reference; fulfilment starts only after server-side verification; bot then confirms in chat.
- Wallet: bot sends a short-lived (10 min), single-use, signed link to a web confirmation page where the user signs in and enters their transaction PIN. The link is bound to the user's account.
- Monnify reserved accounts (dedicated virtual account per user) can be offered for wallet funding by bank transfer.

## Consequences
One extra tap for wallet users from WhatsApp, in exchange for never exposing credentials in chat. Implemented this way; **product sign-off is still requested** before launch.
