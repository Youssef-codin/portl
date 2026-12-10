# One recipe for every service: `PACKAGE` names the directory under packages/.
FROM oven/bun:1.4-alpine AS manifests
WORKDIR /app
# Every workspace's manifest, or the frozen lockfile no longer matches.
COPY package.json bun.lock ./
COPY packages/account-web/package.json packages/account-web/
COPY packages/auth-contract/package.json packages/auth-contract/
COPY packages/gateway/package.json packages/gateway/
COPY packages/identity/package.json packages/identity/
COPY packages/stub-product/package.json packages/stub-product/

# The account pages, which identity serves. Only identity's image keeps them, but every image builds
# them: a COPY --from can't depend on PACKAGE.
FROM manifests AS account-web
RUN bun install --frozen-lockfile --filter @portl/account-web
COPY tsconfig.base.json ./
COPY packages/account-web packages/account-web
RUN bun run --cwd packages/account-web build

FROM manifests
ARG PACKAGE
RUN bun install --frozen-lockfile --production --filter "@portl/${PACKAGE}"
COPY packages/auth-contract packages/auth-contract
COPY packages/${PACKAGE} packages/${PACKAGE}
COPY --from=account-web /app/packages/account-web/dist packages/account-web/dist
WORKDIR /app/packages/${PACKAGE}
ENV NODE_ENV=production
USER bun
CMD ["bun", "src/server.ts"]
