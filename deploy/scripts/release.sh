#!/usr/bin/env bash
# Build and switch to a new versioned release; roll back by itself if the new
# one is not healthy within HEALTH_GRACE_SECONDS.
#   sudo release.sh <git tag | branch | commit>     e.g. release.sh v1.0.0
#
# Releases live in /opt/nlpos/releases/<UTC time>-<commit>; /opt/nlpos/current
# points at the live one. Code is root-owned and read-only to the app.
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/lib.sh"
need_root
load_conf
REF=${1:?usage: release.sh <git ref>}
exec 9>/run/nlpos-release.lock
flock -n 9 || die "another release or rollback is running"
export GIT_SSH_COMMAND="ssh -i /etc/nlpos/deploy_key -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"
MIRROR=$BASE/repo.git
HISTORY=$BASE/releases.log

if [ -d "$MIRROR" ]; then git --git-dir="$MIRROR" fetch -q --prune --tags origin '+refs/heads/*:refs/heads/*'
else git clone -q --mirror "$REPO_URL" "$MIRROR"; fi
SHA=$(git --git-dir="$MIRROR" rev-parse --verify "$REF^{commit}") || die "unknown ref $REF"
ID=$(date -u +%Y%m%d%H%M%S)-${SHA:0:12}
DIR=$RELEASES/$ID
log "release $ID ($REF)"

mkdir -p "$DIR"
git --git-dir="$MIRROR" archive "$SHA" | tar -x -C "$DIR"
echo "$SHA $REF" > "$DIR/RELEASE"
( cd "$DIR/pos/aws/backend" && npm ci --no-audit --no-fund && npm run build ) >> /var/log/nlpos/build-$ID.log 2>&1 || die "backend build failed (see /var/log/nlpos/build-$ID.log)"
( cd "$DIR/pos/web" && npm ci --no-audit --no-fund && npm run build ) >> /var/log/nlpos/build-$ID.log 2>&1 || die "web build failed (see /var/log/nlpos/build-$ID.log)"
( cd "$DIR/pos/aws/db" && npm ci --no-audit --no-fund --omit=dev ) >> /var/log/nlpos/build-$ID.log 2>&1 || die "db scripts install failed"
chown -R root:root "$DIR"; chmod -R go-w "$DIR"

# New stock photos join the persistent photo folder; uploads are never touched.
rsync -a --ignore-existing "$DIR/pos/aws/hosting/assets/" "$ASSETS/"
chown -R nlpos:nlpos "$ASSETS"

if ! bash "$HERE/migrate.sh" "$DIR" --dry-run | grep -q "up to date"; then
  log "migrations pending: taking a backup first"
  sudo -u postgres pgbackrest --stanza=$STANZA --type=incr backup || die "pre-migration backup failed; nothing changed"
  bash "$HERE/migrate.sh" "$DIR"
fi
bash "$HERE/verify-schema.sh" || die "schema verification failed; the live release was not changed"

# Units and timers ship with the release.
for u in "$DIR"/deploy/systemd/*; do cmp -s "$u" "/etc/systemd/system/$(basename "$u")" || install -m 0644 "$u" /etc/systemd/system/; done
systemctl daemon-reload

PREV=$(readlink -f "$CURRENT" 2>/dev/null || true)
ln -sfn "$DIR" "$CURRENT.new" && mv -Tf "$CURRENT.new" "$CURRENT"
systemctl restart nlpos-server
if wait_healthy "${HEALTH_GRACE_SECONDS:-90}"; then
  echo "$(date -u +%FT%TZ) OK $ID $REF" >> "$HISTORY"
  log "release $ID is live"
else
  echo "$(date -u +%FT%TZ) FAILED $ID $REF" >> "$HISTORY"
  if [ -n "$PREV" ] && [ -d "$PREV" ]; then
    ln -sfn "$PREV" "$CURRENT.new" && mv -Tf "$CURRENT.new" "$CURRENT"
    systemctl restart nlpos-server
    wait_healthy "${HEALTH_GRACE_SECONDS:-90}" && alert "release $ID failed its health check; rolled back to $(basename "$PREV")" \
      || alert "release $ID failed AND the rollback to $(basename "$PREV") is unhealthy; act now"
  else
    alert "first release $ID failed its health check"
  fi
  journalctl -u nlpos-server -n 40 --no-pager || true
  exit 1
fi

# Keep the newest KEEP_RELEASES, and always the live one and the release a
# rollback would return to.
live=$(readlink -f "$CURRENT")
back=$(awk '$2=="OK"{print $3}' "$HISTORY" | grep -vx "$(basename "$live")" | tail -1 || true)
ls -1d "$RELEASES"/*/ | sort -r | tail -n +"$(( ${KEEP_RELEASES:-5} + 1 ))" | while read -r old; do
  old=${old%/}
  [ "$old" = "$live" ] || [ "$(basename "$old")" = "$back" ] || rm -rf -- "$old"
done
