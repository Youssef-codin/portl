# At the root because Heroku builds with the Dockerfile's own directory as the context.
FROM oven/bun:1.4-alpine AS manifests
WORKDIR /app
# Every workspace's manifest, or the frozen lockfile no longer matches.
COPY package.json bun.lock ./
COPY packages/account-web/package.json packages/account-web/
COPY packages/auth-contract/package.json packages/auth-contract/
COPY packages/dyno/package.json packages/dyno/
COPY packages/gateway/package.json packages/gateway/
COPY packages/identity/package.json packages/identity/
COPY packages/stub-product/package.json packages/stub-product/

# The account pages, which identity serves.
FROM manifests AS account-web
RUN bun install --frozen-lockfile --filter @portl/account-web
COPY tsconfig.base.json ./
COPY packages/account-web packages/account-web
RUN bun run --cwd packages/account-web build

# For the local stack only.
FROM manifests AS stub
RUN bun install --frozen-lockfile --production --filter @portl/stub-product
COPY packages/auth-contract packages/auth-contract
COPY packages/stub-product packages/stub-product
USER bun
CMD ["bun", "packages/stub-product/src/server.ts"]

# Last, so that it is what Heroku builds: the gateway and identity, in one dyno.
FROM manifests AS app
RUN bun install --frozen-lockfile --production --filter @portl/gateway --filter @portl/identity
COPY packages/auth-contract packages/auth-contract
COPY packages/dyno packages/dyno
COPY packages/gateway packages/gateway
COPY packages/identity packages/identity
COPY --from=account-web /app/packages/account-web/dist packages/account-web/dist
ENV NODE_ENV=production
USER bun
CMD ["bun", "packages/dyno/src/start.ts"]
