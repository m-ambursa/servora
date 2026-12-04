# Load testing

k6 scripts live in `loadtest/`. Run them against a test or staging stack only: they create orders
and send signed webhook traffic.

```bash
# Example stack: the admin e2e stack (API on :4200, mock VTU, local Paystack stub).
E2E_STACK=admin E2E_PAYSTACK_SECRET=sk_test_loadtest_local node apps/web/e2e/support/stack.mjs &
PAYSTACK_SECRET=sk_test_loadtest_local DATABASE_URL=postgresql://…/servora_e2e_admin loadtest/run.sh http://127.0.0.1:4200
```

`run.sh` uses a local `k6` when there is one, otherwise the `grafana/k6:1.3.0` container. It writes
summaries to `loadtest/results/`, which is git-ignored. You can tune the run with these variables:

- `RATE_ORDERS` and `DURATION_ORDERS` (default 100/s for 2 min)
- `RATE_WEBHOOKS` and `DURATION_WEBHOOKS` (default 200/s for 1 min)

| Script | Traffic | Pass criteria (k6 thresholds) |
| --- | --- | --- |
| `catalogue-orders.js` | Constant 100 req/s of mixed traffic from a signed-in customer (bearer mode, spread over client IPs): list services, list products, quote, create an order, list orders | p95 < 300 ms for each of `api:catalogue` and `api:orders`; < 1 % errors; < 120 dropped iterations |
| `webhooks.js` | Constant 200 req/s of correctly signed Paystack `charge.success` events, each with a unique id and reference | p95 < 300 ms; 0 errors; 0 dropped |
| `verify-webhooks.mjs` | After the burst, counts the run's rows in `webhook_events` until every event is stored and processed (up to 300 s) | stored = sent = distinct, all processed |

The webhook references deliberately match no payment. This exercises the full path: signature,
store, queue and processing (verification is skipped for an unknown reference). It runs without
calling Paystack.

## Results (Phase 7)

Setup: one API process and one worker (concurrency 5), PostgreSQL 16 and Redis 7 on the same 4-CPU
sandbox as the load generator.

| Path | Load | Requests | p50 | p95 | p99 | Errors | Target |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| Catalogue | 100 req/s (mixed) | 12,005 total | 1.9 ms | **7.6 ms** | 10.0 ms | 0 % | p95 < 300 ms ✅ |
| Orders (quote, create, list) | (same run) | | 5.5 ms | **16.9 ms** | 22.0 ms | 0 % | p95 < 300 ms ✅ |
| Webhook ingestion | 200 req/s for 60 s | 12,001 | 2.4 ms | **3.9 ms** | 6.6 ms | 0 % | 200 req/s without loss ✅ |

**Webhook loss check:**

- 12,001 events were sent, and 12,001 were stored, distinct and processed. None were lost and none
  were duplicated.
- Processing finished about 2 minutes after the first delivery: the worker drains about 100/s while
  ingestion takes 200/s. Ingestion never waits for processing. For sustained bursts, scale the
  workers (see [deployment.md §8](deployment.md#8-scaling-notes-from-the-phase-7-load-tests)).

## Fixes the load tests drove

- **Webhooks are no longer rate limited by IP.** They were sharing the global per-IP limit
  (120/min) and got `429`s at about 2/s from one provider IP. Webhook controllers now skip the API
  throttler. The HMAC signature is checked before anything else, and nginx keeps a generous per-IP
  limit (300/s with a 600 burst).
- **Unknown payment references don't retry.** A signed `charge.success` for a reference Servora
  never issued used to retry until it reached dead letters. It is now marked processed with the
  error `unknown payment reference`, and a warning is logged. No money moves.
