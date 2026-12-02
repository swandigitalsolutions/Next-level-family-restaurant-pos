#!/bin/sh
# Container entrypoint. One image, several jobs:
#   serve          the POS server (default)
#   migrate        migrations + pos_app role + verify (+ optional seeds, first admin, assets)
#   seed-assets    copy bundled photos into an empty ASSETS_DIR
#   db-dump | db-restore | db-verify   data migration tooling (deploy/aws/data/*)
#   <anything else> is executed as given (e.g. "node -v")
set -eu
OPS=/app/deploy/aws/ops
cmd=${1:-serve}
case "$cmd" in
  serve)
    shift || true
    # On ECS the database arrives as parts (DB_HOST + the pos_app secret);
    # the server takes one DATABASE_URL. A URL given directly wins.
    if [ -z "${DATABASE_URL:-}" ] && [ -n "${DB_HOST:-}" ]; then
      DATABASE_URL=$(node "$OPS/database-url.mjs")
      export DATABASE_URL
    fi
    unset POS_APP_SECRET POS_APP_PASSWORD
    cd /app/pos/aws/backend
    exec node dist/server/index.js "$@"
    ;;
  migrate)      shift; exec node "$OPS/migrate.mjs" "$@" ;;
  seed-assets)  shift; exec node "$OPS/seed-assets.mjs" "$@" ;;
  db-dump)      shift; exec bash /app/deploy/aws/data/db-dump.sh "$@" ;;
  db-restore)   shift; exec bash /app/deploy/aws/data/db-restore.sh "$@" ;;
  db-verify)    shift; exec node /app/deploy/aws/data/db-verify.mjs "$@" ;;
  *)            exec "$@" ;;
esac
