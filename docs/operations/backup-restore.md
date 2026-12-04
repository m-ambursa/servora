# Backups and restore

| What                           | How                                                                                                                         | Where                                       |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| PostgreSQL (all business data) | `scripts/ops/backup.sh`: `pg_dump` custom format, checksum, manifest, optional `age` encryption                             | `$BACKUP_DIR`, then off-host                |
| Redis                          | Not backed up. It holds queues and caches only. Every job is recreated from the PostgreSQL outbox, and AOF covers restarts. | —                                           |
| Uploaded documents             | Object storage: turn on bucket versioning, plus replication or lifecycle rules at the provider                              | Provider                                    |
| Configuration and keys         | `infra/env/*`, TLS keys, `ENCRYPTION_KEY`, `HMAC_KEY`                                                                       | Secret store, **separate from the backups** |

A database backup is useless without `ENCRYPTION_KEY`. A backup stored next to that key is a data
breach waiting to happen. Keep them apart.

## Taking backups

```bash
DATABASE_URL=postgresql://servora:…@db:5432/servora \
BACKUP_DIR=/var/backups/servora \
BACKUP_AGE_RECIPIENT=age1…            # public key; the private key stays offline
scripts/ops/backup.sh
```

The script needs PostgreSQL 16 client tools, plus `age` when encrypting. Without host tools, run it
in a `postgres:16-alpine` container on the compose network. It writes three files:

| File                                  | Contents                                                                                                                      |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `servora-<UTC>.dump` (or `.dump.age`) | The dump. One consistent snapshot, so it is safe while the apps run.                                                          |
| `….sha256`                            | Checksum. `restore.sh` refuses a file that does not match.                                                                    |
| `….manifest`                          | Exact row counts per table, ledger debit and credit totals, invariant checks, migration level, `pg_dump` and server versions. |

Files older than `BACKUP_RETENTION_DAYS` (35) are pruned. Then copy the directory off-host.

### Suggested schedule

```cron
# /etc/cron.d/servora-backup: every 6 hours, then copy off-host.
# backup.env (yours, kept out of git) exports DATABASE_URL, BACKUP_DIR and BACKUP_AGE_RECIPIENT.
15 */6 * * *  servora  cd /opt/servora && . infra/env/backup.env && scripts/ops/backup.sh && rclone copy /var/backups/servora remote:servora-backups
```

- **Recovery point:** at most 6 hours with dumps alone. If that is too much, use a managed
  PostgreSQL with point-in-time recovery, which gives minutes, and keep these dumps as an
  independent second copy.
- **Restore time:** about 1 minute for a 2.3 GB database (see the drill below), plus the time to
  copy the file back.

## Restoring

Restore into a **new, empty** database, verify it, then switch to it:

```bash
createdb -h db -U servora servora_restored
RESTORE_DATABASE_URL=postgresql://servora:…@db:5432/servora_restored \
AGE_IDENTITY=/secure/servora-backup.key \   # only for .age files
scripts/ops/restore.sh /var/backups/servora/servora-20261204T004533Z.dump.age
```

`restore.sh` does the following, in order:

1. Checks the checksum.
2. Refuses a target that already has tables.
3. Decrypts to a temporary file, which is removed afterwards.
4. Runs `pg_restore --jobs=4 --exit-on-error`.
5. Recomputes the fingerprint and fails if any ledger transaction is unbalanced or any stored
   balance differs from its entries.
6. Lists any differences from the manifest. On a live source, tables written during the dump may
   differ slightly.

Triggers live in the dump's post-data section, so they are created after the rows are loaded.
The ledger's balance-applying trigger therefore never re-applies restored entries. **Never restore
with `--data-only`** into a database that already has the schema; that would double every balance.

Then switch over:

1. Stop writers: `docker compose -f infra/docker-compose.prod.yml stop api worker`.
2. Point `DATABASE_URL` in `infra/env/api.env` at the restored database, or rename the databases
   during the maintenance window.
3. Run `docker compose -f infra/docker-compose.prod.yml up -d`. `migrate` brings the schema up to
   the running release.
4. Reconcile with the providers for the gap between the backup and the incident.
   - Payments: gateway webhooks and the payment sweeper re-verify pending payments.
   - Purchases: the provider's transaction history is the source of truth for anything sent after
     the backup. Never resend.

## Restore drill

Run `scripts/ops/restore-drill.sh` monthly against a staging copy or a quiet replica. Keep the
output in the operations log. It does the following:

1. Fingerprints the source.
2. Runs `backup.sh`.
3. Creates `servora_drill_<time>`.
4. Runs `restore.sh` into it.
5. Fingerprints the copy, then compares it with the source.
6. Prints timings, then drops the copy (keep it with `KEEP_DRILL_DB=1`).

It exits non-zero unless the copy is **identical**.

### Phase 7 drill (2026-12-04)

The source was a copy of the e2e database with synthetic volume added through normal SQL inserts,
so the ledger triggers applied every posting:

- 3 million audit log rows
- 800,000 webhook events
- 400,000 balanced ledger transactions (800,000 entries)

It ran on a 4-CPU sandbox with PostgreSQL 16.15 on the same machine.

```
Source: servora_drill_src (2335 MB, 5,029,113 rows in 50 tables)
Backup file: 361M · Restored into: servora_drill_20261204004532 · PostgreSQL 16.15
Ledger: unbalanced_transactions 0 · balance_mismatches 0
Result: IDENTICAL
```

| Step                                             |                         Seconds |
| ------------------------------------------------ | ------------------------------: |
| Fingerprint source (exact counts, ledger totals) |                             1.0 |
| Backup (`pg_dump -Fc`, 2.3 GB → 361 MB)          |                            31.8 |
| Create empty database                            |                             0.1 |
| Restore (`pg_restore --jobs=4`) + verify         | 20.9 (restore 19.5, verify 1.0) |
| Compare with source                              |                             0.8 |
| **Total**                                        |                        **54.7** |

The failure paths were checked the same day and all behaved as intended:

| Case                                                        | Result                                           |
| ----------------------------------------------------------- | ------------------------------------------------ |
| Restore into a database that has tables                     | Refused                                          |
| Restore a file altered after its checksum was taken         | Refused                                          |
| Restore from an `age`-encrypted backup with the private key | Identical to the manifest                        |
| Prisma-style `DATABASE_URL` (`?schema=public`)              | Accepted; the query string is stripped for libpq |

Expect production timings to scale roughly with database size. Network copies and disk speed will
dominate for a remote database. Record each drill's table here or in the operations log.
