# syntax=docker/dockerfile:1

FROM node:22-slim AS base
# Same pnpm version as "packageManager" in package.json.
RUN npm install -g pnpm@10.34.5
WORKDIR /app

# Install all dependencies and compile TypeScript.
FROM base AS build
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build

# Production dependencies only.
FROM base AS deps
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod

FROM node:22-slim
# PORT serves POST /alexa, GET /healthz and the wallet pages under /w.
# DATA_DIR holds the Alexa-to-Telegram links and the connected wallet addresses; mount a volume there.
ENV NODE_ENV=production PORT=3000 DATA_DIR=/data
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# The wallet connect and sign pages: static files, served as they are (no build step).
COPY web ./web
COPY package.json ./
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 3000
# Keys come from the environment (docker compose env_file). Nothing secret is baked into the image.
CMD ["node", "dist/index.js"]
