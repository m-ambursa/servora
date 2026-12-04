#!/usr/bin/env bash
# Runs the Phase 7 load tests against a running API and checks the targets.
#
#   PAYSTACK_SECRET=sk_test_… DATABASE_URL=postgresql://… loadtest/run.sh [api-url]
#
# Uses a local k6 if installed, else the grafana/k6 container (host network). Summaries go to
# loadtest/results/. Test or staging only: it creates orders and signed webhook traffic.
set -euo pipefail
API_URL="${1:-http://127.0.0.1:4200}"
here="$(cd "$(dirname "$0")" && pwd)"
out="$here/results"
mkdir -p "$out"
run_id="$(date +%s)"

run_k6() {
  if command -v k6 >/dev/null; then
    k6 "$@"
  else
    docker run --rm -i --network host -u "$(id -u):$(id -g)" -v "$here:/scripts" -w /scripts \
      grafana/k6:1.3.0 "$@"
  fi
}
path() { if command -v k6 >/dev/null; then echo "$here/$1"; else echo "/scripts/$1"; fi; }

echo "== Catalogue and orders: ${RATE_ORDERS:-100} req/s for ${DURATION_ORDERS:-2m}"
run_k6 run --quiet -e API_URL="$API_URL" -e RATE="${RATE_ORDERS:-100}" -e DURATION="${DURATION_ORDERS:-2m}" \
  --summary-export "$(path results/catalogue-orders.json)" "$(path catalogue-orders.js)"

echo "== Webhooks: ${RATE_WEBHOOKS:-200} req/s for ${DURATION_WEBHOOKS:-1m} (run $run_id)"
run_k6 run --quiet -e API_URL="$API_URL" -e RATE="${RATE_WEBHOOKS:-200}" -e DURATION="${DURATION_WEBHOOKS:-1m}" \
  -e PAYSTACK_SECRET="${PAYSTACK_SECRET:?PAYSTACK_SECRET is required}" -e RUN_ID="$run_id" \
  --summary-export "$(path results/webhooks.json)" "$(path webhooks.js)"

sent="$(node -e "console.log(require('$out/webhooks.json').metrics.http_reqs.count)")"
echo "== Checking the database for all $sent deliveries"
node "$here/verify-webhooks.mjs" "$run_id" "$sent" 300 | tee "$out/webhooks-verify.txt"
