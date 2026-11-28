#!/bin/sh
# Production deploy step: apply migrations, then the idempotent seed.
# Migrations need a direct (non-pooled) connection; poolers such as Neon's break
# `prisma migrate deploy`. Prefer the provider's unpooled URL when it exists.
set -eu

if [ -z "${DATABASE_URL:-}" ]; then
  echo "DATABASE_URL is not set for this environment. Add a Postgres database to the project (e.g. Neon from the Vercel Marketplace) and redeploy." >&2
  exit 1
fi

MIGRATE_URL="${DATABASE_URL_UNPOOLED:-${POSTGRES_URL_NON_POOLING:-$DATABASE_URL}}"
DATABASE_URL="$MIGRATE_URL" pnpm exec prisma migrate deploy
node dist/seed.js
