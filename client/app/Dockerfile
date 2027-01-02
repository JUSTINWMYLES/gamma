# ── Build stage ────────────────────────────────────────────────────────────────
# D5: base images are pinned to a registry digest for reproducible builds.
# When bumping the tag, refresh the digest too (docker buildx imagetools inspect).
# INF-33: Node 20 reached end-of-life (2026-04-30) — moved to the Node 22 LTS
# line (digest = multi-arch index of node:22-alpine as of 2026-12-10).
FROM node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS builder

WORKDIR /app

ARG VITE_SERVER_URL

# Copy root workspace manifests + every workspace package.json so `npm ci` can
# validate the lockfile (it requires all workspace manifests referenced by the
# lockfile to be present). D6: npm ci (not npm install) for reproducible builds.
COPY package.json package-lock.json ./
COPY server/package.json ./server/
COPY client/app/package.json ./client/app/

# Shared types and Colyseus client used by the app
COPY client/shared/ ./client/shared/

# Root-level Svelte/Tailwind/PostCSS configs
COPY svelte.config.js tailwind.config.cjs postcss.config.cjs ./

# Audio assets bundled into the build via the extraStaticDir Vite plugin
COPY audio/ ./audio/
COPY models/ ./models/

# Install app dependencies via workspace (deterministic, from the lockfile)
RUN npm ci --workspace=client/app --ignore-scripts

# Copy the rest of the app source
COPY client/app/ ./client/app/

ENV VITE_SERVER_URL=${VITE_SERVER_URL}

RUN npm run build --workspace=client/app

# ── Nginx runtime (unprivileged) ───────────────────────────────────────────────
# D4: use nginxinc/nginx-unprivileged which runs the master process as a
# non-root user (uid 101) and listens on 8080 out of the box, so the container
# never runs as root. The operator's client Service exposes :80 and targets
# container port 8080.
# INF-33: track current nginx-unprivileged slim Alpine image (1.31.7,
# multi-arch index as of 2026-12-25) — fixes nginx 1.30.6 CVEs and omits
# unused dynamic modules (geoip, njs, image-filter, xslt).
FROM nginxinc/nginx-unprivileged:1.31-alpine-slim@sha256:a8cb0f33d51fa107c96fd2bd3a71aaf564ec131e9d2bdf8700944f0ed8b170d7 AS runtime

COPY --from=builder /app/client/app/dist /usr/share/nginx/html

# The nginx-unprivileged base image sets USER 101 by default, so package
# installs must run as root. Drop back to 101 after the chown below.
USER root

# CI-01: apply Alpine security fixes the pinned base has not picked up yet, so
# the CI Trivy gate (fixable HIGH/CRITICAL) holds between digest refreshes.
RUN apk update && apk upgrade && apk add gettext && rm -rf /var/cache/apk/*

COPY client/app/docker/config.js.template /etc/gamma/config.js.template
COPY client/app/docker/40-gamma-runtime-config.sh /docker-entrypoint.d/40-gamma-runtime-config.sh
RUN chmod +x /docker-entrypoint.d/40-gamma-runtime-config.sh && \
    chown -R 101:101 /usr/share/nginx/html /etc/gamma /docker-entrypoint.d

# Nginx config (CLI-07): listen on 8080 (unprivileged), gzip, immutable
# caching for hashed /assets/, no-cache for index.html and /config.js (D22),
# and security headers incl. CSP — see client/app/docker/default.conf and
# security-headers.conf.
COPY client/app/docker/default.conf /etc/nginx/conf.d/default.conf
COPY client/app/docker/security-headers.conf /etc/nginx/snippets/gamma-security-headers.conf

USER 101

EXPOSE 8080