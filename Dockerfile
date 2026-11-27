# syntax=docker/dockerfile:1.7
# One builder stage compiles the whole monorepo through Turborepo; each service image is that
# stage with a different command (layers are shared, so compose builds it once).
# Next step for production: `turbo prune` + `pnpm deploy --prod` per app for slimmer images.

FROM node:22-slim AS base
# openssl: Prisma's platform detection / schema engine (used by `migrate deploy`).
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*
RUN corepack enable && corepack prepare pnpm@10.28.0 --activate
WORKDIR /repo

FROM base AS builder
# Manifests first so the dependency layer is cached across source changes.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json turbo.json ./
COPY packages/config/package.json packages/config/
COPY packages/contracts/package.json packages/contracts/
COPY packages/extraction/package.json packages/extraction/
COPY packages/db/package.json packages/db/
COPY packages/jobs/package.json packages/jobs/
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile
COPY . .
RUN pnpm turbo run build

# --- one-shot: migrations + idempotent seed ---------------------------------------------------
FROM builder AS migrate
ENV NODE_ENV=production FIXTURES_DIR=/repo/fixtures
WORKDIR /repo/packages/db
CMD ["sh", "-c", "pnpm exec prisma migrate deploy && node dist/seed.js"]

# --- API --------------------------------------------------------------------------------------
FROM builder AS api
ENV NODE_ENV=production PORT=3000
EXPOSE 3000
HEALTHCHECK --interval=5s --timeout=3s --start-period=10s --retries=10 \
  CMD node -e "fetch('http://localhost:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "apps/api/dist/main.js"]

# --- worker -----------------------------------------------------------------------------------
FROM builder AS worker
ENV NODE_ENV=production
CMD ["node", "apps/worker/dist/main.js"]

# --- web: static build behind nginx, which also proxies /api → api ----------------------------
FROM nginx:1.27-alpine AS web
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /repo/apps/web/dist /usr/share/nginx/html
EXPOSE 80
