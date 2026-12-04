# Deployment guide

Servora ships as three images and one compose file. This guide takes a fresh Linux host to a
running production stack. Choices made here are explained in
[ADR-0018](../architecture/adr/0018-administration-and-production.md).

| Piece | Where |
| --- | --- |
| API and worker image | `apps/api/Dockerfile` (one image, two commands) |
| Web and admin images | `infra/docker/next-app.Dockerfile` (`--build-arg APP=web` or `admin`) |
| Stack | `infra/docker-compose.prod.yml` |
| Edge proxy | `infra/nginx/` (TLS, HSTS, rate limits, admin allow-list) |
| Monitoring | `infra/monitoring/` (Prometheus rules), [monitoring.md](monitoring.md) |
| Backups | `scripts/ops/`, [backup-restore.md](backup-restore.md) |
| Incidents | [runbook.md](runbook.md) |

## 1. Before you start

You need:

- **A host.** At least 4 vCPU, 8 GB RAM and 80 GB SSD, running Docker Engine 27 or later with the
  compose plugin. ClamAV alone needs about 1.5 GB. Choose the region after the NDPA cross-border
  assessment (IMPLEMENTATION_PLAN decision 5).
- **Two DNS names**, for example `app.example.ng` (customers, API and webhooks) and
  `admin.example.ng` (back office). Both should be A/AAAA records pointing at the host.
- **TLS certificates** for both names (see section 4).
- **The office and VPN egress IP addresses** for the admin allow-list.
- **Production credentials** for Paystack, Monnify, VTpass and/or VMonie, Termii, Meta WhatsApp,
  SMTP and the S3 bucket. See IMPLEMENTATION_PLAN §3.
  VMonie has no sandbox, so its keys are always live. Configure them only on production.
- **Somewhere off-host for backups**, such as object storage in another account or region.

Managed PostgreSQL 16 and Redis 7 work as well as the bundled containers. To use them, point
`DATABASE_URL` and `REDIS_URL` at the managed services and remove the `postgres` and `redis`
services from the compose file. Managed Redis must use `maxmemory-policy noeviction`.

## 2. Configure

```bash
git clone … servora && cd servora/infra
for f in env/*.example; do cp -n "$f" "${f%.example}"; done   # api.env, postgres.env, …
cp -n nginx/admin-allowlist.conf.example nginx/admin-allowlist.conf
```

`env/*.env`, `env/metrics_token`, `env/alertmanager.yml`, `certs/` and
`nginx/admin-allowlist.conf` are git-ignored. Keep their originals in your secret store.

| File | What to set |
| --- | --- |
| `env/postgres.env` | `POSTGRES_PASSWORD` (`openssl rand -base64 33 \| tr -d '/+='`) |
| `env/redis.env` | `REDIS_PASSWORD` (`openssl rand -hex 32`) |
| `env/api.env` | Every value. Use the same passwords inside `DATABASE_URL` and `REDIS_URL`. Generate `JWT_ACCESS_SECRET`, `ENCRYPTION_KEY`, `HMAC_KEY` and `METRICS_TOKEN` with the commands in the file. |
| `env/metrics_token` | The `METRICS_TOKEN` value alone, with no newline: `printf %s "$TOKEN" > env/metrics_token` |
| `env/web.env` | `CSP_CONNECT_SRC`: the S3 bucket origin that browsers upload to |
| `env/nginx.env` | `APP_HOST`, `ADMIN_HOST` |
| `nginx/admin-allowlist.conf` | One `allow <ip or cidr>;` line per office or VPN address |

**Guard `ENCRYPTION_KEY` and `HMAC_KEY` like the database itself.** Encrypted fields cannot be read
without the key. These fields are TOTP secrets, NINs, electricity tokens and beneficiary details.
Store both keys in the secret store, separately from the backups.

The API refuses to start with an unsafe production configuration. Examples:

- mock adapters
- `sk_test_` keys
- sandbox URLs
- `COOKIE_SECURE=false`
- local document storage

If it exits on start, read the message: it names the setting but never prints the value.

On the S3 bucket:

- Set CORS to allow `PUT` and `GET` from `https://APP_HOST` and `https://ADMIN_HOST`.
- Block public access.
- Enable default encryption (`S3_SSE=AES256` or `aws:kms`).

## 3. Build

Build on the host, or in CI and push to your registry:

```bash
cd servora/infra
export REGISTRY=registry.example.ng/servora TAG=$(git rev-parse --short HEAD)
NEXT_PUBLIC_WHATSAPP_NUMBER=2348012345678 docker compose -f docker-compose.prod.yml build
docker compose -f docker-compose.prod.yml push       # when using a registry
```

`NEXT_PUBLIC_WHATSAPP_NUMBER` and the API address are baked into the web bundle at build time.
Rebuild the web image if either changes. The images:

- are multi-stage
- run as the unprivileged `node` user under `tini`
- include only production dependencies (the Next apps use the standalone output)
- each carry a `HEALTHCHECK`

## 4. TLS certificates

nginx reads `certs/<host>/fullchain.pem` and `certs/<host>/privkey.pem` for each host. For a first
Let's Encrypt certificate, start nginx with a temporary self-signed pair so port 80 answers. It
serves `/.well-known/acme-challenge/` from the `acme` volume. Then run:

```bash
docker run --rm -v servora_acme:/var/www/acme -v "$PWD/certs-le:/etc/letsencrypt" certbot/certbot \
  certonly --webroot -w /var/www/acme -d app.example.ng -d admin.example.ng --agree-tos -m ops@example.ng
```

Copy or symlink the live files into `certs/<host>/`, then run
`docker compose -f docker-compose.prod.yml exec nginx nginx -s reload`. Schedule `certbot renew`
twice a day, with the same reload. The external certificate-expiry check in [monitoring.md](monitoring.md#external-checks)
catches a renewal that silently stops.

## 5. First start

```bash
docker compose -f docker-compose.prod.yml up -d
docker compose -f docker-compose.prod.yml ps        # all healthy; migrate "Exited (0)"
docker compose -f docker-compose.prod.yml logs migrate
```

Start-up order:

1. `postgres` and `redis` start.
2. `migrate` runs `prisma migrate deploy` once and exits.
3. `api` and `worker` start only after `migrate` succeeds.
4. `web`, `admin` and `nginx` start next.

Create the first administrator with the seed. It reads `BOOTSTRAP_ADMIN_EMAIL` and
`BOOTSTRAP_ADMIN_PASSWORD`, so add both to `env/api.env` temporarily:

```bash
docker compose -f docker-compose.prod.yml run --rm api node dist/database/seed.js
```

Then remove the two variables. Sign in at `https://ADMIN_HOST` from an allow-listed address,
change the password and enrol the authenticator app. MFA is required for staff.

Configure the provider callbacks:

| Provider | Callback URL |
| --- | --- |
| Paystack | `https://APP_HOST/api/v1/webhooks/paystack` |
| Monnify | `https://APP_HOST/api/v1/webhooks/monnify` |
| VTU providers | `https://APP_HOST/api/v1/webhooks/vtu/<provider>` |
| Meta WhatsApp | `https://APP_HOST/api/v1/whatsapp/webhook`, with `WHATSAPP_VERIFY_TOKEN` |

## 6. Verify

| Check | Expected |
| --- | --- |
| `curl -sI http://APP_HOST/` | `301` to https |
| `curl -s https://APP_HOST/api/v1/health/ready` | `{"status":"ok", …}` |
| `curl -sI https://APP_HOST/login` | `200`, `strict-transport-security`, `content-security-policy` with a nonce |
| `curl -s -o /dev/null -w '%{http_code}' https://APP_HOST/api/v1/health/metrics` | `404` (internal only) |
| `curl -s -X POST https://APP_HOST/api/v1/webhooks/paystack -d '{}'` | `401` (unsigned) |
| `https://ADMIN_HOST/` from a non-listed address | `403` |
| [SSL Labs](https://www.ssllabs.com/ssltest/) | A or A+ |

These checks were run against the stack in a sandbox with self-signed certificates and no outbound
network. The results are in the [Phase 7 report](../phase-reports/phase-7.md#production-stack).
That run also covered:

- recreating the API behind a running nginx (nginx re-resolves service addresses)
- the auth rate limit returning `429` after the burst
- Prometheus scraping the API

## 7. Deploying a new version

```bash
export TAG=<new tag>
docker compose -f docker-compose.prod.yml pull     # or build
docker compose -f docker-compose.prod.yml up -d    # migrate runs first, then api/worker restart
```

- **Migrations are forward-only** and run before the new code starts. Write them to be compatible
  with the previous release (expand, then contract in a later release), so a rollback only needs
  the old image.
- **Back up first.** Run `scripts/ops/backup.sh` before any release that contains a migration.
- **To roll back**, set `TAG` to the previous tag and run `up -d` again. Never roll a database back
  with `prisma migrate reset` or by restoring over production. Use the restore procedure into a
  new database instead.
- **Workers drain on SIGTERM.** BullMQ finishes active jobs. A job interrupted mid-provider-call
  is requeried, never blindly retried.

## 8. Scaling notes (from the Phase 7 load tests)

- On 4 CPUs, one API process held 100 RPS of catalogue and order traffic with a p95 of 17 ms. It
  also accepted 200 webhooks/s with a p95 of 4 ms.
- One worker at concurrency 5 drained webhooks at about 100/s. For sustained bursts, scale workers
  with `docker compose up -d --scale worker=3`. Jobs are idempotent and the outbox relay is safe
  to run in parallel.
- PostgreSQL is the bottleneck to watch: `log_min_duration_statement=500` logs slow queries. Keep
  `connection_limit` in `DATABASE_URL` × (api + workers) below `max_connections` (200).
- nginx allows bursts of 300 webhooks/s per source IP. The HMAC signature check in the API is what
  actually protects that endpoint.
