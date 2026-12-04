# Runbook

What to do when an alert fires or something looks wrong. Each section starts with **impact**, then
**check**, then **act**.

Ground rules for money incidents. These apply at 3 a.m. too:

- **Never resend a purchase to a provider because a call timed out.** Requery first. The outcome
  might be success. Orders with an unknown outcome go to `REQUIRES_REVIEW` for a person to decide
  using the provider's own records.
- **Never mark a payment as paid from a screenshot or a customer's word.** Only a verification
  call to the gateway (Paystack/Monnify) or a signed webhook moves money.
- **Never edit ledger rows.** The tables are append-only (database triggers). Corrections are new,
  reversing postings made through the admin console with a second approver.
- **Record what you did** in the incident ticket. The audit log records who did what in the
  console.

Commands assume `cd infra` and `alias dc='docker compose -f docker-compose.prod.yml'`.

## API down

**Impact:** customers cannot sign in or buy, and webhooks are not received. Providers retry
webhooks for hours, so nothing is lost if the API is restored promptly.

**Check:**

1. Run `dc ps`. Are `api`, `postgres` and `redis` healthy?
2. Run `dc logs --tail=200 api`. A config error names the setting.
3. `curl -s localhost` via nginx: `dc exec nginx wget -qO- http://api:4000/api/v1/health/ready`.

**Act:**

- Run `dc up -d api`.
- If `ready` reports `database: down` or `redis: down`, fix that service first; see
  [database problems](#database-problems).
- After a bad release, roll back to the previous `TAG`; see
  [deployment.md §7](deployment.md#7-deploying-a-new-version).

## Worker stalled

**Impact:** paid orders are not fulfilled, notifications are not sent, and refunds don't move. The
API still accepts orders and payments; they wait in the outbox.

**Check:**

- Run `dc ps worker` and `dc logs --tail=200 worker`.
- Check that Redis is healthy. Run `dc exec redis sh -c 'redis-cli -a "$REDIS_PASSWORD" --no-auth-warning info memory | grep used_memory_human'`.
  With `noeviction`, a full Redis refuses writes. Check its memory limit.

**Act:**

- Run `dc restart worker`. The outbox relay resumes from PostgreSQL, so nothing is lost.
- If the backlog is large, run `dc up -d --scale worker=3`.

## Webhook backlog

**Impact:** payments confirm late, though customers' orders still complete once processed.

**Check:**

- Is the worker running ([Worker stalled](#worker-stalled))?
- Look at `servora_queue_jobs{queue="payments"}`.

**Act:**

- Scale the workers.
- Webhook processing is idempotent: each event is stored once, keyed by provider and event id, and
  verified with the gateway before any money moves. Replaying is safe.
- Events with an unknown payment reference are marked processed with an error and not retried.
  Search them by `error` in the `webhook_events` table.

## Queue backlog

Treat it like [Worker stalled](#worker-stalled). If a single topic dominates, check that topic's
upstream:

| Topic | Upstream to check |
| --- | --- |
| notifications | SMS/email/WhatsApp provider status |
| requery | VTU provider status |

## Dead letters

**Impact:** a job exhausted its retries. The admin console lists it under **Jobs → Dead letters**
with its error.

**Act:**

1. Find the cause in the error and the worker logs; search by the job id.
2. Fix the cause, then press **Retry**.
3. Do not retry a fulfilment job for a provider call whose outcome is unknown. Requery it from the
   order page instead.

## Stuck orders

**Impact:** a customer has paid but not received value. This is the most important alert to clear.

**Check (admin console → Orders):**

1. Filter by status `PROCESSING` or `REQUIRES_REVIEW`.
2. Open the order. The timeline shows every provider attempt and requery.
3. Check the provider's own dashboard for the provider reference.

**Act:**

- If the provider shows **success**, resolve the order as delivered. This needs step-up; you can
  add the token where applicable.
- If the provider shows **failed or never received**, resolve it as failed with the reason. A
  refund is raised. Above `refunds.auto_approve_max_kobo` it needs a second approver.
- If the provider can't tell, leave it in review and raise a ticket with the provider. **Do not
  resend.**

## Failed refunds

Admin console → Refunds, filtered by `FAILED`. The error names the cause.

- **Wallet refunds** fail only on invariants. Escalate them to engineering.
- **Gateway refunds** usually fail because the provider declined. Use **Retry**, which needs
  step-up, or refund to the customer's wallet instead.

## Low float

**Impact:** purchases on that provider fail fast, with no charge, and customers see "temporarily
unavailable".

**Act:**

1. Fund the provider account through the provider's portal.
2. In the admin console → Providers, press **Check balances now**.
3. Record the top-up. It is idempotent, needs step-up and a second approver.

If funding will take hours, switch the affected products to another provider (Catalogue → product →
routes), or turn the product off.

## Ledger issues

**Impact:** stored balances or postings disagree with the rules. Nothing is corrected automatically.

**Check:** admin console → Reconciliation. Open the latest run and read the items:

| Issue | What it means |
| --- | --- |
| `BALANCE_DRIFT` | An account's cached balance ≠ the sum of its entries |
| `TRIAL_BALANCE_MISMATCH` | Total debits ≠ total credits |
| `ESCROW_MISMATCH` | Order escrow does not match the orders it holds money for |
| `PAYMENT_NOT_POSTED` | A successful payment with no ledger posting |

**Act:**

- **Contain** until it is understood:
  - Set `refunds.auto_approve_max_kobo` to `0` in Settings, so every refund needs a second
    approver.
  - Suspend any account involved.
- **Escalate to engineering and finance.** The database triggers make drift and unbalanced
  postings impossible through the application, so either is a serious incident.
- **`PAYMENT_NOT_POSTED`** usually means verification is still pending. Check the payment, re-run
  the checks, and resolve the item with a note.

## Database problems

- **Connections exhausted:** look for `too many clients` in the logs. Lower `connection_limit` in
  `DATABASE_URL`, or reduce workers.
- **Disk full:** run `df -h` on the host and `docker system df`. Prune old images:
  `docker image prune -a` (keep the current and previous tags).
- **Corruption or data loss:** restore into a new database following
  [backup-restore.md](backup-restore.md). Never restore over the live database.

## Security incidents

Signs to watch for:

- a burst of `authz.denied` in the audit log
- a staff account behaving oddly
- a leaked key

**Act:**

1. **Contain.**
   - Suspend the account (Customers or Staff → Suspend). This revokes its sessions.
   - Narrow `admin-allowlist.conf`.
2. **Rotate.**

   | Credential | How to rotate |
   | --- | --- |
   | JWT secret | Use `JWT_ACCESS_PREVIOUS_SECRET` for a seamless rollover |
   | Provider keys | In each provider's dashboard |
   | `METRICS_TOKEN` | Replace it in both places |
   | Database and Redis passwords | Change them, update `api.env`, and restart |

3. **Preserve** logs and the audit trail. Export the audit log CSV for the period.
4. **Notify.** Under the NDPA, a breach likely to harm data subjects must be reported to the NDPC
   within 72 hours. Follow [the DSR and breach procedure](../compliance/dsr-procedure.md#personal-data-breaches).
