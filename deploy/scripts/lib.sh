#!/usr/bin/env bash
# Shared helpers for the deployment scripts. Sourced, not run.
set -Eeuo pipefail

CONF=${NLPOS_CONF:-/etc/nlpos/deploy.conf}
BASE=/opt/nlpos
RELEASES=$BASE/releases
CURRENT=$BASE/current
STATE=/var/lib/nlpos
ASSETS=$STATE/assets
SERVER_ENV=/etc/nlpos/pos-server.env
STANZA=nlpos
PG_VER=16
PGDATA=/var/lib/postgresql/$PG_VER/main
PGCONF_DIR=/etc/postgresql/$PG_VER/main

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*"; }
die() { log "ERROR: $*" >&2; exit 1; }
need_root() { [ "$(id -u)" -eq 0 ] || die "run as root (sudo)"; }

load_conf() {
  [ -r "$CONF" ] || die "missing $CONF (copy deploy/deploy.conf.example)"
  [ "$(stat -c %a "$CONF")" = 600 ] || die "$CONF must be mode 0600"
  # shellcheck disable=SC1090
  . "$CONF"
  if grep -qE '^[A-Z_]+="?<[^>]*>' "$CONF"; then die "$CONF still has <placeholders>"; fi
}

psql_su() { sudo -u postgres psql -X -v ON_ERROR_STOP=1 -q "$@"; }

# Render a template, replacing only the ${NAMES} listed (never anything else).
render() { # render <template> <dest> <mode> NAME...
  local tpl=$1 dest=$2 mode=$3; shift 3
  local vars=""; for v in "$@"; do vars+=" \${$v}"; done
  local tmp; tmp=$(mktemp)
  envsubst "$vars" < "$tpl" > "$tmp"
  install -m "$mode" "$tmp" "$dest"; rm -f "$tmp"
}

health_ok() { curl -fsS -m 5 http://127.0.0.1:8080/api/health 2>/dev/null | grep -q '"ok":true'; }

wait_healthy() { # wait_healthy <seconds>
  local end=$(( $(date +%s) + $1 ))
  while [ "$(date +%s)" -lt "$end" ]; do health_ok && return 0; sleep 2; done
  return 1
}

alert() { # alert <message>
  log "ALERT: $*"
  [ -n "${ALERT_WEBHOOK_URL:-}" ] || return 0
  local host; host=$(hostname)
  curl -fsS -m 10 -H 'content-type: application/json' \
    -d "$(printf '{"text":"[nlpos %s %s] %s"}' "${DEPLOY_ENV:-?}" "$host" "${*//\"/\'}")" \
    "$ALERT_WEBHOOK_URL" >/dev/null || log "alert delivery failed"
}
