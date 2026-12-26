FROM node:26.13.1-bookworm-slim AS base
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs ./
COPY patches/ ./patches/
COPY packages/ ./packages/
COPY apps/hub/ ./apps/hub/
COPY apps/mobile/package.json ./apps/mobile/package.json
COPY apps/mobile/deps/ ./apps/mobile/deps/

FROM base AS runtime
COPY vite.config.ts tsconfig*.json LICENSE NOTICE ./
COPY scripts/lib/ ./scripts/lib/
COPY scripts/build-headless-runtime.mjs ./scripts/
COPY apps/server/ ./apps/server/
RUN npx --yes pnpm@12.14.0 --filter club-workspace --filter t3... install --frozen-lockfile --ignore-scripts
RUN node scripts/build-headless-runtime.mjs

FROM base AS build
COPY apps/web/public/avatars/v1/ ./apps/web/public/avatars/v1/
RUN npx --yes pnpm@12.14.0 --filter @t3tools/hub... install --frozen-lockfile --ignore-scripts

FROM node:26.13.1-bookworm-slim
WORKDIR /src
COPY --from=build /src/node_modules/ ./node_modules/
COPY --from=build /src/packages/ ./packages/
COPY --from=build /src/apps/hub/ ./apps/hub/
COPY --from=runtime /src/apps/hub/dist/club-server.tar.gz ./apps/hub/dist/club-server.tar.gz
COPY --from=build /src/apps/web/public/avatars/v1/ ./apps/web/public/avatars/v1/
USER node
ENV HUB_HOST=0.0.0.0
EXPOSE 4300
CMD ["node", "apps/hub/src/bin.ts"]
