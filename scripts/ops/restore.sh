#!/usr/bin/env bash
# Restores a backup made by backup.sh into an EMPTY database, then verifies it
# (docs/operations/backup-restore.md).
#
#   RESTORE_DATABASE_URL=postgresql://…/servora_restore scripts/ops/restore.sh backups/servora-….dump
#
# Never restores over a database that has tables: restore into a new database, verify, then
# point the apps at it (or rename databases during a maintenance window).
# For an .age file, set AGE_IDENTITY to the private key file.
source "$(dirname "$0")/lib.sh"
need pg_restore; need psql; need sha256sum

FILE="${1:?usage: restore.sh <backup.dump|backup.dump.age>}"
: "${RESTORE_DATABASE_URL:?RESTORE_DATABASE_URL is required}"
URL="$(libpq_url "$RESTORE_DATABASE_URL")"
JOBS="${RESTORE_JOBS:-4}"
[[ -f "$FILE" ]] || die "$FILE not found"

start=$(now_ms)
( cd "$(dirname "$FILE")" && sha256sum --check --quiet "$(basename "$FILE").sha256" ) \
  || die "checksum mismatch for $FILE: do not restore it"
log "Checksum OK"

tables=$(psql -X -At "$URL" -c "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'")
[[ "$tables" == "0" ]] || die "$(redact "$URL") already has $tables tables; restore only into an empty database"

DUMP="$FILE"
cleanup() { [[ "$DUMP" != "$FILE" ]] && rm -f "$DUMP"; return 0; }
trap cleanup EXIT
if [[ "$FILE" == *.age ]]; then
  need age
  : "${AGE_IDENTITY:?AGE_IDENTITY (private key file) is required for .age backups}"
  DUMP="$(mktemp)"
  age --decrypt --identity "$AGE_IDENTITY" --output "$DUMP" "$FILE"
  log "Decrypted"
fi

t=$(now_ms)
pg_restore --no-owner --no-privileges --exit-on-error --jobs="$JOBS" --dbname="$URL" "$DUMP"
log "Restored in $(elapsed "$t")s with $JOBS jobs"

t=$(now_ms)
ACTUAL="$(mktemp)"
snapshot "$URL" > "$ACTUAL"
log "Verified in $(elapsed "$t")s"

fail=0
for check in check.unbalanced_transactions check.balance_mismatches; do
  v=$(grep "^$check|" "$ACTUAL" | cut -d'|' -f2)
  [[ "$v" == "0" ]] || { log "FAILED $check = $v"; fail=1; }
done

MANIFEST="${FILE%.age}"; MANIFEST="${MANIFEST%.dump}.manifest"
if [[ -f "$MANIFEST" ]]; then
  # The manifest was taken just after the dump from a live database: differences in busy
  # tables are expected; differences in the ledger totals on a quiet source are not.
  diffs=$(diff <(grep -v '^backup\.' "$MANIFEST") "$ACTUAL" || true)
  if [[ -n "$diffs" ]]; then
    log "Differences from the backup manifest (expected only for tables written during the backup):"
    printf '%s\n' "$diffs" >&2
  else
    log "Row counts and ledger totals match the backup manifest exactly"
  fi
fi
rm -f "$ACTUAL"
[[ $fail == 0 ]] || die "ledger invariants failed on the restored database"
log "Restore complete in $(elapsed "$start")s: $(redact "$URL")"
