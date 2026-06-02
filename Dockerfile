FROM public.ecr.aws/docker/library/node:20-slim AS builder

WORKDIR /app

RUN npm config set strict-ssl false \
  && npm install -g pnpm@10.27.0 \
  && pnpm config set strict-ssl false

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY api/package.json ./api/
COPY shared/package.json ./shared/
COPY sdk/package.json ./sdk/

RUN pnpm install --frozen-lockfile --ignore-scripts --filter @ship/api...

COPY api ./api
COPY shared ./shared
COPY sdk ./sdk

RUN pnpm build:shared && pnpm --filter @ship/api build

FROM public.ecr.aws/docker/library/node:20-slim

WORKDIR /app

ARG SHIP_BUILD_SHA=
ARG SHIP_BUILD_TIME=

RUN npm config set strict-ssl false \
  && npm install -g pnpm@10.27.0 \
  && pnpm config set strict-ssl false

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY api/package.json ./api/
COPY shared/package.json ./shared/
COPY sdk/package.json ./sdk/

RUN pnpm install --frozen-lockfile --prod --ignore-scripts --filter @ship/api... && pnpm store prune

COPY --from=builder /app/shared/dist ./shared/dist
COPY --from=builder /app/sdk/dist ./sdk/dist
COPY --from=builder /app/api/dist ./api/dist

EXPOSE 80

ENV NODE_ENV=production
ENV VITE_APP_ENV=production
ENV PORT=80
ENV SHIP_BUILD_SHA=$SHIP_BUILD_SHA
ENV SHIP_BUILD_TIME=$SHIP_BUILD_TIME

WORKDIR /app/api
CMD ["sh", "-c", "node dist/db/migrate.js && node dist/index.js"]
