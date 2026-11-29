# portl

One login shared by NexusPay and Blndr, and one front door for every request.
The design is in [docs/system-guide.html](docs/system-guide.html).

## Develop

```sh
bun install
cp .env.example .env
# set BETTER_AUTH_SECRET in .env
docker compose up -d redis postgres
bun run identity:migrate
bun run identity:dev
bun lint && bun typecheck && bun run test
```

Local Postgres listens on port 5433. The tests create and drop their own databases on it; set
`TEST_DATABASE_URL` to use another server.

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
