#!/usr/bin/env bash
# Post-deploy smoke test through CloudFront: health 200 with the database up
# and the cross-task fan-out listening; the SPA shell served; the ALB refusing
# direct requests (403) because they lack the origin secret.
#   smoke.sh <https://public-url> [alb-dns-name]
set -euo pipefail
URL=${1:?url}; ALB=${2:-}
for i in $(seq 1 20); do
  body=$(curl -fsS --max-time 10 "$URL/api/health" || true)
  if echo "$body" | jq -e '.ok == true and .db == "up" and .realtime.fanout.listening == true' >/dev/null 2>&1; then
    echo "PASS /api/health: $(echo "$body" | jq -c '{ok,db,tasks:.realtime.total,fanout:.realtime.fanout.listening}')"; break
  fi
  [ "$i" = 20 ] && { echo "FAIL /api/health: $body"; exit 1; }
  sleep 15
done
code=$(curl -s -o /dev/null -w '%{http_code}' "$URL/"); [ "$code" = 200 ] || { echo "FAIL / -> $code"; exit 1; }
echo "PASS / -> 200"
hsts=$(curl -sI "$URL/" | grep -i '^strict-transport-security' || true)
if [ -n "$hsts" ]; then echo "PASS HSTS present"; else echo "FAIL no HSTS"; exit 1; fi
if [ -n "$ALB" ]; then
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "http://$ALB/api/health" || echo 000)
  case "$code" in 403|000) echo "PASS direct ALB request refused ($code)";; *) echo "FAIL direct ALB request answered $code"; exit 1;; esac
fi
