# ADR-0018: Admin console, security testing and production operations

## Context

Phase 7 turns the platform into something a small operations team can run.

- **Admin console:** it needs every back-office function, with maker–checker and step-up preserved
  in the UI.
- **Evidence:** the authorisation model and edge hardening need proof, not just code review.
- **Deployment:** it has to work on modest infrastructure (one host, or a few) without giving up
  the money-safety rules from earlier phases.
- **NDPA:** it requires a retention schedule, data subject request handling and a privacy notice.

## Decision

1. **The admin console is a separate Next.js app (`apps/admin`) on its own host.**
   - It has its own first-party cookies and a nonce CSP. Pages are `no-store` and `noindex`.
   - nginx puts an IP allow-list in front of the whole host.
   - Destructive and money actions go through one `ActionButton` that asks for a reason, handles
     step-up (`STEP_UP_REQUIRED` → code prompt → retry) and sends an `Idempotency-Key` where the endpoint takes one. Approvals
     are a separate queue, and a request cannot be approved by the person who made it.
2. **Authorisation is tested from route metadata, not from a hand-written list of endpoints.**
   - The matrix test enumerates every Nest route, then fails on any of these:
     - a public route that is not reviewed
     - an admin or partner route without permissions
     - a sensitive action without step-up
     - any role that gets through where it lacks a permission
   - `@StaffOnly` covers the approval routes, where the permission depends on the request type and
     is checked in the handler.
3. **Metrics are computed on scrape from PostgreSQL and the queues.** There is no Prometheus client
   library and no in-process counters. A token-protected endpoint returns gauges for:
   - backlogs (outbox, webhooks, queues, dead letters)
   - stuck orders and failed refunds
   - provider float
   - the ledger check

   Alert rules and runbook sections are written for each. Gauges survive restarts, agree across
   replicas and expose no personal data.
4. **Deployment is a Docker Compose stack behind nginx.**
   - The API and the worker are one image; web and admin are Next standalone images. All run as
     non-root under tini, read-only, with all capabilities dropped.
   - Migrations are a one-shot `migrate` service that `api` and `worker` depend on.
   - nginx terminates TLS (TLS 1.2+, HSTS 2 years).
   - nginx overwrites `X-Forwarded-For`, so the apps can trust exactly one hop.
   - nginx re-resolves Docker DNS, so recreated containers are picked up.
   - nginx applies per-IP limits: general 30/s, auth 10/min, webhooks 300/s.
   - The metrics path and the dev-only storage path are blocked at the edge.
   - Kubernetes is not required. The same images run there if the business outgrows one host.
5. **Backups are logical dumps with a manifest, and restores go only into an empty database.**
   - `pg_dump -Fc` writes a SHA-256 checksum and a fingerprint: exact row counts per table plus
     ledger totals and invariants.
   - The dump is optionally encrypted with `age`.
   - `restore.sh` refuses a non-empty target, checks the checksum, restores in parallel and
     re-verifies the ledger.
   - Triggers are restored after the data (post-data section), so the balance-applying ledger
     trigger never double-counts.
   - A drill script proves an identical copy and records timings.
   - Point-in-time recovery (WAL archiving) is left to the managed database when one is used.
6. **Operational data is deleted automatically; financial and statutory records never are.**
   - A nightly `ops.retention` job deletes expired rows from these tables, in batches, and audits
     the counts:
     - OTPs
     - ended sessions
     - idempotency keys
     - published outbox events
     - notifications
     - WhatsApp messages
     - processed webhooks
   - Orders, payments, the ledger, audit logs, documents and profiles follow the documented
     retention schedule and DSR procedure, applied by the DPO.
7. **Empty values in env files mean "unset".** Docker passes `KEY=` as an empty string. `parseEnv`
   now drops empty strings before validation, so example files can list every key.

## Consequences

- One host is a single point of failure. The runbook and backups make recovery routine, not
  instant. Move PostgreSQL and Redis to managed services first when availability matters.
- Gauges built on each scrape run a handful of indexed `count`/`min` queries every 30 s. This is
  negligible at current volumes; revisit if scrape latency grows.
- The admin allow-list means staff need the office network or the VPN. This is deliberate.
- Erasure tooling (pseudonymising a closed account) is a documented manual procedure for now.
  Re-asking existing customers to accept a new privacy notice version is not built yet.
