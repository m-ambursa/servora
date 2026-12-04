# Monitoring and alerting

Three layers, from the outside in:

1. **External checks.** Is the site reachable, with a valid certificate?
2. **Prometheus.** Is money moving through the system, and is anything stuck?
3. **In-app alerts.** These were built in earlier phases:
   - Low provider float alerts the staff who manage providers (in-app and email).
   - Ledger invariant findings appear under Reconciliation.
   - Dead letters appear under Jobs.

## Metrics endpoint

`GET /api/v1/health/metrics` serves Prometheus text format.

- **Auth:** it needs `Authorization: Bearer $METRICS_TOKEN`. When no token is configured it returns
  `404`.
- **Not public:** nginx answers `404` for this path on both public hosts. Prometheus scrapes
  `api:4000` on the internal network.
- **How values are built:** every gauge is computed from PostgreSQL and the queues on each scrape.
  The process keeps no counters, so nothing is lost on restart and several API replicas report the
  same values.
- **No personal data:** only counts, ages and provider balances. There are no customers, references
  or transaction amounts.

| Metric | Meaning |
| --- | --- |
| `servora_up` | 1 when the API answered |
| `servora_queue_jobs{queue,state}` | BullMQ jobs by queue and state (waiting, active, delayed, completed, failed), dead-letter queue included |
| `servora_outbox_pending` / `servora_outbox_oldest_due_seconds` | Outbox events not yet relayed, and how long the oldest due one has waited |
| `servora_webhooks_unprocessed` / `servora_webhook_oldest_unprocessed_seconds` | Signed provider callbacks stored but not processed |
| `servora_orders{status}` | Orders that are paid, processing, waiting for review or waiting for a refund |
| `servora_orders_in_flight_over_30m` | Paid or processing orders older than 30 minutes |
| `servora_refunds{status}` | Refunds pending approval, approved, processing or failed |
| `servora_provider_balance_kobo{provider}` / `…_low_balance_threshold_kobo` / `…_balance_age_seconds` | Float per active provider, its alert level and how fresh the reading is |
| `servora_ledger_check_passed` / `servora_ledger_check_age_seconds` | Result and age of the nightly ledger invariant check |

## Prometheus and Alertmanager

Start them with `docker compose -f infra/docker-compose.prod.yml --profile monitoring up -d`. Both
listen on `127.0.0.1` only (ports 9090 and 9093); reach them through an SSH tunnel.

- **Rules:** `infra/monitoring/alerts.yml`. Validate changes with
  `docker run --rm --entrypoint promtool -v $PWD/infra/monitoring:/m prom/prometheus:v3.5.0 check rules /m/alerts.yml`.
- **Routing:** copy `infra/env/alertmanager.yml.example` to `infra/env/alertmanager.yml` and set
  the email or chat webhook. `severity=page` repeats hourly; `severity=ticket` every 4 hours.

| Alert | Fires when | Severity |
| --- | --- | --- |
| ApiDown | The scrape fails for 2 min | page |
| WorkerStalled | A due outbox event has waited > 2 min, for 3 min | page |
| WebhookBacklog | A signed webhook has waited > 5 min, for 5 min | page |
| OrdersStuckInFlight | Any paid or processing order is older than 30 min, for 15 min | page |
| ProviderFloatLow | A provider balance is below its alert level, for 5 min | page |
| LedgerCheckFailed | The latest ledger check found issues, or no check has run | page |
| QueueBacklog | More than 1000 jobs waiting in one queue, for 10 min | ticket |
| DeadLetters | The dead-letter queue is not empty, for 5 min | ticket |
| OrdersNeedReview | Orders in REQUIRES_REVIEW for 30 min | ticket |
| RefundsFailing | Failed refunds, for 15 min | ticket |
| ProviderBalanceStale | No balance reading for over an hour | ticket |
| LedgerCheckMissing | No ledger check in 26 h | ticket |

Each alert links to its section of the [runbook](runbook.md).

On a brand-new install, `LedgerCheckFailed` fires until the first nightly check has run. To clear
it, use **Run ledger checks now** on the admin Reconciliation page.

## External checks

The stack cannot report its own outage, so use an external uptime service (any provider) for these:

- **Readiness:** `https://APP_HOST/api/v1/health/ready` every minute, expecting `200` with
  `"status":"ok"`. It returns `503` with `"degraded"` when PostgreSQL or Redis is unreachable.
- **Customer site:** `https://APP_HOST/login`, expecting `200`.
- **Certificate expiry** on both hosts: alert at 14 days left.

## Logs

- **Format:** the API and worker write structured JSON (pino) to stdout. Every request line carries
  the `X-Request-Id` that nginx assigns, so an nginx log line can be followed into the API.
- **Rotation:** Docker rotates logs at 20 MB × 5 per container.
- **Off-host:** ship them to your log platform with its Docker log driver or agent.
- **Redaction:** logs never contain secrets, tokens, OTPs, card data or full request bodies. nginx
  logs the path without the query string, because reset and wallet-link tokens travel there.

## Audit trail

Security-relevant actions are in the audit log, which is append-only (database triggers):

- sign-ins
- denied authorisations (`authz.denied`)
- approvals
- money movements
- settings changes
- retention sweeps

Search it in the admin console under Audit log. Filter by action prefix, actor, entity, outcome and
Lagos date range, for at most 92 days per search.
