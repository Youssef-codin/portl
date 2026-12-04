# portl

One login shared by topr and Blndr, and one front door for every request.
The design is in [docs/system-guide.html](docs/system-guide.html).
Teams building a product start at [docs/product-contract.md](docs/product-contract.md).
Setting up a server is in [docs/deploy.md](docs/deploy.md).

## Develop

```sh
bun install
cp .env.example .env
# set BETTER_AUTH_SECRET in .env
docker compose up -d --wait redis postgres redpanda
docker compose run --rm redpanda-setup   # broker users, topic and ACLs; safe to repeat
bun run identity:migrate   # again after pulling: it is safe to repeat
bun run identity:dev   # :3001
bun run stub:dev       # :3002, in another terminal
bun run gateway:dev    # :3000, in another terminal
bun lint && bun typecheck && bun run test
```

Local Postgres listens on port 5433, Redis on 6379 and Redpanda on 19092. The tests create and drop their
own databases and `portl.test.*` topics, and write short-lived Redis keys under `portl:test:`; set
`TEST_DATABASE_URL`, `TEST_REDIS_URL` or `TEST_KAFKA_BROKERS` to use other servers.

`bun typecheck` also checks `sst.config.ts`. The first run downloads SST's providers into `.sst/`, which
takes a minute; it needs no cloud account. Set `SST_TELEMETRY_DISABLED=1` to keep SST from reporting usage.
Deploying is in [docs/deploy.md](docs/deploy.md).

## The whole stack in Compose

Caddy, two gateways, identity (capped at one CPU), Redis, and locally Postgres and the stub. Needs
`BETTER_AUTH_SECRET` in `.env` and ports 80 and 443 free.

```sh
docker compose build
docker compose run --rm identity bun src/migrate.ts
docker compose run --rm redpanda-setup
docker compose up -d
curl -k https://localhost/.well-known/jwks.json   # Caddy's certificate for localhost is self-signed
```

`compose.override.yaml` points this local stack at the local Postgres and stub, whatever `.env` says. On a
server, leave it out: `docker compose -f compose.yaml up -d --build` (all the steps are in
[docs/deploy.md](docs/deploy.md)). `infra/smoke.sh https://localhost` checks a running stack; locally, prefix
it with `CURL_INSECURE=1`.

## Gateway

The one front door. Clients talk to it only.

| Path                     | Needs                              | Goes to                     |
| ------------------------ | ---------------------------------- | --------------------------- |
| `/auth/*`                | whatever identity asks for         | identity, path unchanged    |
| `/.well-known/jwks.json` | nothing                            | identity                    |
| `/pay/*`                 | access token with `topr` in `aud`  | `TOPR_URL`, prefix removed  |
| `/blndr/*`               | access token with `blndr` in `aud` | `BLNDR_URL`, prefix removed |

A bad or missing token is 401, a token for another product 403. Every response carries `X-Request-Id`,
which is also in the gateway's log line.

A product receives `X-User-Id`, `X-Email-Verified` and `X-Request-Id`, set by the gateway, and never the
access token or cookies. `Set-Cookie` from a product is dropped. Requests to products are SigV4-signed for
a Lambda function URL with `AWS_IAM` auth.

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
| `POST /auth/sign-in/social`                                             | [Google login](#google-login), when on        |
| `GET /auth/callback/google`                                             | where Google sends the browser back           |
| `POST /auth/link-social`                                                | adds Google to the signed-in account          |

Identity deletes expired sessions when it starts and then nightly at 03:00 UTC.

Only web apps are supported. The session is the `httpOnly` cookie set at sign-up or sign-in. The `token`
in those responses is not accepted on its own.

Rotating the signing keys, `BETTER_AUTH_SECRET` and the AWS keys is in
[docs/key-rotation.md](docs/key-rotation.md).

### Google login

Off unless `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are both set. It has only been tested against a
stand-in for Google.

In Google's console, create an OAuth client of type "Web application" with the redirect URI
`<BETTER_AUTH_URL>/callback/google`. If ID tokens are issued to other client ids, list those too,
comma-separated, after the web one.

- **Redirect:** `POST /auth/sign-in/social` with `{ "provider": "google", "callbackURL": "..." }` and send the
  browser to the `url` in the response. Google returns it to identity, which sets the session cookie and
  redirects to `callbackURL` (which must be on the API's origin or in `TRUSTED_ORIGINS`).
- **ID token:** sign in with Google's library on the page, then `POST /auth/sign-in/social` with
  `{ "provider": "google", "idToken": { "token": "..." } }`. The response sets the session cookie.

A Google sign-in **does not join** an existing password account with the same email, because nobody has
proved that the password account's owner holds the address. It fails with `account_not_linked` (redirect) or
401 (ID token). The user signs in with the password and adds Google with `POST /auth/link-social`, which takes the
same body as above. Google's own tokens are not stored.

## Events

Database triggers write a `user.created` or `user.updated` row to `outbox` in the same transaction as the
change to the user. `user.updated` means the email or name changed; `username` in the event is the name.

A relay inside identity publishes each event to the Redpanda topic `identity.user-events`, keyed by user
id, with `UserEvent` from `auth-contract` as JSON:

```json
{
    "eventId": "evt_3f0c9a1e5b7d4c2a8e6f1d0b9a8c7e6f",
    "type": "user.created",
    "userId": "usr_8f3k2",
    "email": "sara@example.com",
    "username": "sara",
    "occurredAt": "2026-11-28T20:31:00.000000Z"
}
```

- An event is sent once Redpanda acknowledges it. Until then it is retried after 5 s, doubling to at most
  15 minutes. A user's later events wait for it, so one user's events stay in order.
- Delivery is at least once: a product must skip an `eventId` it has handled.
- Sent rows are deleted after 7 days, as long as the topic keeps them, so either can be used to replay.

Products are Lambdas, so they don't connect to Redpanda themselves. Each has an event source mapping for
self-managed Kafka: AWS reads the topic as the product's own consumer group, named after it, with its own
broker user that may read the topic and nothing else, and invokes the Lambda with batches. Only `identity`
may write to the topic. `createEventsHandler` in `stub-product` handles those batches; locally, where there
is no AWS, `consumeUserEvents` reads the topic and calls it the same way.
To add a product: `REDPANDA_<NAME>_PASSWORD` in `.env`, its name in `infra/redpanda/setup.sh`, then run
`redpanda-setup` again.

What has not been published yet:

```sql
select "eventId", type, "userId", attempts, "nextAttemptAt", "lastError" from outbox where "sentAt" is null;
```

The relay looks for events when identity creates or updates a user, when a retry is due, and otherwise
every 15 minutes, which is how long a change made directly in the database can wait.
