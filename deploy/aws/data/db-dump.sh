#!/usr/bin/env bash
# Dump the POS database in custom format (pg_dump -Fc), with a SHA-256 next to it.
#
#   SOURCE_URL=postgres://user@host:5432/posdb db-dump.sh <out.dump>
#
# Run it on (or next to) the SOURCE: the Pi or VPS, as the postgres superuser
# or the database owner, so every table, sequence and GRANT is included. The
# password comes from PGPASSWORD or ~/.pgpass, never the command line.
# Then copy the dump to the encrypted migration bucket, for example:
#   aws s3 cp out.dump s3://<MigrationBucket>/dumps/ --sse aws:kms
#   aws s3 cp out.dump.sha256 s3://<MigrationBucket>/dumps/ --sse aws:kms
# The source is never modified.
set -euo pipefail
OUT=${1:?usage: SOURCE_URL=... db-dump.sh <out.dump>}
: "${SOURCE_URL:?set SOURCE_URL (postgres://user@host:port/posdb)}"
log() { echo "[db-dump $(date -u +%FT%TZ)] $*"; }

log "pg_dump $(pg_dump --version | awk '{print $3}') -> $OUT"
# --no-owner/--no-acl are NOT used: the GRANTs that make bills append-only are
# part of what has to arrive. Ownership is dropped at restore time instead.
pg_dump --dbname="$SOURCE_URL" --format=custom --compress=6 --no-sync \
  --serializable-deferrable --file="$OUT"
sha256sum "$OUT" | awk '{print $1}' > "$OUT.sha256"
log "done: $(du -h "$OUT" | cut -f1), sha256 $(cat "$OUT.sha256")"
pg_restore --list "$OUT" | grep -c "TABLE DATA" | xargs -I{} echo "[db-dump] {} tables with data in the archive"
