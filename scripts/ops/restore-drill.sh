#!/usr/bin/env bash
# Restore drill: back up a database, restore it into a scratch database, prove the copy is
# identical and the ledger is intact, record the timings, then drop the scratch copy.
# Run it monthly against a staging copy (or a quiet production replica) and file the output.
#
#   SOURCE_DATABASE_URL=postgresql://…/servora \
#   ADMIN_DATABASE_URL=postgresql://…/postgres  scripts/ops/restore-drill.sh
#
# ADMIN_DATABASE_URL needs CREATEDB. The scratch database is servora_drill_<time>; keep it with
# KEEP_DRILL_DB=1. The source must be quiet (no writes) for the exact comparison to hold.
source "$(dirname "$0")/lib.sh"
need psql

: "${SOURCE_DATABASE_URL:?SOURCE_DATABASE_URL is required}"
: "${ADMIN_DATABASE_URL:?ADMIN_DATABASE_URL is required}"
SRC="$(libpq_url "$SOURCE_DATABASE_URL")"
ADMIN="$(libpq_url "$ADMIN_DATABASE_URL")"
DRILL_DB="servora_drill_$(date -u +%Y%m%d%H%M%S)"
TARGET="${ADMIN%/*}/$DRILL_DB"
WORK="$(mktemp -d)"
export BACKUP_DIR="$WORK"
trap 'rm -rf "$WORK"; [[ "${KEEP_DRILL_DB:-0}" == 1 ]] || psql -X -q "$ADMIN" -c "DROP DATABASE IF EXISTS \"$DRILL_DB\"" >/dev/null 2>&1 || true' EXIT

declare -a STEPS
step() { STEPS+=("| $1 | $2 |"); }
total=$(now_ms)

t=$(now_ms); snapshot "$SRC" > "$WORK/source.snapshot"; step "Fingerprint source" "$(elapsed "$t")"
size=$(psql -X -At "$SRC" -c 'SELECT pg_size_pretty(pg_database_size(current_database()))')
rows=$(grep '^rows\.' "$WORK/source.snapshot" | awk -F'|' '{s+=$2} END {print s}')

t=$(now_ms); base=$(DATABASE_URL="$SRC" "$SCRIPT_DIR/backup.sh"); step "Backup (pg_dump -Fc)" "$(elapsed "$t")"
file="$base.dump"; [[ -f "$file" ]] || file="$base.dump.age"
dump_size=$(du -h "$file" | cut -f1)

t=$(now_ms); psql -X -q "$ADMIN" -c "CREATE DATABASE \"$DRILL_DB\""; step "Create empty database" "$(elapsed "$t")"

t=$(now_ms); RESTORE_DATABASE_URL="$TARGET" "$SCRIPT_DIR/restore.sh" "$file"; step "Restore + verify (restore.sh)" "$(elapsed "$t")"

t=$(now_ms)
snapshot "$TARGET" > "$WORK/restored.snapshot"
if diff -u "$WORK/source.snapshot" "$WORK/restored.snapshot" > "$WORK/diff"; then
  result="IDENTICAL"
else
  result="DIFFERENT"; cat "$WORK/diff" >&2
fi
step "Compare with source" "$(elapsed "$t")"

cat <<OUT

## Restore drill $(date -u +%Y-%m-%dT%H:%M:%SZ)

Source: $(redact "$SRC") ($size, $rows rows in $(grep -c '^rows\.' "$WORK/source.snapshot") tables)
Backup file: $dump_size · Restored into: $DRILL_DB · PostgreSQL $(psql -X -At "$SRC" -c 'SHOW server_version')
Ledger: $(grep '^check\.' "$WORK/restored.snapshot" | tr '\n' ' ')
Result: **$result**

| Step | Seconds |
| --- | ---: |
$(printf '%s\n' "${STEPS[@]}")
| **Total** | **$(elapsed "$total")** |
OUT
[[ "$result" == IDENTICAL ]]
