# syntax=docker/dockerfile:1.7
#
# Next Level POS: one image for the server (API + /ws + the built web app +
# dish photos) and for the one-off ops jobs (migrate, seeds, dump/restore).
#
#   docker buildx build --platform linux/arm64,linux/amd64 -t pos:local .
#   docker run ... pos:local            # serve (default)
#   docker run ... pos:local migrate    # migrations + pos_app role + checks
#
# Build stages run on the BUILD platform (their output is plain JavaScript);
# only the production node_modules (sharp's native binary) and the runtime are
# per target platform, so an arm64 build on an amd64 runner stays fast.

ARG NODE_IMAGE=node:22-bookworm-slim

# ── web app (Vite) ───────────────────────────────────────────────────────────
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS web
WORKDIR /src/pos/web
COPY pos/web/package.json pos/web/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY pos/web/ ./
# Printed on every bill; blank until the restaurant has a GSTIN (see pos/web/.env.example).
ARG VITE_RESTAURANT_GSTIN=""
ENV VITE_RESTAURANT_GSTIN=${VITE_RESTAURANT_GSTIN}
RUN npm run build && test -f dist/index.html

# ── backend (tsc) ────────────────────────────────────────────────────────────
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS backend
WORKDIR /src/pos/aws/backend
COPY pos/aws/backend/package.json pos/aws/backend/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY pos/aws/backend/tsconfig.json ./
COPY pos/aws/backend/src ./src
RUN npx tsc -p . && test -f dist/server/index.js

# ── production dependencies, for the TARGET platform ─────────────────────────
FROM ${NODE_IMAGE} AS deps
WORKDIR /src/pos/aws/backend
COPY pos/aws/backend/package.json pos/aws/backend/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --no-audit --no-fund \
 && node -e "require('sharp')"
WORKDIR /src/pos/aws/db
COPY pos/aws/db/package.json pos/aws/db/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --no-audit --no-fund

# ── runtime ──────────────────────────────────────────────────────────────────
FROM ${NODE_IMAGE} AS runtime

# psql / pg_dump / pg_restore 16 from the PostgreSQL project's own repository
# (Debian bookworm ships 15, and pg_dump must not be older than the server),
# tini as PID 1 so SIGTERM reaches node and zombies are reaped.
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl gnupg tini; \
    install -d /usr/share/postgresql-common/pgdg; \
    curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc; \
    echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends postgresql-client-16; \
    # Debian security fixes newer than the base image (SEC-05-M1).
    apt-get upgrade -y --no-install-recommends; \
    apt-get purge -y --auto-remove curl gnupg; \
    rm -rf /var/lib/apt/lists/*; \
    # Package managers are build-time tools; nothing at runtime calls them, and
    # npm's bundled dependencies were every Node.js finding in the image scan.
    rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-v* \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg; \
    psql --version

# Amazon RDS global CA bundle, from its official URL, pinned by checksum
# (update RDS_CA_SHA256 when AWS publishes a new bundle; see
# docs/aws-migration/PRODUCTION_OPERATIONS_GUIDE.md).
ARG RDS_CA_SHA256=90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b
ADD --checksum=sha256:${RDS_CA_SHA256} https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/certs/rds-global-bundle.pem
RUN chmod 0644 /etc/ssl/certs/rds-global-bundle.pem

WORKDIR /app
COPY --from=deps    --chown=root:root /src/pos/aws/backend/node_modules pos/aws/backend/node_modules
COPY --from=backend --chown=root:root /src/pos/aws/backend/dist         pos/aws/backend/dist
COPY --chown=root:root pos/aws/backend/package.json                      pos/aws/backend/package.json
COPY --from=web     --chown=root:root /src/pos/web/dist                  pos/web/dist
COPY --from=deps    --chown=root:root /src/pos/aws/db/node_modules       pos/aws/db/node_modules
COPY --chown=root:root pos/aws/db/package.json                           pos/aws/db/package.json
COPY --chown=root:root pos/aws/db/migrations                             pos/aws/db/migrations
COPY --chown=root:root pos/aws/db/scripts                                pos/aws/db/scripts
COPY --chown=root:root pos/aws/db/data                                   pos/aws/db/data
COPY --chown=root:root pos/aws/hosting/assets                            pos/aws/hosting/assets
COPY --chown=root:root deploy/aws/ops                                    deploy/aws/ops
COPY --chown=root:root deploy/aws/data                                   deploy/aws/data

# The application code is root-owned and read-only to the app user; only the
# photo directory (EFS / a volume in production) is writable.
RUN chmod 0755 deploy/aws/ops/entrypoint.sh \
 && install -d -o node -g node -m 0750 /data/assets

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    STATIC_DIR=/app/pos/web/dist \
    ASSETS_DIR=/data/assets \
    ASSETS_SEED_DIR=/app/pos/aws/hosting/assets \
    DB_CA_BUNDLE=/etc/ssl/certs/rds-global-bundle.pem \
    DB_POOL_MAX=20 \
    RESTAURANT_TZ=Asia/Kolkata \
    POS_ROOT=/app

USER node:node
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

ENTRYPOINT ["/usr/bin/tini", "--", "/app/deploy/aws/ops/entrypoint.sh"]
CMD ["serve"]
