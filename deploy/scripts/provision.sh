#!/usr/bin/env bash
# One-time (and safely re-runnable) setup of a fresh Ubuntu 24.04 VPS for the
# POS: packages, firewall, SSH hardening, PostgreSQL + tuning + WAL archiving,
# backups, Caddy (HTTPS), systemd units, then the first release.
#
#   sudo NLPOS_CONF=/etc/nlpos/deploy.conf bash deploy/scripts/provision.sh [git-ref]
#
# Run from a checkout of the repository on the server (see deploy/RUNBOOK.md §1).
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/lib.sh"
need_root
load_conf
. /etc/os-release
[ "${ID:-}" = ubuntu ] && [ "${VERSION_ID:-}" = 24.04 ] || die "Ubuntu 24.04 only (found ${PRETTY_NAME:-unknown})"
case $(systemd-detect-virt 2>/dev/null || echo none) in
  lxc|lxc-libvirt|openvz|docker|podman|systemd-nspawn|wsl) die "needs a full virtual machine (KVM or similar), not a container: firewall and kernel settings would not apply" ;;
esac
[ "${SSH_PORT:-22}" = 22 ] || die "SSH_PORT must be 22: Ubuntu 24.04 starts SSH from ssh.socket, which ignores Port in sshd_config"
for v in PGBACKREST_CIPHER_PASS RESTIC_PASSWORD; do
  val=${!v:-}
  [ "${#val}" -ge 24 ] || die "$v must be at least 24 characters"
done
unset val
[ "$PGBACKREST_CIPHER_PASS" != "$RESTIC_PASSWORD" ] || die "use two different backup passwords"
# Never cut off the session running this: the firewall below allows SSH only
# from ADMIN_SSH_CIDRS, and SSH passwords are switched off.
if [ -n "${SSH_CONNECTION:-}" ]; then
  me=${SSH_CONNECTION%% *}
  python3 - "$me" $ADMIN_SSH_CIDRS <<'PY' || die "your address $me is not in ADMIN_SSH_CIDRS; you would be locked out"
import ipaddress, sys
ip = ipaddress.ip_address(sys.argv[1])
sys.exit(0 if any(ip in ipaddress.ip_network(c, strict=False) for c in sys.argv[2:]) else 1)
PY
fi
keys=$(cat /root/.ssh/authorized_keys ${SUDO_USER:+"/home/$SUDO_USER/.ssh/authorized_keys"} 2>/dev/null | grep -c '^ssh-\|^ecdsa-' || true)
[ "$keys" -gt 0 ] || die "no SSH key in authorized_keys; add one before password login is switched off"
REF=${1:-main}
REPO_DEPLOY=$(cd "$HERE/.." && pwd)
# NLPOS_RESTORE=1: rebuilding a lost server from backups (RUNBOOK §5.3). The
# database comes from restore-pitr.sh, so no new database, stanza or release.
RESTORE=${NLPOS_RESTORE:-0}

log "1/9 packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -yq --no-install-recommends postgresql-16 pgbackrest restic ufw fail2ban unattended-upgrades \
  gettext-base git curl ca-certificates gnupg jq rsync xz-utils sysstat debian-keyring debian-archive-keyring apt-transport-https
if ! command -v caddy >/dev/null; then
  curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -q && apt-get install -yq caddy
fi

log "2/9 Node.js $NODE_VERSION (checksum-verified)"
if [ "$(node -v 2>/dev/null)" != "v$NODE_VERSION" ]; then
  arch=$(dpkg --print-architecture); [ "$arch" = amd64 ] && arch=x64
  f=node-v$NODE_VERSION-linux-$arch.tar.xz; tmp=$(mktemp -d)
  curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/$f" -o "$tmp/$f"
  curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
  (cd "$tmp" && grep " $f\$" SHASUMS256.txt | sha256sum -c -) || die "Node.js checksum mismatch"
  rm -rf /opt/node && mkdir -p /opt/node && tar -xJf "$tmp/$f" -C /opt/node --strip-components=1 && rm -rf "$tmp"
  ln -sf /opt/node/bin/node /usr/local/bin/node; ln -sf /opt/node/bin/npm /usr/local/bin/npm
fi

log "3/9 accounts, folders, deploy key"
id nlpos >/dev/null 2>&1 || useradd --system --home-dir "$STATE" --shell /usr/sbin/nologin nlpos
install -d -m 0755 "$BASE" "$RELEASES" /var/log/nlpos
install -d -m 0750 -o nlpos -g nlpos "$STATE" "$ASSETS"
install -d -m 0700 /etc/nlpos
if [ ! -f /etc/nlpos/deploy_key ]; then
  ssh-keygen -q -t ed25519 -N '' -C "nlpos-deploy@$(hostname)" -f /etc/nlpos/deploy_key
  log "ADD THIS AS A READ-ONLY DEPLOY KEY on the GitHub repository, then re-run this script:"
  cat /etc/nlpos/deploy_key.pub
  exit 0
fi
GIT_SSH_COMMAND="ssh -i /etc/nlpos/deploy_key -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new" \
  git ls-remote "$REPO_URL" >/dev/null || die "cannot read $REPO_URL with the deploy key (added on GitHub as read-only?)"

log "4/9 firewall and SSH"
ufw --force reset >/dev/null
ufw default deny incoming; ufw default allow outgoing
for c in $ADMIN_SSH_CIDRS; do ufw allow from "$c" to any port 22 proto tcp comment 'admin ssh'; done
ufw allow 80/tcp comment 'http (redirect + ACME)'; ufw allow 443/tcp comment https; ufw allow 443/udp comment http3
ufw --force enable
cat > /etc/ssh/sshd_config.d/60-nlpos.conf <<EOF
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
EOF
sshd -t && systemctl reload ssh
systemctl enable --now fail2ban
echo 'APT::Periodic::Update-Package-Lists "1"; APT::Periodic::Unattended-Upgrade "1";' > /etc/apt/apt.conf.d/20auto-upgrades

log "5/9 PostgreSQL tuning, WAL archiving, backups"
bash "$HERE/pg-tune.sh"
export S3_ENDPOINT S3_REGION S3_BUCKET S3_URI_STYLE S3_KEY S3_KEY_SECRET PGBACKREST_CIPHER_PASS BACKUP_RETENTION_FULL PGDATA STANZA
install -d -m 0750 -o root -g postgres /etc/pgbackrest
render "$REPO_DEPLOY/postgres/pgbackrest.conf.template" /etc/pgbackrest/pgbackrest.conf 0640 \
  S3_ENDPOINT S3_REGION S3_BUCKET S3_URI_STYLE S3_KEY S3_KEY_SECRET PGBACKREST_CIPHER_PASS BACKUP_RETENTION_FULL PGDATA STANZA
chown root:postgres /etc/pgbackrest/pgbackrest.conf
rm -f /etc/pgbackrest.conf   # the package's old-location sample must not shadow ours
install -d -o postgres -g postgres -m 0750 /var/spool/pgbackrest /var/log/pgbackrest
systemctl restart postgresql
if [ "$RESTORE" != 1 ]; then
  sudo -u postgres pgbackrest --stanza=$STANZA stanza-create || die "pgbackrest stanza-create failed (check S3_* settings)"
  sudo -u postgres pgbackrest --stanza=$STANZA check || die "WAL archiving check failed"
fi
cat > /etc/nlpos/restic.env <<EOF
RESTIC_REPOSITORY=s3:https://$S3_ENDPOINT/$S3_BUCKET/photos
RESTIC_PASSWORD=$RESTIC_PASSWORD
AWS_ACCESS_KEY_ID=$S3_KEY
AWS_SECRET_ACCESS_KEY=$S3_KEY_SECRET
AWS_DEFAULT_REGION=$S3_REGION
EOF
chmod 0600 /etc/nlpos/restic.env
( set -a; . /etc/nlpos/restic.env; restic snapshots >/dev/null 2>&1 || restic init )

log "6/9 database, role and migrations"
if [ "$RESTORE" = 1 ]; then bash "$HERE/db-init.sh" "$REPO_DEPLOY/.." --env-only
else bash "$HERE/db-init.sh" "$REPO_DEPLOY/.."; fi

log "7/9 HTTPS (Caddy)"
export DOMAIN ACME_EMAIL ACME_CA_LINE
ACME_CA_LINE=""; [ -n "${ACME_CA:-}" ] && ACME_CA_LINE="acme_ca $ACME_CA"
render "$REPO_DEPLOY/caddy/Caddyfile.template" /etc/caddy/Caddyfile 0644 DOMAIN ACME_EMAIL ACME_CA_LINE
caddy validate --config /etc/caddy/Caddyfile >/dev/null && systemctl reload-or-restart caddy

log "8/9 systemd units and timers"
install -m 0644 "$REPO_DEPLOY"/systemd/*.service "$REPO_DEPLOY"/systemd/*.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable nlpos-server.service
systemctl enable --now nlpos-backup-full.timer nlpos-backup-diff.timer nlpos-backup-photos.timer nlpos-backup-verify.timer nlpos-monitor.timer

if [ "$RESTORE" = 1 ]; then
  log "Restore mode: now run restore-pitr.sh, restore-photos.sh, then release.sh <tag> (RUNBOOK §5.3)."
  exit 0
fi
log "9/9 first release ($REF)"
bash "$HERE/release.sh" "$REF"
sudo -u postgres pgbackrest --stanza=$STANZA --type=full backup && log "first full backup done"
log "Provisioned. Next: deploy/RUNBOOK.md §1.4 (first admin, menu, verification)."
