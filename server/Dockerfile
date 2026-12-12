# ── Build stage ────────────────────────────────────────────────────────────────
# D5: base images are pinned to a registry digest for reproducible builds.
# When bumping the tag, refresh the digest too (docker buildx imagetools inspect).
# INF-33: Node 20 reached end-of-life (2026-04-30) — moved to the Node 22 LTS
# line (digest = multi-arch index of node:22-alpine as of 2026-12-10).
FROM node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS builder

WORKDIR /app

# Copy root workspace manifests + every workspace package.json so `npm ci` can
# validate the lockfile (it requires all workspace manifests referenced by the
# lockfile to be present). D6: npm ci (not npm install) for lockfile-accurate,
# reproducible builds — no lockfile drift.
COPY package.json package-lock.json ./
COPY server/package.json ./server/
COPY client/app/package.json ./client/app/

# Shared types and Colyseus client used by the server
COPY client/shared/ ./client/shared/

# Install server dependencies (deterministic, from the lockfile)
RUN npm ci --workspace=server --ignore-scripts

# Copy server source
COPY server/ ./server/
COPY tsconfig.json ./

# Compile TypeScript
RUN npm run build --workspace=server

# ── Runtime stage ──────────────────────────────────────────────────────────────
FROM node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS runtime

WORKDIR /app

# CI-01: apply Alpine security fixes the pinned base has not picked up yet, so
# the CI Trivy gate (fixable HIGH/CRITICAL) holds between digest refreshes.
RUN apk upgrade --no-cache

# D6: npm ci for reproducible installs.
COPY package.json package-lock.json ./
COPY server/package.json ./server/
COPY client/app/package.json ./client/app/
# CI-01: the server only ever runs `node`, so drop npm, npx and corepack once
# the install is done. npm's own bundled packages carried most of the base
# image's CVEs.
RUN npm ci --workspace=server --omit=dev --ignore-scripts \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
              /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
              /root/.npm

# Copy compiled output
COPY --from=builder /app/server/dist ./server/dist

# D4: run as the non-root `node` user (uid 1000) shipped with node:alpine.
# The server binds PORT 2567 (>1024) and writes nothing to disk, so the app
# files can stay root-owned and read-only to it. SRV-27: the old
# `chown -R node:node /app` re-wrote every file into a duplicate layer
# (~doubling node_modules in the image); client/shared is a build-time-only
# input and is no longer copied into the runtime stage.
USER node

EXPOSE 2567

ENV PORT=2567 \
    LOG_LEVEL=info \
    RECONNECT_GRACE_SECONDS=30 \
    NODE_ENV=production

CMD ["node", "server/dist/index.js"]