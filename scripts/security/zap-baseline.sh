#!/usr/bin/env bash
# OWASP ZAP baseline (passive) scan of running Servora apps.
#
#   scripts/security/zap-baseline.sh http://localhost:3100 http://localhost:3200 ...
#
# Spiders each URL for up to a minute and reports passive findings (headers, cookies, CSP,
# information leaks). It sends no attacks, so it is safe against staging, never needed against
# production. Rules and reviewed exceptions: scripts/security/zap-rules.tsv. Reports (HTML and
# JSON) land in security-reports/. Exit status is non-zero when a rule marked FAIL fires.
set -euo pipefail

IMAGE="${ZAP_IMAGE:-zaproxy/zap-stable:2.16.1}"
here="$(cd "$(dirname "$0")" && pwd)"
out="${ZAP_OUT:-$PWD/security-reports}"
mkdir -p "$out"
chmod 777 "$out"
cp "$here/zap-rules.tsv" "$out/zap-rules.tsv"

status=0
for url in "$@"; do
  name="$(printf '%s' "$url" | sed -E 's#^https?://##; s#[^A-Za-z0-9]+#-#g; s#-+$##')"
  echo "== ZAP baseline: $url"
  # --network host: the targets run on this machine (CI services or a local stack).
  docker run --rm --network host -v "$out:/zap/wrk:rw" "$IMAGE" \
    zap-baseline.py -t "$url" -m 1 -c zap-rules.tsv -I \
    -r "zap-$name.html" -J "zap-$name.json" || status=$?
done
# -I: warnings do not fail the run; rules set to FAIL in zap-rules.tsv still do (exit 1).
exit "$status"
