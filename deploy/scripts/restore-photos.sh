#!/usr/bin/env bash
# Restore the dish photos and uploads from restic.
#   sudo restore-photos.sh [snapshot-id|latest]
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/lib.sh"
need_root
load_conf
SNAP=${1:-latest}
set -a; . /etc/nlpos/restic.env; set +a
restic snapshots --tag nlpos
tmp=$(mktemp -d)
restic restore "$SNAP" --tag nlpos --target "$tmp"
rsync -a "$tmp$ASSETS/" "$ASSETS/"
chown -R nlpos:nlpos "$ASSETS"
rm -rf "$tmp"
log "photos restored from snapshot $SNAP into $ASSETS"
