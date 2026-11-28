# syntax=docker/dockerfile:1
# ---------------------------------------------------------------------------
# Secret Santa — multi-stage build.
#   1. deps   : install the full dependency tree (dev included, needed to build)
#   2. build  : compile the TypeScript to ESM with tsup
#   3. prod   : minimal alpine runtime, production deps only, non-root user
# ---------------------------------------------------------------------------

# Pinned base image (reproducible, and matches the local Node 22 line).
ARG NODE_VERSION=22.23.5-alpine3.23

# --- 1. deps + 2. build ----------------------------------------------------
FROM node:${NODE_VERSION} AS build
WORKDIR /app
# Install in layers: lockfile first for caching, then the full (dev) tree.
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
# Compile.
COPY src ./src
COPY public/index.html public/index.html
RUN npm run build

# --- 3. production ---------------------------------------------------------
FROM node:${NODE_VERSION} AS prod
ENV NODE_ENV=production
WORKDIR /app

# Production dependencies only (no dev tools like tsup/tsx/vitest/eslint).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
    && npm cache clean --force

# Application artifacts (read-only at runtime; nothing is written to disk).
COPY --from=build /app/dist ./dist
COPY --from=build /app/public ./public
COPY examples ./examples
# Bundled default mail templates (used unless MAIL_TEMPLATE_DIR is overridden).
COPY templates ./templates

# Run as the unprivileged `node` user shipped in the official image (uid 1000).
USER node

# Expose the default port (overridable via PORT at runtime).
EXPOSE 3000

# In-app health endpoint (also wired to the compose healthcheck).
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-3000}/health" >/dev/null 2>&1 || exit 1

CMD ["node", "dist/server.js"]
