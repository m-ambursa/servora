# syntax=docker/dockerfile:1.7
# Customer web app and admin console (Next.js standalone server). Build from the repository root:
#   docker build -f infra/docker/next-app.Dockerfile --build-arg APP=web   -t servora-web .
#   docker build -f infra/docker/next-app.Dockerfile --build-arg APP=admin -t servora-admin .
# API_ORIGIN is where the Next server proxies /api/v1 (baked into the routes at build time); in
# the production compose file that is the internal `api` service.

ARG NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH NEXT_TELEMETRY_DISABLED=1
RUN corepack enable
WORKDIR /repo

FROM base AS build
ARG APP
ARG API_ORIGIN=http://api:4000
# NEXT_PUBLIC_* values are inlined into the browser bundle at build time.
ARG NEXT_PUBLIC_WHATSAPP_NUMBER=
RUN test "$APP" = web || test "$APP" = admin || (echo "APP must be web or admin" >&2; exit 1)
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/ui/package.json packages/ui/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY apps/admin/package.json apps/admin/
# Optional `--secret id=extra_ca,src=…`: a CA bundle for builds behind a TLS-inspecting proxy.
RUN --mount=type=cache,id=pnpm,target=/pnpm/store --mount=type=secret,id=extra_ca,required=false \
    if [ -f /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi \
 && pnpm install --frozen-lockfile
COPY packages/shared packages/shared
COPY packages/ui packages/ui
COPY apps/${APP} apps/${APP}
RUN pnpm --filter @servora/shared build \
 && cd apps/${APP} && NEXT_OUTPUT=standalone API_ORIGIN=${API_ORIGIN} \
    NEXT_PUBLIC_WHATSAPP_NUMBER=${NEXT_PUBLIC_WHATSAPP_NUMBER} pnpm exec next build \
 && mkdir -p /out && cp -r .next/standalone/. /out/ \
 && mkdir -p /out/apps/${APP}/.next && cp -r .next/static /out/apps/${APP}/.next/static \
 && if [ -d public ]; then cp -r public /out/apps/${APP}/public; fi

FROM ${NODE_IMAGE} AS runtime
ARG APP
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=3000 APP=${APP}
RUN apt-get update && apt-get install -y --no-install-recommends tini && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build --chown=node:node /out /app
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=15s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/',{redirect:'manual'}).then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["sh", "-c", "exec node apps/${APP}/server.js"]
