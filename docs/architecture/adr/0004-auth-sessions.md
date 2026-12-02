# ADR-0004: Authentication and session management

## Context
Customers use web and WhatsApp; staff need stronger guarantees. Long-lived bearer tokens in browser storage are XSS-exposed.

## Decision
- Access token: JWT, 15 min, signing key identified by `kid` to support rotation.
- Refresh token: random 256-bit opaque value, stored hashed in `sessions`, rotated on each refresh; reuse of an old token revokes the whole session family.
- Browser delivery: `__Host-` HttpOnly Secure SameSite=Lax cookies, CSRF double-submit token on mutations. Non-browser clients may use bearer headers.
- Staff: mandatory TOTP and step-up for sensitive actions. Customer transaction PIN for wallet debits.
- Passwords and PINs: Argon2id.
- WhatsApp users are identified by their verified `wa_id` (phone number) and are linked to (or create) a customer account; anything that moves wallet money requires a web-authenticated confirmation (see ADR-0009).

## Consequences
Sessions are revocable server-side (logout everywhere, admin suspend). Requires CSRF handling in the web apps.
