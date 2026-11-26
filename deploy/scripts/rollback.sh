#!/usr/bin/env bash
# Switch back to an earlier release.
#   sudo rollback.sh            the previous successful release
#   sudo rollback.sh <id>       a specific one (ls /opt/nlpos/releases)
#
# The database is NOT rolled back. Migrations only add things, so an older
# release runs on the newer schema. If a migration itself must be undone, use
# pos/aws/db/migrations/rollback/<name>.down.sql (006–010) by hand, or a
# point-in-time restore to just before the release (RUNBOOK §5).
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/lib.sh"
need_root
load_conf
exec 9>/run/nlpos-release.lock
flock -n 9 || die "another release or rollback is running"
live=$(basename "$(readlink -f "$CURRENT")")
if [ -n "${1:-}" ]; then target=$1
else target=$(awk '$2=="OK"{print $3}' "$BASE/releases.log" | grep -vx "$live" | tail -1); fi
[ -n "$target" ] && [ -d "$RELEASES/$target" ] || die "no release to roll back to (live: $live)"
log "rolling back $live -> $target"
ln -sfn "$RELEASES/$target" "$CURRENT.new" && mv -Tf "$CURRENT.new" "$CURRENT"
systemctl restart nlpos-server
if wait_healthy "${HEALTH_GRACE_SECONDS:-90}"; then
  echo "$(date -u +%FT%TZ) ROLLBACK $target from $live" >> "$BASE/releases.log"
  log "now live: $target"
else
  alert "rollback to $target is unhealthy"; journalctl -u nlpos-server -n 40 --no-pager; exit 1
fi
