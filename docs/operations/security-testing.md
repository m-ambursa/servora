# Security testing

Three automated checks, all in CI (`.github/workflows/ci.yml`):

| Check | What it proves | Where |
| --- | --- | --- |
| Authorisation matrix | Every route refuses the callers it should | `apps/api/test/authz-matrix.int.test.ts` (integration job) |
| Dependency audit | No known high or critical advisories in the lockfile | `pnpm audit --audit-level high` (security job) |
| OWASP ZAP baseline | Passive scan of the web app, admin console and API finds no failures | `scripts/security/zap-baseline.sh` (security job) |

## Authorisation matrix

The test reads Nest's own route metadata, so a new route is covered as soon as it exists. It
fails until someone reviews the route:

- **Public routes:** the set of public routes must equal a reviewed list (23 routes: auth entry
  points, health, the catalogue, signed storage links in dev and test, and HMAC-signed webhooks).
- **Admin and partner routes** must declare permissions. The only exceptions are the three
  `@StaffOnly` approval routes, where the handler checks the approver's permission for each request
  type.
- **Step-up:** the actions that move money, reveal protected data or change access must require it
  (17 routes).
- **Anonymous callers** get `401` on every non-public route.
- **Customers** get `403` on every admin and partner route.
- **Per role:** for each staff role and the partner role, every admin and partner route is
  refused (`403`) exactly where the role lacks a permission. Reads it holds are allowed.

## Dependency audit

```bash
pnpm audit --audit-level high
```

The workspace pins `effect` to 3.22.4 (`pnpm-workspace.yaml` overrides) to clear
GHSA-7589-6fvf-x4pw, which arrives via `@prisma/config`. Remove the override once Prisma ships a
fixed range.

## ZAP baseline

```bash
# Start a production build of the stack first (see the CI security job), then:
scripts/security/zap-baseline.sh http://localhost:3100                      # web
scripts/security/zap-baseline.sh http://localhost:3200                      # admin
scripts/security/zap-baseline.sh http://127.0.0.1:4200/api/v1/services     # API
```

Reports (HTML and JSON) go to `security-reports/`, which is git-ignored and uploaded as a CI
artifact. Rule levels are set in `scripts/security/zap-rules.tsv`:

- **FAIL:**
  - missing or weak CSP, HSTS, anti-clickjacking and content-type headers
  - cookies without HttpOnly, Secure or SameSite
  - server and framework version leaks
  - private IP disclosure
- **IGNORE 10027** (comments in minified bundles) and **10202** (no CSRF token in forms). Servora
  uses SameSite cookies plus a CSRF header on unsafe requests (ADR-0004), which ZAP's form
  heuristic cannot see.
- **WARN 10055** (`style-src 'unsafe-inline'`). React sets a few inline style attributes. Scripts
  are nonce-only with `strict-dynamic`.

The final Phase 7 run had **0 failures** on all three targets. Fixes it drove:

- the web app gained a nonce-based CSP like the admin console
- every form uses `method="post"`, so credentials can never land in a URL even before JavaScript
  loads
- the API CSP gained `form-action` and `base-uri`
- unknown paths outside `/api/v1` get a JSON 404 with the API's security headers, instead of
  Express's default page

## Production edge

Checked against the production compose stack (see the [deployment guide](deployment.md#6-verify)):

- HTTP redirects to HTTPS, and HSTS is two years
- unknown hosts get a TLS handshake refusal
- the metrics endpoint is not reachable from outside
- unsigned webhooks get `401`
- the admin host is `403` from addresses not on the allow-list
- logins are limited to 10/min per IP plus a burst of 10 at nginx, on top of the API's own lockout

After going live, run an SSL Labs test and a ZAP baseline against the real hosts.
