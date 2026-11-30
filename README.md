# portl

One login shared by NexusPay and Blndr, and one front door for every request.
The design is in [docs/system-guide.html](docs/system-guide.html).

## Develop

```sh
bun install
cp .env.example .env
# set BETTER_AUTH_SECRET in .env
docker compose up -d --wait redis postgres
bun run identity:migrate
bun run identity:dev   # :3001
bun run stub:dev       # :3002, in another terminal
bun run gateway:dev    # :3000, in another terminal
bun lint && bun typecheck && bun run test
```

Local Postgres listens on port 5433 and Redis on 6379. The tests create and drop their own databases, and
write short-lived Redis keys under `portl:test:`; set `TEST_DATABASE_URL` or `TEST_REDIS_URL` to use other
servers.

## The whole stack in Compose

Caddy, two gateways, identity (capped at one CPU), Redis, and locally Postgres and the stub. Needs
`BETTER_AUTH_SECRET` in `.env` and ports 80 and 443 free.

```sh
docker compose up -d --build
docker compose run --rm identity bun src/migrate.ts
curl -k https://localhost/.well-known/jwks.json   # Caddy's certificate for localhost is self-signed
```

`compose.override.yaml` points this local stack at the local Postgres and stub, whatever `.env` says. On a
server, leave it out: `docker compose -f compose.yaml up -d --build`.

## Gateway

The one front door. Clients talk to it only.

| Path                     | Needs                                 | Goes to                        |
| ------------------------ | ------------------------------------- | ------------------------------ |
| `/auth/*`                | whatever identity asks for            | identity, path unchanged       |
| `/.well-known/jwks.json` | nothing                               | identity                       |
| `/pay/*`                 | access token with `nexuspay` in `aud` | `NEXUSPAY_URL`, prefix removed |
| `/blndr/*`               | access token with `blndr` in `aud`    | `BLNDR_URL`, prefix removed    |

A bad or missing token is 401, a token for another product 403. Every response carries `X-Request-Id`,
which is also in the gateway's log line.

A product receives `X-User-Id`, `X-Email-Verified`, `X-Request-Id` and `X-Access-Token` (the access token,
without `Bearer`), set by the gateway, and never `Authorization` or cookies from the client. `Set-Cookie`
from a product is dropped. Requests to products are SigV4-signed for a Lambda function URL with `AWS_IAM` auth.

Rate limits are counted in Redis, which every gateway shares. Over the limit is 429 with `Retry-After`.

| Requests                                                      | Counted per | Limit a minute |
| ------------------------------------------------------------- | ----------- | -------------- |
| `/auth/sign-in/*`, `/auth/sign-up/*`, `/auth/token`, together | IP          | 10             |
| `/.well-known/jwks.json`                                      | IP          | 60             |
| `/pay/*`                                                      | user id     | 120            |
| `/blndr/*`                                                    | user id     | 120            |

An IPv6 address counts as its /64. If Redis is down, requests are served without limits. `GET /healthz` is
for the load balancer and is not reachable through Caddy.

To add a product: its name in `PRODUCTS` (auth-contract), its prefix in `gateway/src/routes.ts`, and
`<NAME>_URL` in the environment (and in `compose.yaml`).

## Stub product

`packages/stub-product` echoes what a product receives. `bun run stub:dev` serves it locally and rejects
requests that are not correctly signed, as AWS would. `bun run stub:build` writes the Lambda bundle to
`dist/stub/index.mjs` (handler `index.handler`).

## Identity

| Route                                                                   | Does                                          |
| ----------------------------------------------------------------------- | --------------------------------------------- |
| `POST /auth/sign-up/email`                                              | `{ email, password, name }`, starts a session |
| `POST /auth/sign-in/email`                                              | `{ email, password }`, starts another session |
| `POST /auth/open-product`                                               | `{ product }`, adds it to the token's `aud`   |
| `GET /auth/token`                                                       | a 15-minute access token for the session      |
| `POST /auth/sign-out`                                                   | ends this session                             |
| `GET /auth/list-sessions`                                               | the user's sessions                           |
| `POST /auth/revoke-session`, `revoke-other-sessions`, `revoke-sessions` | ends others                                   |
| `GET /.well-known/jwks.json`                                            | the public signing keys                       |

Web clients use the session cookie. Mobile clients send the `token` from sign-up or sign-in as
`Authorization: Bearer <token>`.
