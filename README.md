<p align="center">
  <img src="docs/assets/banner.svg" alt="portl: one login and one front door for topr and Blndr" width="100%">
</p>

<p align="center">
  <a href="https://github.com/Youssef-codin/portl/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/Youssef-codin/portl/ci.yml?branch=main&style=flat-square&label=CI"></a>
  <img alt="Bun" src="https://img.shields.io/badge/Bun-0B1A2A?style=flat-square&logo=bun&logoColor=white">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white">
  <img alt="Hono" src="https://img.shields.io/badge/Hono-E36002?style=flat-square&logo=hono&logoColor=white">
  <img alt="Better Auth" src="https://img.shields.io/badge/Better%20Auth-0B1A2A?style=flat-square&logo=betterauth&logoColor=white">
  <img alt="React" src="https://img.shields.io/badge/React-087EA4?style=flat-square&logo=react&logoColor=white">
  <img alt="Postgres" src="https://img.shields.io/badge/Postgres-4169E1?style=flat-square&logo=postgresql&logoColor=white">
  <img alt="AWS Lambda" src="https://img.shields.io/badge/AWS%20Lambda-C2570C?style=flat-square">
  <img alt="Terraform" src="https://img.shields.io/badge/Terraform-844FBA?style=flat-square&logo=terraform&logoColor=white">
  <img alt="Heroku" src="https://img.shields.io/badge/Heroku-430098?style=flat-square">
  <img alt="Biome" src="https://img.shields.io/badge/Biome-2563EB?style=flat-square&logo=biome&logoColor=white">
</p>

<p align="center">
  <a href="https://topr.portl.software"><strong>Try it through topr</strong></a> ·
  <a href="#develop">Develop</a> ·
  <a href="#gateway">Gateway</a> ·
  <a href="#identity">Identity</a> ·
  <a href="#account-pages">Account pages</a> ·
  <a href="#events">Events</a>
</p>

# portl

One login shared by topr and Blndr, and one front door for every request.

- **One front door.** The gateway checks every token, limits rates, and signs each request it passes to a product.
- **One login.** Identity owns the accounts, sessions and signing keys. Products never see a password, token or cookie.
- **Events that aren't lost.** Every new or changed user is written to an outbox, then published to each product's queue.

| Read                                         | For                                   |
| -------------------------------------------- | ------------------------------------- |
| [System guide](docs/system-guide.html)       | the design, and why it is this way    |
| [Product contract](docs/product-contract.md) | teams building a product behind portl |
| [Deploy](docs/deploy.md)                     | putting it on Heroku                  |
| [Cloud resources](infra/cloud/)              | Neon and AWS, in Terraform            |
| [Key rotation](docs/key-rotation.md)         | replacing signing keys and secrets    |

## Stack

| Part                | Uses                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------ |
| Runtime, packages   | Bun, as one monorepo                                                                       |
| Language            | TypeScript                                                                                 |
| Gateway             | Hono, with `jose` for tokens, `rate-limiter-flexible` for limits and Smithy's SigV4 signer |
| Identity            | Hono, Better Auth, Kysely, Zod                                                             |
| portl's pages       | React, Vite, TanStack Router, TanStack Form with Zod, plain CSS, self-hosted Geist fonts   |
| Database            | Postgres on Neon                                                                           |
| Events              | SNS FIFO to one SQS FIFO queue per product                                                 |
| Hosting             | One Heroku Basic dyno, from a Docker image. The products are AWS Lambdas.                  |
| Infrastructure      | Terraform for Neon and AWS. The Heroku app is made by hand.                                |
| Tests, lint, format | `bun test`, Testing Library with happy-dom, Biome                                          |
| CI                  | GitHub Actions                                                                             |

## Develop

```sh
bun install
cp .env.example .env
# set BETTER_AUTH_SECRET in .env
docker compose up -d --wait postgres
bun run identity:migrate   # again after pulling: it is safe to repeat
bun run identity:dev   # :3001
bun run stub:dev       # :3002, and :3003 for events, in another terminal
bun run gateway:dev    # :3000, in another terminal
bun lint && bun typecheck && bun run test
```

Local Postgres listens on port 5433. The tests create and drop their own databases; set `TEST_DATABASE_URL`
to use another server.

## The whole stack in Compose

The image that Heroku runs, with the gateway and identity in one container (`packages/dyno` starts both) and a Basic
dyno's 512 MB, plus Postgres and the stub. Needs `BETTER_AUTH_SECRET` in `.env` and port 3000 free.

```sh
docker compose build
docker compose run --rm app bun packages/identity/src/migrate.ts
docker compose up -d
infra/smoke.sh http://localhost:3000
```

## Gateway

The one front door. Clients talk to it only.

| Path                     | Needs                              | Goes to                     |
| ------------------------ | ---------------------------------- | --------------------------- |
| `/auth/*`                | whatever identity asks for         | identity, path unchanged    |
| `/account/*`             | nothing                            | identity, path unchanged    |
| `/.well-known/jwks.json` | nothing                            | identity                    |
| `/pay/*`                 | access token with `topr` in `aud`  | `TOPR_URL`, prefix removed  |
| `/blndr/*`               | access token with `blndr` in `aud` | `BLNDR_URL`, prefix removed |

A bad or missing token is 401, a token for another product 403. Every response carries `X-Request-Id`,
which is also in the gateway's log line.

A product receives `X-User-Id`, `X-Email-Verified` and `X-Request-Id`, set by the gateway, and never the
access token or cookies. `Set-Cookie` from a product is dropped. Requests to products are SigV4-signed for
a Lambda function URL with `AWS_IAM` auth.

Rate limits are counted in the gateway's memory. Over the limit is 429 with `Retry-After`. Run only one
gateway: each would keep its own counts, and two would double every limit. A restart resets the counts.

| Requests                                                      | Counted per | Limit a minute |
| ------------------------------------------------------------- | ----------- | -------------- |
| `/auth/sign-in/*`, `/auth/sign-up/*`, `/auth/token`, together | IP          | 10             |
| `/account/*` page loads, not their assets                     | IP          | 60             |
| `/.well-known/jwks.json`                                      | IP          | 60             |
| `/pay/*`                                                      | user id     | 120            |
| `/blndr/*`                                                    | user id     | 120            |

An IPv6 address counts as its /64.

To add a product: its name in `PRODUCTS` (auth-contract), its prefix in `gateway/src/routes.ts`, and
`<NAME>_URL` in the environment, in `packages/dyno/src/env.ts` and in `compose.yaml`.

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

## Account pages

portl's own frontend: sign-in, sign-up and sign-out, in `packages/account-web`. It is a React app rendered in the
browser, not on the server. The Docker build turns it into static files, and identity serves them under
`/account/*`. There is no separate frontend host: `git push heroku main` deploys the pages with the API. The
products' web apps are hosted by their own teams.

```sh
bun run web:dev     # :5173/account/, with identity running
bun run web:build   # writes dist/, which identity serves
```

### The demo account

`/account/sign-in?product=topr&return_to=…&demo=1` fills in topr's demo account, `rich@example.com`, whose password is
public (`packages/account-web/src/demo.ts`). Visitors share it, so identity lets its sessions sign in and out, open
products and get tokens, and nothing else (`packages/identity/src/demo.ts`).

## Events

Database triggers write a `user.created` or `user.updated` row to `outbox` in the same transaction as the
change to the user. `user.updated` means the email or name changed; `username` in the event is the name.

A relay inside identity publishes each event to the SNS FIFO topic `identity-user-events.fifo`, grouped by
user id, with `UserEvent` from `auth-contract` as JSON:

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

- An event is sent once SNS acknowledges it. Until then it is retried after 5 s, doubling to at most
  15 minutes. A user's later events wait for it, so one user's events stay in order.
- Delivery is at least once: a product must skip an `eventId` it has handled.
- Sent rows are deleted after 7 days. Until then they can be published again (docs/deploy.md); SNS keeps nothing.

Each product has its own SQS FIFO queue, subscribed to the topic, and an event source mapping that invokes its
Lambda with batches from the queue. Only identity's IAM user may publish to the topic. `createEventsHandler` in
`stub-product` handles those batches. Locally, where there is no AWS, the stub also takes identity's calls to
SNS (`createLocalEvents`) and calls that handler the way AWS would. It keeps events in memory only.

What has not been published yet:

```sql
select "eventId", type, "userId", attempts, "nextAttemptAt", "lastError" from outbox where "sentAt" is null;
```

The relay looks for events when identity creates or updates a user, when a retry is due, and otherwise
every 15 minutes, which is how long a change made directly in the database can wait.
