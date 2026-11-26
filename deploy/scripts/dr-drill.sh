#!/usr/bin/env bash
# Restore drill that does NOT touch the live database: restore the latest
# backup (or a point in time) from the off-site repository into a scratch
# folder, start it on port 5433 with archiving off, check it, time it, and
# delete it. Needs free disk of about the database size.
#   sudo dr-drill.sh [latest|"<timestamp with zone>"]
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/lib.sh"
need_root
load_conf
TARGET=${1:-latest}
DRILL=/var/lib/nlpos-drill
BIN=/usr/lib/postgresql/$PG_VER/bin
start=$(date +%s)
cleanup() { sudo -u postgres "$BIN/pg_ctl" -D "$DRILL" -m fast stop >/dev/null 2>&1 || true; rm -rf "$DRILL"; }
trap cleanup EXIT

rm -rf "$DRILL"; install -d -o postgres -g postgres -m 0700 "$DRILL"
args=(--stanza=$STANZA "--pg1-path=$DRILL" --archive-mode=off)
if [ "$TARGET" != latest ]; then args+=(--type=time "--target=$TARGET" --target-action=promote); fi
sudo -u postgres pgbackrest "${args[@]}" restore
# Ubuntu keeps its config in /etc; the drill needs its own, minimal and local-only.
sudo -u postgres tee "$DRILL/postgresql.conf" >/dev/null <<EOF
port = 5433
listen_addresses = ''
unix_socket_directories = '/tmp'
shared_buffers = 256MB
archive_mode = off
EOF
printf 'local all postgres peer\n' | sudo -u postgres tee "$DRILL/pg_hba.conf" >/dev/null
sudo -u postgres "$BIN/pg_ctl" -D "$DRILL" -w -t 600 -l /var/log/nlpos/dr-drill.log start
for _ in $(seq 1 300); do
  sudo -u postgres psql -h /tmp -p 5433 -XtAc "SELECT NOT pg_is_in_recovery()" posdb 2>/dev/null | grep -q t && break; sleep 2
done
restored=$(( $(date +%s) - start ))
dq() { sudo -u postgres psql -h /tmp -p 5433 -XtAc "$1" posdb; }
bills=$(dq "SELECT count(*) FROM bills")
last=$(dq "SELECT max(created_at) FROM bills")
gaps=$(dq "SELECT count(*) FROM (SELECT split_part(bill_no,'-',1) s, count(*) n, max(split_part(bill_no,'-',2)::bigint) - min(split_part(bill_no,'-',2)::bigint) + 1 span FROM bills GROUP BY 1) x WHERE n <> span")
bad=$(dq "SELECT count(*) FROM bills WHERE grand_total <> subtotal + tax - discount")
log "DRILL target=$TARGET restored_in=${restored}s bills=$bills last_bill=$last series_with_gaps=$gaps bad_totals=$bad"
echo "$(date -u +%FT%TZ) target=$TARGET seconds=$restored bills=$bills last_bill=$last gaps=$gaps bad=$bad" >> /var/log/nlpos/dr-drills.log
[ "$gaps" = 0 ] && [ "$bad" = 0 ] || { alert "restore drill found problems: gaps=$gaps bad_totals=$bad"; exit 1; }
