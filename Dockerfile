# syntax=docker/dockerfile:1.7
#
# Build:   see docs/DEPLOY.md. Needs BuildKit (default in current Docker/Podman).
# Secrets: NO server secret is a build argument or baked into a layer.
#   - DATABASE_URL is mounted as a BuildKit secret for the build only (the
#     home page counts facilities at build time and is revalidated every 5 min).
#   - JWT_SECRET, email, Stripe, Cloudinary secret, UploadThing token and
#     SENTRY_DSN are runtime environment variables only (docker-compose env_file).
# Public values (NEXT_PUBLIC_*) are inlined into the browser bundle by
# `next build`, so they MUST be passed as build arguments.

FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY prisma ./prisma
COPY prisma.config.ts ./
# `prisma generate` (postinstall) reads prisma.config.ts, which needs a
# DATABASE_URL value; it does not connect. Placeholder only.
RUN DATABASE_URL="postgresql://user:PASSWORD@localhost:5432/placeholder" npm ci

FROM deps AS builder
COPY . .

ARG NEXT_PUBLIC_APP_URL
ARG NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME
ARG NEXT_PUBLIC_CLOUDINARY_API_KEY
ARG NEXT_PUBLIC_GA_MEASUREMENT_ID
ARG NEXT_PUBLIC_NOTION_KB_URL
ARG NEXT_PUBLIC_SENTRY_DSN
ENV NEXT_PUBLIC_APP_URL=${NEXT_PUBLIC_APP_URL} \
    NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME=${NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME} \
    NEXT_PUBLIC_CLOUDINARY_API_KEY=${NEXT_PUBLIC_CLOUDINARY_API_KEY} \
    NEXT_PUBLIC_GA_MEASUREMENT_ID=${NEXT_PUBLIC_GA_MEASUREMENT_ID} \
    NEXT_PUBLIC_NOTION_KB_URL=${NEXT_PUBLIC_NOTION_KB_URL} \
    NEXT_PUBLIC_SENTRY_DSN=${NEXT_PUBLIC_SENTRY_DSN} \
    NEXT_TELEMETRY_DISABLED=1

# src/lib/jwt.ts refuses to load without JWT_SECRET; nothing is signed at
# build time, so a placeholder is used here and the real value at runtime.
RUN --mount=type=secret,id=database_url,required=true \
    DATABASE_URL="$(cat /run/secrets/database_url)" \
    JWT_SECRET="replace-at-runtime-build-placeholder" \
    npm run build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000

RUN addgroup -S app && adduser -S app -G app

COPY --from=builder --chown=app:app /app/.next ./.next
COPY --from=builder --chown=app:app /app/public ./public
COPY --from=builder --chown=app:app /app/node_modules ./node_modules
COPY --from=builder --chown=app:app /app/package.json /app/package-lock.json ./
# Needed by `npx prisma migrate deploy` (run as a one-off, docs/DEPLOY.md).
COPY --from=builder --chown=app:app /app/prisma ./prisma
COPY --from=builder --chown=app:app /app/prisma.config.ts ./prisma.config.ts
# Needed by `npx tsx scripts/retention-cleanup.ts` (run as a one-off, docs/DEPLOY.md 9.2).
COPY --from=builder --chown=app:app /app/scripts ./scripts
COPY --from=builder --chown=app:app /app/src ./src
COPY --from=builder --chown=app:app /app/tsconfig.json ./tsconfig.json

USER app
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:3000/api/health || exit 1

CMD ["npm", "start"]
