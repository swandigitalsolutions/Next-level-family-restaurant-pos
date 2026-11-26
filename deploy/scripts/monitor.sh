#!/usr/bin/env bash
# Runs every minute (nlpos-monitor.timer). Alerts once when a check starts
# failing and once when it recovers; pings HEARTBEAT_URL while all is well so an
# external service notices when this server goes silent.
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/lib.sh"
load_conf
set +e +o pipefail   # a monitor must report problems, never stop on one
mkdir -p "$STATE/monitor"
problems=()

health_ok || problems+=("POS health check failing (/api/health)")
systemctl is-active -q postgresql || problems+=("PostgreSQL not running")
systemctl is-active -q caddy || problems+=("Caddy (HTTPS) not running")

for mnt in / "$PGDATA"; do
  used=$(df --output=pcent "$mnt" | tail -1 | tr -dc 0-9)
  [ "$used" -lt "${DISK_ALERT_PERCENT:-80}" ] || problems+=("disk ${used}% full at $mnt")
done
avail=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)
[ "$avail" -gt 300 ] || problems+=("only ${avail} MB memory available")

q() { sudo -u postgres psql -XtAc "$1" posdb 2>/dev/null; }
conns=$(q "SELECT count(*) FROM pg_stat_activity"); maxc=$(q "SHOW max_connections"); maxc=${maxc:-100}
[ -n "$conns" ] && [ "$conns" -lt $(( maxc * 8 / 10 )) ] || problems+=("database connections ${conns:-unreachable}/${maxc}")
waiting=$(q "SELECT count(*) FROM pg_stat_activity WHERE wait_event_type='Lock' AND now()-query_start > interval '10 seconds'")
[ "${waiting:-0}" -eq 0 ] || problems+=("${waiting} queries waiting on locks for over 10 s")
arch=$(q "SELECT coalesce(extract(epoch FROM now()-last_archived_time)::int, -1) || ' ' || failed_count || ' ' || coalesce(extract(epoch FROM now()-last_failed_time)::int, 999999) FROM pg_stat_archiver")
read -r arch_age _ fail_age <<< "${arch:--1 0 999999}"
[ "$fail_age" -gt 600 ] || problems+=("WAL archiving failed in the last 10 minutes")
[ "$arch_age" -lt 900 ] || problems+=("no WAL archived for $(( arch_age / 60 )) minutes")

now=$(date +%s)
for k in diff photos; do
  f=$STATE/backup-$k.ok
  if [ -f "$f" ]; then age=$(( (now - $(date -d "$(cat "$f")" +%s)) / 3600 ))
  else age=999; fi
  # a full backup also satisfies the daily database backup
  if [ "$k" = diff ] && [ -f "$STATE/backup-full.ok" ]; then
    fa=$(( (now - $(date -d "$(cat "$STATE/backup-full.ok")" +%s)) / 3600 )); [ "$fa" -lt "$age" ] && age=$fa
  fi
  [ "$age" -lt "${BACKUP_MAX_AGE_HOURS:-30}" ] || problems+=("last $k backup ${age} h ago")
done

# CPU steal: a noisy neighbour on the VPS host shows up here first.
read -r _ u n s i w irq sirq st _ < /proc/stat
prev=$STATE/monitor/cpu; total=$((u+n+s+i+w+irq+sirq+st))
if [ -f "$prev" ]; then read -r ptotal pst < "$prev"; dt=$((total-ptotal)); [ "$dt" -gt 0 ] && steal=$(( 100 * (st-pst) / dt )) || steal=0
  [ "$steal" -lt 20 ] || problems+=("CPU steal ${steal}% (host overloaded)"); fi
echo "$total $st" > "$prev"

state_file=$STATE/monitor/problems
old=$(cat "$state_file" 2>/dev/null || true)
new=$(printf '%s\n' "${problems[@]}")
if [ "$new" != "$old" ]; then
  if [ ${#problems[@]} -gt 0 ]; then alert "$(printf '%s; ' "${problems[@]}")"; else alert "all checks OK again"; fi
  printf '%s' "$new" > "$state_file"
fi
if [ ${#problems[@]} -eq 0 ] && [ -n "${HEARTBEAT_URL:-}" ]; then curl -fsS -m 10 "$HEARTBEAT_URL" >/dev/null || true; fi
