# Key rotation

Four kinds of secret can be rotated. Commands are for the server; locally, `bun run identity:keys <command>` replaces
the `docker compose ... keys-cli.ts` form.

| Secret                 | Held by                                         | When                        |
| ---------------------- | ----------------------------------------------- | --------------------------- |
| Token signing key      | identity's database (`jwks`), encrypted         | On a schedule, or if leaked |
| `BETTER_AUTH_SECRET`   | identity's environment                          | If leaked, or by policy     |
| AWS access keys        | the gateway's and identity's environments       | On a schedule, or if leaked |
| Google client secret   | identity's environment                          | If leaked, or by policy     |

For short:

```sh
keys() { docker compose -f compose.yaml run --rm identity bun src/keys-cli.ts "$@"; }
```

## Token signing key

Identity publishes every key in `jwks` at `/.well-known/jwks.json` and signs with the newest active one.
The gateway caches the published keys for 10 minutes. So a new key is published first, signed with once the
gateway must have it, and the old one removed once its tokens have expired. Nobody is signed out and no
request fails.

1. `keys stage`: publishes a new key. Nothing is signed with it.
2. Wait **11 minutes**. Nothing enforces this one. Activating early can get new tokens rejected (401) for up
   to 30 s, by a gateway that has just fetched the old set.
3. `keys activate`: new tokens are signed with the new key.
4. Wait **16 minutes**.
5. `keys retire`: removes the old key. It refuses if run too early.

`keys status` shows each key, its state and which secret encrypts it. A gateway forgets a removed key at its
next refresh, within about 10 minutes.

### If the signing key has leaked

Whoever has it can sign a token for any user until the gateway forgets it.

1. `keys emergency`: signs with a new key and removes every other one.
2. `docker compose -f compose.yaml restart gateway`. **Do not skip this**: a running gateway
   keeps trusting its cached keys for up to 10 minutes, and longer if it cannot reach identity.

Every outstanding access token stops working. Apps get a 401, fetch a new token with their session and
retry. Sessions are not affected. Check that identity is healthy first: a restarted gateway that cannot
reach it answers 503.

If it leaked through the database together with `BETTER_AUTH_SECRET`, rotate the secret first (below), and
treat sessions as leaked too: `delete from session;` signs everyone out.

## `BETTER_AUTH_SECRET`

It encrypts the stored signing keys and signs cookies. **Never just replace it**: identity could no longer
read the signing keys, and would issue no tokens.

Effect of rotating it: **users are signed out** (their cookie is signed with the old secret). Product
requests with a current access token are not interrupted; identity restarts, so `/auth` is briefly down.

1. Generate a new value: `openssl rand -base64 32`.
2. Add `BETTER_AUTH_SECRETS=1:<new>` to `.env`. **Leave `BETTER_AUTH_SECRET` as it is.** Then
   `docker compose -f compose.yaml up -d identity`.
3. Rotate the signing key (above), so that the stored key is encrypted with the new secret.
4. Check that `keys status` shows `secret version 1` for **every** key.
5. Set `BETTER_AUTH_SECRET=<new>` as well, keep `BETTER_AUTH_SECRETS`, and
   `docker compose -f compose.yaml up -d identity`.

The next time, add the next version in front, `BETTER_AUTH_SECRETS=2:<newer>,1:<new>`, rotate the signing
key, and once `keys status` shows only version 2, drop `1:<new>`. `BETTER_AUTH_SECRET` is not read for
anything stored after the first rotation, but must stay set.

If the secret has leaked, use `keys emergency` in step 3 (and restart the gateway).

## AWS access keys

**Not drilled against AWS.** Only the restarts below were tried, locally.

There are two, for two IAM users: `portl-gateway` (`AWS_*`) and `portl-identity` (`EVENTS_AWS_*`). These steps
are for the gateway's. For identity's, set `EVENTS_AWS_ACCESS_KEY_ID` and `EVENTS_AWS_SECRET_ACCESS_KEY`, recreate
`identity` instead, and in step 4 check for unsent events (see the [README](../README.md#events)): they wait in
the outbox while the key is wrong. Whoever has identity's key can publish false user events, but not call a product.

IAM allows two access keys per user, so the old one keeps working while the new one goes out.

1. Create a second access key for the IAM user.
2. Put it in `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` in `.env`.
3. Recreate the gateway: `docker compose -f compose.yaml up -d --no-deps gateway`. A request in flight on
   the stopping one can fail; Caddy holds new ones for a few seconds.
4. Send a request to each product through the gateway.
5. Deactivate the old key. When nothing has broken, and IAM shows it unused, delete it.

If the gateway's key has leaked, deactivate it **first**. Whoever has it can call the products as any user. Until step 3
is done, product requests fail.

## Google client secret

Add a second secret to the OAuth client in Google's console, put it in `GOOGLE_CLIENT_SECRET`, run
`docker compose -f compose.yaml up -d identity`, try a web sign-in, then disable the old one. Sessions are
not affected. **Not tried**: there are no real Google credentials yet.
