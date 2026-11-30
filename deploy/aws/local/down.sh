#!/usr/bin/env bash
# Stop the local production-like stack and delete its volumes and generated secrets.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
cd "$ROOT"
docker compose -f compose.aws-local.yml down -v
rm -f deploy/aws/local/.env.migrate deploy/aws/local/.env.app deploy/aws/local/.db_admin_password
