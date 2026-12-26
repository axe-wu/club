FROM node:26.13.1-bookworm-slim AS build
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs ./
COPY patches/ ./patches/
COPY packages/ ./packages/
COPY apps/hub/ ./apps/hub/
COPY apps/mobile/package.json ./apps/mobile/package.json
COPY apps/mobile/deps/ ./apps/mobile/deps/
COPY apps/web/public/avatars/v1/ ./apps/web/public/avatars/v1/
RUN npx --yes pnpm@12.14.0 --filter @t3tools/hub... install --frozen-lockfile --ignore-scripts

FROM node:26.13.1-bookworm-slim
WORKDIR /src
COPY --from=build /src/node_modules/ ./node_modules/
COPY --from=build /src/packages/ ./packages/
COPY --from=build /src/apps/hub/ ./apps/hub/
COPY --from=build /src/apps/web/public/avatars/v1/ ./apps/web/public/avatars/v1/
USER node
ENV HUB_HOST=0.0.0.0
EXPOSE 4300
CMD ["node", "apps/hub/src/bin.ts"]
