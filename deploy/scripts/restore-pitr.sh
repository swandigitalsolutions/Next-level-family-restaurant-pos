#!/usr/bin/env bash
# Restore the database from the off-site pgBackRest repository.
#   sudo restore-pitr.sh latest --confirm
#   sudo restore-pitr.sh "2026-12-01 13:45:00+05:30" --confirm    point in time
#
# Stops the POS and PostgreSQL, restores (delta: only changed files), replays
# WAL to the target, promotes, resets the pos_app password to this server's
# pos-server.env, verifies the schema and starts the POS again.
# Everything written after the target time is discarded.
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/lib.sh"
need_root
load_conf
TARGET=${1:?usage: restore-pitr.sh latest|"<timestamp with zone>" --confirm}
[ "${2:-}" = --confirm ] || die "this replaces the live database; add --confirm"
if [ "${DEPLOY_ENV:-}" = production ]; then
  # A second, deliberate step on the live system: type the domain.
  if [ -t 0 ]; then read -r -p "PRODUCTION database on $DOMAIN will be replaced. Type the domain to continue: " typed
  else typed=${NLPOS_CONFIRM_DOMAIN:-}; fi
  [ "$typed" = "$DOMAIN" ] || die "domain not confirmed; nothing changed"
fi
exec 9>/run/nlpos-release.lock
flock -n 9 || die "a release or rollback is running"

sudo -u postgres pgbackrest --stanza=$STANZA info
args=(--stanza=$STANZA --delta)
if [ "$TARGET" != latest ]; then args+=(--type=time "--target=$TARGET" --target-action=promote); fi

log "stopping POS and PostgreSQL"
systemctl stop nlpos-server || true
systemctl stop postgresql
sudo -u postgres pgbackrest "${args[@]}" restore
systemctl start postgresql
for _ in $(seq 1 120); do
  sudo -u postgres psql -XtAc "SELECT NOT pg_is_in_recovery()" 2>/dev/null | grep -q t && break; sleep 2
done
sudo -u postgres psql -XtAc "SELECT NOT pg_is_in_recovery()" | grep -q t || die "database still in recovery; see /var/log/postgresql"

app_pw=$(sed -n 's|^DATABASE_URL=postgres://pos_app:\([^@]*\)@.*|\1|p' "$SERVER_ENV")
psql_su <<< "ALTER ROLE pos_app LOGIN PASSWORD '$app_pw';"
bash "$HERE/verify-schema.sh"
# A restore starts a new timeline; take a full backup so the next restore has a clean base.
sudo -u postgres pgbackrest --stanza=$STANZA check
if [ -L "$CURRENT" ]; then
  systemctl start nlpos-server
  wait_healthy "${HEALTH_GRACE_SECONDS:-90}" || die "POS not healthy after restore"
fi
log "restored to: $TARGET. Run a full backup now: systemctl start nlpos-backup@full"
log "Then check the last bills against the paper record for the gap (RUNBOOK §5)."
