FROM node:20-slim AS builder

WORKDIR /app

RUN npm config set strict-ssl false \
  && npm install -g pnpm@10.27.0 \
  && pnpm config set strict-ssl false

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY integrations/ship-mvp/package.json ./integrations/ship-mvp/
COPY sdk/package.json ./sdk/

RUN pnpm install --frozen-lockfile --ignore-scripts --filter @ship/ship-mvp...

COPY integrations/ship-mvp ./integrations/ship-mvp
COPY sdk ./sdk

ARG VITE_SHIP_BASE_URL=https://ship.demos.kevinferretti.com
ARG VITE_SHIP_API_BASE_URL=/ship
ARG VITE_MVP_REDIRECT_URI=https://ship-mvp.demos.kevinferretti.com/
ENV VITE_SHIP_BASE_URL=$VITE_SHIP_BASE_URL
ENV VITE_SHIP_API_BASE_URL=$VITE_SHIP_API_BASE_URL
ENV VITE_MVP_REDIRECT_URI=$VITE_MVP_REDIRECT_URI

RUN pnpm --filter @ship/ship-mvp build

FROM nginx:1.27-alpine

COPY deploy/ovh/nginx-spa.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/integrations/ship-mvp/dist /usr/share/nginx/html

EXPOSE 80
