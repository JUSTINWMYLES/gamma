# ── Build stage ────────────────────────────────────────────────────────────────
# D5: base images are pinned to a registry digest for reproducible builds.
# When bumping the tag, refresh the digest too (docker buildx imagetools inspect).
# INF-33: Node 20 reached end-of-life (2026-04-30) — moved to the Node 22 LTS
# line (digest = multi-arch index of node:22-alpine as of 2026-12-04).
FROM node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS builder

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
FROM node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS runtime

WORKDIR /app

# D6: npm ci for reproducible installs.
COPY package.json package-lock.json ./
COPY server/package.json ./server/
COPY client/app/package.json ./client/app/
RUN npm ci --workspace=server --omit=dev --ignore-scripts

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