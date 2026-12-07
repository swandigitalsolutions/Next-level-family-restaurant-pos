#!/usr/bin/env bash
# Check the database the POS needs is really there: every migration recorded,
# no index left invalid by an interrupted CREATE INDEX CONCURRENTLY, pg_trgm
# present, and pos_app unable to alter bills. Exit 1 on any failure.
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/lib.sh"
need_root
q() { psql_su -d posdb -tAc "$1"; }
fail=0
check() { if [ "$2" = "$3" ]; then log "PASS $1"; else log "FAIL $1 (got '$2', expected '$3')"; fail=1; fi; }

check "migrations 001-004, 006-019 recorded" \
  "$(q "SELECT count(*) FROM schema_migrations WHERE name ~ '^(00[1-4]|00[6-9]|01[0-9])_'")" 18
check "pos_app has no privilege on schema_migrations" \
  "$(q "SELECT has_table_privilege('pos_app','schema_migrations','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')")" f
check "no invalid indexes" "$(q "SELECT count(*) FROM pg_index WHERE NOT indisvalid")" 0
check "pg_trgm installed" "$(q "SELECT count(*) FROM pg_extension WHERE extname='pg_trgm'")" 1
check "21 application tables" "$(q "SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tablename <> 'schema_migrations'")" 21
check "pos_app cannot update or delete bills" \
  "$(q "SELECT has_table_privilege('pos_app','bills','UPDATE') OR has_table_privilege('pos_app','bills','DELETE')")" f
check "pos_app is not a superuser" "$(q "SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname='pos_app'")" f
check "WAL archiving on" "$(q "SHOW archive_mode")" on
exit $fail
