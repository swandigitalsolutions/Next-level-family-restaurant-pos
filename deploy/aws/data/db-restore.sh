#!/usr/bin/env bash
# Restore a pg_dump -Fc archive into an EMPTY target database (RDS on AWS).
#
#   TARGET_URL=postgres://<master>@<rds-endpoint>:5432/posdb?sslmode=verify-full&sslrootcert=/etc/ssl/certs/rds-global-bundle.pem \
#   db-restore.sh <file.dump | https://presigned-url>
#
# - Refuses a target that already has POS tables (never merges, never overwrites).
# - Checks the archive's SHA-256 when <file>.sha256 (or SHA256=...) is given.
# - Creates the pos_app role (NOLOGIN) if missing so the dump's GRANTs land;
#   the `migrate` job then sets its password from the secret and re-verifies.
# - Ownership goes to the connecting (master) user: --no-owner.
# - One transaction (--single-transaction): it all arrives or nothing does.
# Afterwards run db-verify.mjs against the source, then `migrate`.
set -euo pipefail
IN=${1:?usage: TARGET_URL=... db-restore.sh <file.dump | https-url>}
: "${TARGET_URL:?set TARGET_URL}"
log() { echo "[db-restore $(date -u +%FT%TZ)] $*"; }
die() { echo "[db-restore] ERROR: $*" >&2; exit 1; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
if [[ $IN == https://* ]]; then
  log "downloading the archive (pre-signed URL, not logged)"
  node -e '
    const [url, out] = process.argv.slice(1);
    fetch(url).then(async (r) => {
      if (!r.ok) { console.error("download failed: HTTP " + r.status); process.exit(1); }
      require("fs").writeFileSync(out, Buffer.from(await r.arrayBuffer()));
    }).catch((e) => { console.error(e.message); process.exit(1); });' "$IN" "$work/in.dump"
  DUMP=$work/in.dump
else
  DUMP=$IN
  [ -f "$DUMP" ] || die "no such file: $DUMP"
  if [ -z "${SHA256:-}" ] && [ -f "$DUMP.sha256" ]; then SHA256=$(cat "$DUMP.sha256"); fi
fi
if [ -n "${SHA256:-}" ]; then
  got=$(sha256sum "$DUMP" | awk '{print $1}')
  [ "$got" = "$SHA256" ] || die "checksum mismatch: archive $got, expected $SHA256"
  log "checksum OK"
else
  log "WARNING: no checksum given; set SHA256 or provide <file>.sha256"
fi

existing=$(psql "$TARGET_URL" -X -tAc "SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tablename IN ('bills','users','catalog')")
[ "$existing" = 0 ] || die "target already has POS tables; restore only into an empty database"

psql "$TARGET_URL" -X -v ON_ERROR_STOP=1 -q <<'SQL'
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pos_app') THEN
    CREATE ROLE pos_app NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
END $$;
SQL

log "pg_restore $(pg_restore --version | awk '{print $3}')"
# Extensions first, as their own statements, so a managed server's
# allow-listed extensions are created by the master user before the data.
pg_restore --list "$DUMP" | awk '$4 == "EXTENSION" {print $6}' | sort -u | while read -r ext; do
  if [ -n "$ext" ]; then psql "$TARGET_URL" -X -q -c "CREATE EXTENSION IF NOT EXISTS \"$ext\"" || true; fi
done
pg_restore --dbname="$TARGET_URL" --no-owner --single-transaction --exit-on-error \
  --use-list=<(pg_restore --list "$DUMP" | grep -v -E ' EXTENSION | COMMENT - EXTENSION ') "$DUMP"
log "restore complete; now run db-verify.mjs (SOURCE_URL + TARGET_URL), then the migrate job"
