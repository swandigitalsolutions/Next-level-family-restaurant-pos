#!/usr/bin/env bash
# Create the database and the pos_app role (random password, stored only in
# /etc/nlpos/pos-server.env), apply migrations, verify the schema.
# Safe to re-run: an existing role, database or secret is kept.
#   db-init.sh <repository checkout>
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/lib.sh"
need_root
load_conf
SRC=${1:?usage: db-init.sh <repository checkout>}

if [ ! -f "$SERVER_ENV" ]; then
  app_pw=$(openssl rand -base64 36 | tr -d '/+=' | head -c 40)
  jwt=$(openssl rand -base64 48)
  umask 077
  sed -e "s|^DATABASE_URL=.*|DATABASE_URL=postgres://pos_app:${app_pw}@127.0.0.1:5432/posdb|" \
      -e "s|^JWT_SECRET=.*|JWT_SECRET=${jwt}|" \
      -e "s|^STATIC_DIR=.*|STATIC_DIR=$CURRENT/pos/web/dist|" \
      -e "s|^ASSETS_DIR=.*|ASSETS_DIR=$ASSETS|" \
      -e "s|^HOST=.*|HOST=127.0.0.1|" \
      -e "s|^DB_POOL_MAX=.*|DB_POOL_MAX=${DB_POOL_MAX:-20}|" \
      "$SRC/pos/aws/backend/.env.example" > "$SERVER_ENV"
  chmod 0600 "$SERVER_ENV"
  log "created $SERVER_ENV (database password and signing key generated here, never printed)"
fi
app_pw=$(sed -n 's|^DATABASE_URL=postgres://pos_app:\([^@]*\)@.*|\1|p' "$SERVER_ENV")
[ -n "$app_pw" ] || die "cannot read the pos_app password from $SERVER_ENV"
[ "${2:-}" = --env-only ] && { log "env only (restore mode): database left to restore-pitr.sh"; exit 0; }

psql_su -tc "SELECT 1 FROM pg_database WHERE datname='posdb'" | grep -q 1 || psql_su -c "CREATE DATABASE posdb"
# The password goes in on stdin, so it never shows in the process list.
# (002 refuses to run unless pos_app exists, so the role comes first.)
if psql_su -tc "SELECT 1 FROM pg_roles WHERE rolname='pos_app'" | grep -q 1; then verb=ALTER; else verb=CREATE; fi
psql_su <<< "$verb ROLE pos_app LOGIN PASSWORD '$app_pw' NOSUPERUSER NOBYPASSRLS;"
psql_su -d posdb -c "CREATE EXTENSION IF NOT EXISTS pg_stat_statements"

bash "$HERE/migrate.sh" "$SRC"
bash "$HERE/verify-schema.sh"
