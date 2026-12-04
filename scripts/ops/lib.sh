# Shared helpers for the ops scripts (sourced, not executed).
set -euo pipefail

log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
die() { log "ERROR: $*"; exit 1; }

# Prisma URLs carry ?schema=public&connection_limit=…, which libpq rejects: strip the query.
libpq_url() { printf '%s' "${1%%\?*}"; }

# Prints the URL with the password hidden, for logs.
redact() { printf '%s' "$1" | sed -E 's#(://[^:/@]+):[^@]*@#\1:***@#'; }

need() { command -v "$1" >/dev/null 2>&1 || die "$1 is not installed (PostgreSQL 16 client tools are required)"; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

snapshot() { psql -X -q "$(libpq_url "$1")" -f "$SCRIPT_DIR/snapshot.sql"; }

# Seconds with millisecond precision since $1 (a value from `now_ms`).
now_ms() { date +%s%3N; }
elapsed() { awk -v s="$1" -v e="$(now_ms)" 'BEGIN { printf "%.1f", (e - s) / 1000 }'; }
