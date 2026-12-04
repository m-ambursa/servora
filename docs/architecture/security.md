# Security Architecture

## 1. Threat model (summary)

| Asset | Main threats | Primary controls |
|---|---|---|
| Wallet & ledger balances | Double-spend races, forged payment confirmations, insider adjustments | Row locks + DB CHECKs, server-side PSP verification, maker–checker, append-only ledger |
| Payment webhooks | Spoofed/replayed events | HMAC verification on raw body, event-id dedupe, verify-with-gateway before applying |
| WhatsApp webhook | Spoofed messages, replay, flooding | `X-Hub-Signature-256`, wamid dedupe, per-number rate limits |
| Accounts | Credential stuffing, session theft, SIM-swap OTP abuse | Argon2id, lockout & throttling, rotating refresh tokens with reuse detection, step-up auth |
| Staff accounts | Phishing, privilege misuse | Mandatory TOTP, least-privilege permissions, audit logs, optional IP allow-list for admin origin |
| Personal data (NIN, IDs, documents) | Leakage via logs, messages, storage | Field encryption, private storage + short presigned URLs, log redaction, data minimisation |
| Provider/PSP credentials | Leakage from repo or logs | Env/secret manager only, never logged, secret scanning in CI |

## 2. Authentication

- Passwords: **Argon2id** (memory ≥ 19 MiB, t=2, p=1), min length 8 + breached-password-list check (offline top list).
- Customer login identifiers: phone (E.164 `+234…`) and/or email. Phone verified by OTP (6 digits, 5-minute expiry, hashed at rest, 5 attempts, resend throttled).
- Tokens: access JWT (HS512 via `jose`, algorithm pinned, 15-minute TTL, `kid` header with a previous-key slot for rotation) + opaque refresh token (256-bit, SHA-256 hashed in `sessions`), rotated on every use; presenting a used token revokes the session family.
- Web: tokens in `HttpOnly; Secure; SameSite=Lax` cookies (`__Host-` prefix); CSRF double-submit token on state-changing requests. Mobile/integration clients may use `Authorization: Bearer`.
- Staff: TOTP 2FA mandatory (RFC 6238, verified against the RFC test vectors; secret AES-GCM encrypted; per-step replay protection in Redis), enrolment forced at first login after the forced password change, 10 single-use recovery codes stored hashed; step-up (re-enter TOTP) for sensitive actions, valid 5 minutes.
- Transaction PIN for wallet debits (Argon2id, lockout).

## 3. Authorization

- RBAC tables: `roles`, `permissions`, `role_permissions`, `user_roles`. Permission strings `resource:action`.
- `@RequirePermissions('refunds:approve')` + global `PermissionsGuard`; deny by default (routes without a declared policy fail closed except those explicitly marked `@Public()`).
- Resource ownership checks in services (a customer can only read their own orders/documents; an agent only their own sales).
- Maker–checker for: manual wallet adjustments, refunds above threshold, provider float postings, role grants to staff, pricing publication.

## 4. Input/output hardening

- Every request body/query is parsed by a **strict Zod schema** (`ZodPipe`): unknown keys are rejected (mass-assignment protection) and failures return 422 problem details. The same schemas live in `packages/shared` for the frontends, and Swagger is generated from them.
- Prisma parameterised queries only; raw SQL limited to the ledger/locking layer using tagged templates (`$queryRaw`), never string concatenation.
- Helmet secure headers; strict CSP on admin app; React escaping + no `dangerouslySetInnerHTML` on user content.
- Centralised exception filter returns RFC 7807-style problem JSON without stack traces; correlation ID included.
- Rate limiting: Nginx `limit_req` at the edge + `@nestjs/throttler` with Redis storage (stricter buckets for login, OTP, verify-meter, purchase).
- File uploads: presigned PUT to a quarantine prefix, allow-listed MIME types (PDF, JPEG, PNG), max size, magic-byte check, malware scan before the file becomes available.

## 5. Data protection (NDPA 2023)

- Data minimisation per service. Retention follows [the retention schedule](../compliance/retention-schedule.md): a nightly `ops.retention` job deletes expired operational records; financial and statutory records follow the documented procedure.
- Field-level encryption (AES-256-GCM, envelope keys, `key_version` column) for NIN, BVN-like identifiers, dates of birth on ID-related requests; HMAC blind index for exact-match lookup.
- Logs: pino redaction of `password`, `pin`, `token`, `nin`, `authorization`, card data, phone (masked).
- Consent and privacy notice acceptance recorded with version and timestamp ([privacy notice template](../compliance/privacy-notice-template.md)). Data subject requests and breaches follow [the DSR procedure](../compliance/dsr-procedure.md); access requests are exported with `scripts/ops/dsr-export.sql`.
- No card data ever touches Servora (hosted checkout only) — keeps PCI-DSS scope minimal.

## 6. Audit

`audit_logs`: actor, actor role, action, entity type/id, before/after (redacted), IP, user agent, correlation ID, timestamp. Append-only (trigger), written in the same DB transaction as the change it records. All admin reads of sensitive data (documents, NIN) are also logged.

## 7. Secrets and environments

- `.env.example` documents every variable; real `.env*` files are git-ignored. CI runs secret scanning (gitleaks).
- Separate keys per environment; staging uses sandbox credentials only; production boot fails if any mock adapter or sandbox base URL is configured.
- Backups are checksummed and encrypted with `age` before leaving the host; restores go only into an empty database and are drilled monthly ([backup-restore.md](../operations/backup-restore.md)).

## 8. Security testing and the production edge

See [operations/security-testing.md](../operations/security-testing.md): the authorisation matrix test (every route, every role), `pnpm audit`, and the OWASP ZAP baseline run in CI. The production edge (TLS, HSTS, rate limits, admin allow-list, internal-only metrics) is described in the [deployment guide](../operations/deployment.md) and [ADR-0018](adr/0018-administration-and-production.md).
