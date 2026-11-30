#!/usr/bin/env bash
# Scheduled backups (systemd nlpos-backup@<kind>.service):
#   full | diff   database via pgBackRest (encrypted, off-site; WAL is archived
#                 continuously, so any moment in the window can be restored)
#   photos        dish photos and uploads via restic (encrypted, off-site)
#   verify        prove both repositories are readable and consistent
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/lib.sh"
need_root
load_conf
kind=${1:?usage: backup.sh full|diff|photos|verify}
trap 'alert "backup $kind FAILED (journalctl -u nlpos-backup@$kind)"' ERR

case $kind in
  full|diff)
    sudo -u postgres pgbackrest --stanza=$STANZA --type="$kind" backup
    sudo -u postgres pgbackrest --stanza=$STANZA expire ;;
  photos)
    set -a; . /etc/nlpos/restic.env; set +a
    restic backup --quiet --tag nlpos "$ASSETS"
    restic forget --quiet --prune --tag nlpos --keep-daily "${PHOTO_KEEP_DAILY:-30}" --keep-monthly "${PHOTO_KEEP_MONTHLY:-12}" ;;
  verify)
    sudo -u postgres pgbackrest --stanza=$STANZA check
    sudo -u postgres pgbackrest --stanza=$STANZA verify
    set -a; . /etc/nlpos/restic.env; set +a
    restic check --read-data-subset=5% ;;
  *) die "unknown backup kind $kind" ;;
esac
date -u +%FT%TZ > "$STATE/backup-$kind.ok"
log "backup $kind ok"
