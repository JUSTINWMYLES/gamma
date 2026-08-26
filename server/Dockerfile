# ── Build stage ────────────────────────────────────────────────────────────────
# D5: base images are pinned to a registry digest for reproducible builds.
# When bumping the tag, refresh the digest too (docker buildx imagetools inspect).
FROM node:20-alpine@sha256:fb4cd12c85ee03686f6af5362a0b0d56d50c58a04632e6c0fb8363f609372293 AS builder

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
FROM node:20-alpine@sha256:fb4cd12c85ee03686f6af5362a0b0d56d50c58a04632e6c0fb8363f609372293 AS runtime

WORKDIR /app

# D6: npm ci for reproducible installs.
COPY package.json package-lock.json ./
COPY server/package.json ./server/
COPY client/app/package.json ./client/app/
COPY client/shared/ ./client/shared/
RUN npm ci --workspace=server --omit=dev --ignore-scripts

# Copy compiled output
COPY --from=builder /app/server/dist ./server/dist

# D4: run as the non-root `node` user (uid 1000) shipped with node:alpine.
# The server binds PORT 2567 (>1024) and writes nothing to disk, so it needs no
# root privileges. Ensure the workdir is owned by node.
RUN chown -R node:node /app
USER node

EXPOSE 2567

# D47: the release version is injected at build time (release.yml passes the
# computed version as the VERSION build-arg). version.ts prefers SERVER_VERSION
# over the pinned server/package.json version so the app↔server version
# handshake reports the actual release tag.
ARG VERSION=0.0.0
ENV SERVER_VERSION=$VERSION

ENV PORT=2567 \
    LOG_LEVEL=info \
    RECONNECT_GRACE_SECONDS=30 \
    NODE_ENV=production

CMD ["node", "server/dist/index.js"]