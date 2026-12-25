# syntax=docker/dockerfile:1
# The AI gateway image (Milestone 2 task 17; ADR-009: one Dockerfile per
# app). Build from the repository root:
#   docker build -f apps/ai-gateway/Dockerfile -t ivu-local/ai-gateway .
# Only the gateway, @ivu/contracts and @ivu/tsconfig are copied in (see
# Dockerfile.dockerignore); the runtime image holds the built code and the
# production dependencies, runs as the unprivileged `node` user, and gets
# every setting from its environment (never baked in).
# TODO(M1-10): build and scan this image in CI with the API and worker images.

ARG NODE_IMAGE=node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

FROM ${NODE_IMAGE} AS build
WORKDIR /repo
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/tsconfig/package.json packages/tsconfig/
COPY packages/contracts/package.json packages/contracts/
COPY apps/ai-gateway/package.json apps/ai-gateway/
RUN pnpm install --frozen-lockfile --filter "@ivu/ai-gateway..."
COPY packages/tsconfig packages/tsconfig
COPY packages/contracts packages/contracts
COPY apps/ai-gateway apps/ai-gateway
RUN pnpm --filter "@ivu/ai-gateway..." run build \
 && pnpm --filter @ivu/ai-gateway deploy --prod --legacy /out

FROM ${NODE_IMAGE}
WORKDIR /app
COPY --from=build --chown=node:node /out/package.json ./package.json
COPY --from=build --chown=node:node /out/node_modules ./node_modules
COPY --from=build --chown=node:node /out/dist ./dist
USER node
ENV HOST=0.0.0.0 PORT=3300
EXPOSE 3300
HEALTHCHECK --interval=10s --timeout=3s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3300/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "dist/main.js"]
