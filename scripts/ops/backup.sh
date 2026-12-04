#!/usr/bin/env bash
# Logical backup of the Servora database (docs/operations/backup-restore.md).
#
#   DATABASE_URL=postgresql://… scripts/ops/backup.sh
#
# Writes to $BACKUP_DIR (default ./backups):
#   servora-<UTC time>.dump            pg_dump custom format (compressed, restorable in parallel)
#   servora-<UTC time>.dump.sha256     checksum, checked before any restore
#   servora-<UTC time>.manifest        row counts and ledger totals taken right after the dump
# With BACKUP_AGE_RECIPIENT set, the dump is encrypted with `age` (servora-….dump.age) and the
# plaintext is never left on disk. Files older than BACKUP_RETENTION_DAYS (35) are removed.
# Copy the directory off the host afterwards (object storage in another region/account).
source "$(dirname "$0")/lib.sh"
need pg_dump; need psql; need sha256sum

: "${DATABASE_URL:?DATABASE_URL is required}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-35}"
JOBS="${BACKUP_JOBS:-1}"
URL="$(libpq_url "$DATABASE_URL")"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BASE="$BACKUP_DIR/servora-$STAMP"

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
umask 077

log "Backing up $(redact "$URL")"
start=$(now_ms)
# Custom format, no owners or grants: restorable into any role. pg_dump takes one consistent
# snapshot, so the dump is transactionally consistent while the app keeps running.
pg_dump --format=custom --compress=6 --no-owner --no-privileges --file="$BASE.dump" "$URL"
log "Dump written in $(elapsed "$start")s ($(du -h "$BASE.dump" | cut -f1))"

snapshot "$URL" > "$BASE.manifest"
{
  echo "backup.created_at|$STAMP"
  echo "backup.pg_dump|$(pg_dump --version | awk '{print $3}')"
  echo "backup.server|$(psql -X -At "$URL" -c 'SHOW server_version')"
} >> "$BASE.manifest"

if [[ -n "${BACKUP_AGE_RECIPIENT:-}" ]]; then
  need age
  age --encrypt --recipient "$BACKUP_AGE_RECIPIENT" --output "$BASE.dump.age" "$BASE.dump"
  rm -f "$BASE.dump"
  ( cd "$BACKUP_DIR" && sha256sum "$(basename "$BASE").dump.age" > "$(basename "$BASE").dump.age.sha256" )
  log "Encrypted for $BACKUP_AGE_RECIPIENT"
else
  ( cd "$BACKUP_DIR" && sha256sum "$(basename "$BASE").dump" > "$(basename "$BASE").dump.sha256" )
  log "WARNING: not encrypted (set BACKUP_AGE_RECIPIENT). Encrypt before it leaves this host."
fi

find "$BACKUP_DIR" -maxdepth 1 -name 'servora-*' -type f -mtime +"$RETENTION_DAYS" -print -delete \
  | sed 's/^/pruned /' >&2 || true

log "Done in $(elapsed "$start")s: $BASE"
echo "$BASE"
