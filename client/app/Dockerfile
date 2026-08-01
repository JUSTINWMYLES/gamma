# ── Build stage ────────────────────────────────────────────────────────────────
# D5: base images are pinned to a registry digest for reproducible builds.
# When bumping the tag, refresh the digest too (docker buildx imagetools inspect).
FROM node:20-alpine@sha256:fb4cd12c85ee03686f6af5362a0b0d56d50c58a04632e6c0fb8363f609372293 AS builder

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
FROM nginxinc/nginx-unprivileged:1.25-alpine@sha256:8265b1df5a89cc1a0a067e472bf47aca7cee52f0561c98a0dff91312dcdd8adb AS runtime

COPY --from=builder /app/client/app/dist /usr/share/nginx/html

# The nginx-unprivileged base image sets USER 101 by default, so package
# installs must run as root. Drop back to 101 after the chown below.
USER root

RUN apk add --no-cache gettext

COPY client/app/docker/config.js.template /etc/gamma/config.js.template
COPY client/app/docker/40-gamma-runtime-config.sh /docker-entrypoint.d/40-gamma-runtime-config.sh
RUN chmod +x /docker-entrypoint.d/40-gamma-runtime-config.sh && \
    chown -R 101:101 /usr/share/nginx/html /etc/gamma /docker-entrypoint.d

# Nginx config: listen on 8080 (unprivileged). D22: serve /config.js with
# Cache-Control: no-store so a CDN/browser can never cache a stale serverUrl
# across redeploys (the runtime entrypoint rewrites it per-deploy).
RUN printf 'server {\n\
  listen 8080;\n\
  root /usr/share/nginx/html;\n\
  location /config.js {\n\
    add_header Cache-Control "no-store, must-revalidate" always;\n\
    expires off;\n\
  }\n\
  location / {\n\
    try_files $uri $uri/ /index.html;\n\
  }\n\
}\n' > /etc/nginx/conf.d/default.conf

USER 101

EXPOSE 8080