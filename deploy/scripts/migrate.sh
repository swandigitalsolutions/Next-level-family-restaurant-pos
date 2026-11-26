#!/usr/bin/env bash
# Apply the migrations a database has not had yet, in order, each recorded in
# schema_migrations. One `psql -f` per file and no wrapping transaction:
# 008 and 009 use CREATE INDEX CONCURRENTLY. 005 is Supabase-only and skipped.
#   migrate.sh <repository checkout> [--dry-run]
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/lib.sh"
need_root
SRC=${1:?usage: migrate.sh <repository checkout> [--dry-run]}
DRY=${2:-}
MIG=$SRC/pos/aws/db/migrations

psql_su -d posdb -c "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz DEFAULT now())"
has_bills=$(psql_su -d posdb -tAc "SELECT to_regclass('public.bills') IS NOT NULL")
recorded=$(psql_su -d posdb -tAc "SELECT count(*) FROM schema_migrations")
if [ "$has_bills" = t ] && [ "$recorded" = 0 ]; then
  die "posdb has tables but no schema_migrations records. Record what was applied first (DEPLOYMENT_GUIDE.md §3.2), then re-run."
fi

pending=()
for f in "$MIG"/[0-9][0-9][0-9]_*.sql; do
  name=$(basename "$f" .sql)
  [[ $name == 005_* ]] && continue
  psql_su -d posdb -tAc "SELECT 1 FROM schema_migrations WHERE name='$name'" | grep -q 1 || pending+=("$name")
done
if [ ${#pending[@]} -eq 0 ]; then log "migrations: up to date"; exit 0; fi
log "migrations pending: ${pending[*]}"
[ "$DRY" = --dry-run ] && exit 0

for name in "${pending[@]}"; do
  log "applying $name"
  psql_su -d posdb -f "$MIG/$name.sql"
  psql_su -d posdb -c "INSERT INTO schema_migrations(name) VALUES ('$name')"
done
log "migrations applied: ${pending[*]}"
