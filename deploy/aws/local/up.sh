#!/usr/bin/env bash
# Build the production image and start compose.aws-local.yml with fresh random
# secrets (deploy/aws/local/.env.migrate + .env.app, git-ignored, never printed).
#   deploy/aws/local/up.sh [--no-build]
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
HERE=$ROOT/deploy/aws/local
cd "$ROOT"
rnd() { node -e "process.stdout.write(require('crypto').randomBytes($1).toString('base64url'))"; }
if [ ! -f "$HERE/.env.migrate" ]; then
  umask 077
  admin=$(rnd 24); app=$(rnd 24)
  printf '%s' "$admin" > "$HERE/.db_admin_password"
  printf 'DB_ADMIN_USER=posadmin
DB_ADMIN_PASSWORD=%s
POS_APP_PASSWORD=%s
BOOTSTRAP_ADMIN_PASSWORD=%s
' "$admin" "$app" "$(rnd 18)" > "$HERE/.env.migrate"
  printf 'POS_APP_PASSWORD=%s
JWT_SECRET=%s
' "$app" "$(rnd 48)" > "$HERE/.env.app"
  echo "wrote $HERE/.env.migrate and .env.app (random secrets, not printed)"
fi
if [ "${1:-}" != "--no-build" ]; then
  docker buildx build --platform "linux/$(docker version -f '{{.Server.Arch}}')" -t "${POS_IMAGE:-nlpos:local}" --load .
fi
docker compose -f compose.aws-local.yml up -d
docker compose -f compose.aws-local.yml ps
