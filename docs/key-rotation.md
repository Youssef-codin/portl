# Key rotation

Five secrets can be rotated. Commands are for the server; locally, `bun run identity:keys <command>` replaces
the `docker compose ... keys-cli.ts` form.

| Secret                 | Held by                                         | When                        |
| ---------------------- | ----------------------------------------------- | --------------------------- |
| Token signing key      | identity's database (`jwks`), encrypted         | On a schedule, or if leaked |
| `BETTER_AUTH_SECRET`   | identity's environment                          | If leaked, or by policy     |
| AWS access key         | the gateways' environment                       | On a schedule, or if leaked |
| Google client secret   | identity's environment                          | If leaked, or by policy     |
| Redpanda user password | the server's `.env`, and the user's own service | If leaked, or by policy     |

For short:

```sh
keys() { docker compose -f compose.yaml run --rm identity bun src/keys-cli.ts "$@"; }
```

## Token signing key

Identity publishes every key in `jwks` at `/.well-known/jwks.json` and signs with the newest active one.
Gateways cache the published keys for 10 minutes. So a new key is published first, signed with once every
gateway can have it, and the old one removed once its tokens have expired. Nobody is signed out and no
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

Whoever has it can sign a token for any user until the gateways forget it.

1. `keys emergency`: signs with a new key and removes every other one.
2. `docker compose -f compose.yaml restart gateway-1 gateway-2`. **Do not skip this**: a running gateway
   keeps trusting its cached keys for up to 10 minutes, and longer if it cannot reach identity.

Every outstanding access token stops working. Apps get a 401, fetch a new token with their session and
retry. Sessions are not affected. Restart one gateway at a time if identity is healthy; a restarted gateway
that cannot reach identity answers 503.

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

If the secret has leaked, use `keys emergency` in step 3 (and restart the gateways).

## AWS access keys

**Not drilled against AWS.** Only the restarts below were tried, locally.

IAM allows two access keys per user, so the old one keeps working while the new one goes out.

1. Create a second access key for the IAM user.
2. Put it in `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` in `.env`.
3. Recreate one container at a time, waiting for each to be up:
   `docker compose -f compose.yaml up -d --no-deps gateway-1`, then `gateway-2`. A request in flight on a
   stopping gateway can fail.
4. Send a request to each product through the gateway.
5. Deactivate the old key. When nothing has broken, and IAM shows it unused, delete it.

If a key has leaked, deactivate it **first**. Whoever has it can call the products as any user. Until step 3
is done, product requests fail.

## Google client secret

Add a second secret to the OAuth client in Google's console, put it in `GOOGLE_CLIENT_SECRET`, run
`docker compose -f compose.yaml up -d identity`, try a web sign-in, then disable the old one. Sessions are
not affected. **Not tried**: there are no real Google credentials yet.

## Redpanda passwords

Each broker user (`identity`, and one per product) has one password. Changing it does not end connections
that have already logged in; only new logins need the new one. Tried locally for `identity`.

1. Set the new `REDPANDA_<USER>_PASSWORD` in `.env`.
2. `docker compose -f compose.yaml run --rm redpanda-setup`, which also resets existing passwords.
3. For `identity`: `docker compose -f compose.yaml up -d identity`. For a product: give its team the new
   password and have them restart their consumer. For `stub`: its event source mapping reads the password
   from Secrets Manager, so in `infra/cloud/events` export the new one as `TF_VAR_redpanda_stub_password`, then
   `terraform plan -out=plan` and `terraform apply plan`.
4. For `identity`, check for unsent events (see the [README](../README.md#events)).

A leaked product password lets its holder read every user event: rotate it at once, then
`docker compose -f compose.yaml restart redpanda` to end every connection, including theirs. Identity and
the products reconnect; events wait in the outbox meanwhile. The admin password is
set on the broker's first start only; change it with `rpk security user update admin` and then in `.env`.
