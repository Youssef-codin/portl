# Deploying

From nothing to a running gateway: one Oracle server running the gateways, identity and Redpanda,
Tailscale for admin access, a Neon database and a stub Lambda behind an IAM-authenticated function URL. The design is in [system-guide.html](system-guide.html).

The cloud resources are Terraform, in [`infra/cloud/`](../infra/cloud/). `core` creates the Oracle network and
server, its Tailscale key, the Neon project, and on AWS the stub Lambda, the gateway's IAM user and, unless the
account already has one, a budget alert. `events` adds the stub's event source mapping once the server runs. What runs on the server is Compose,
set up by hand.

**These steps have not been run against Oracle, Tailscale, Neon or AWS.** The Compose stack and
`infra/smoke.sh` have been run locally and in CI against stand-ins. Console menus and free allowances change:
the figures here were looked up in late November 2026, so check them again. Fix this file as you go.

## Before you start

You need:

- Accounts for Oracle Cloud, Tailscale, Neon and AWS.
- A domain you can add DNS records to. Below it is `example.com`, with `api.` and `kafka.` names.
- On your laptop: the repo after `bun install`, Terraform 1.10 or later, `jq`, Tailscale, the AWS CLI signed in
  as an admin of the account, and an SSH key pair.
- The code merged to `main`.

Decide, because it is awkward to change later:

- **Regions.** Your Oracle home region cannot be changed. Put Neon and the Lambdas close to it.
- **Where web apps live.** The gateway answers CORS only for each product's registered web origin
  (`TOPR_WEB_ORIGIN` for Topr). The session cookie is `SameSite=Lax`, so a web app must be on the
  gateway's site (`topr.example.com` beside `api.example.com`), not on `*.workers.dev`.

Know before real users arrive:

- Emails are not verified and there is no password reset. Nothing sends mail.
- Any signed-in user can open any product, so `aud` is not an approval.
- Every product that reads events receives every user's email and name.
- Sign-in, sign-up and token share **10 requests a minute per IP address**. People behind one office or
  mobile carrier address share that.
- Sign-in and `get-session` responses include the raw session token. It is not accepted on its own: only the
  signed `httpOnly` cookie is.
- There are no dashboards or alerts.

## 1. Accounts, credentials and Terraform's state

Terraform reads each provider's credentials from your laptop. None of them goes in the repo.

- **AWS:** the CLI's credentials. The region you choose is the Lambdas', and the Neon project goes in the
  matching `aws-` region. The gateway signs for one region only.
- **Oracle:** create the account and pick the home region deliberately; it cannot change. Under your user,
  **API keys → Add API key**, and save the config it shows as `~/.oci/config`. Copy the tenancy OCID for below.
- **Tailscale:** an API access token as `TAILSCALE_API_KEY`. In the tailnet's policy file, let admins own the
  server's tag, which also turns off key expiry for it:

    ```json
    "tagOwners": { "tag:portl": ["autogroup:admin"] }
    ```

- **Neon:** an API key as `NEON_API_KEY`.

Terraform's state goes in an S3 bucket you make once. **The state holds secrets**: the Neon database's
password and the server's tailnet key. Keep the bucket private, as it is by default:

```sh
aws s3api create-bucket --bucket portl-tfstate-<account id> --region <region> \
    --create-bucket-configuration LocationConstraint=<region>   # leave this line out for us-east-1
aws s3api put-bucket-versioning --bucket portl-tfstate-<account id> --versioning-configuration Status=Enabled
```

Then the settings, from the examples beside them. Both files are ignored by git:

```sh
# From the repo's root.
cp infra/cloud/backend.hcl.example infra/cloud/backend.hcl     # the bucket and its region
cp infra/cloud/core/terraform.tfvars.example infra/cloud/core/terraform.tfvars   # region, OCID, SSH key, email
```

## 2. Deploy the cloud side

```sh
# From the repo's root.
bun run stub:build                                  # Terraform zips dist/stub/index.mjs
cd infra/cloud/core
terraform init -backend-config=../backend.hcl
terraform plan -out=plan                            # read it first
terraform apply plan
```

It prints `server_public_ip`, `stub_url` and `gateway_user`.

- **"Out of host capacity"** means no free Arm machine is available right now. If your region has more than
  one availability domain, set `availability_domain = 1` (or 2) in `terraform.tfvars`. Otherwise try again later, with a fresh
  tailnet key so the new server boots within the key's hour; nothing else is changed twice:

    ```sh
    terraform plan -replace=tailscale_tailnet_key.server -out=plan
    terraform apply plan
    ```

- **If the server never joins the tailnet**, its first boot gave up: the apply stopped before the reserved IP
  was attached, or the key had expired. The first boot cannot be run again, so terminate the instance in
  Oracle's console, with its boot volume, then plan and apply as just above. `prevent_destroy` only stops
  Terraform deleting the server; one deleted elsewhere is simply made again.
- **Every plan replaces the tailnet key** once the server has used it. That is expected: the running server
  ignores it.
- The server is `VM.Standard.A1.Flex` with **2 OCPUs and 12 GB**, the whole Always Free Arm allowance, on
  Ubuntu 24.04 with a 50 GB boot volume and a reserved public IP.
- The security list lets in only TCP 80, 443 and 9093. **There is no public SSH.** On first boot the server
  installs Docker and joins your tailnet as `portl` ([`server-init.sh.tftpl`](../infra/cloud/core/server-init.sh.tftpl)); it
  takes a few minutes.
- Terraform ignores later changes to the image and the first-boot script, so an apply never replaces the
  server. The server, its address and the database have `prevent_destroy`: a plan that would delete them fails.

**Oracle may reclaim an idle Always Free instance:** over 7 days, CPU, network and memory all under 20%
(95th percentile for CPU). At low traffic, CPU and network will be under, so memory must not be: Redpanda
is given 3 GB for that, and 20% of 12 GB is 2.4 GB. Check it in step 7. Upgrading the account to Pay As You
Go is widely reported to prevent reclaiming too, but it puts a hold of about $100 on your card.

**Watch Neon's free compute hours.** The project caps its compute at 0.25 CU and lets it sleep after 5 idle minutes.
The plan allows 100 CU-hours a month, which at 0.25 CU is 400 hours, and a month is about 730. By arithmetic,
not measurement: an idle stack wakes it every 15 minutes (the event relay), about 60 CU-hours a month; with
steady traffic the gateways refetch signing keys every 10 minutes and logins add more, and a compute that
never sleeps needs about 180. When the hours run out the database is suspended and **nobody can sign in or
get a token**. Look at the usage page after the first week.

Check that the function URL refuses an unsigned request: `curl -i <stub_url>` must answer 403.

## 3. DNS

Add **A records** for `api.example.com` and `kafka.example.com` pointing at `server_public_ip`. Do it before
starting Caddy, which needs the first to get a certificate. AWS connects to Redpanda by the second, and its
certificate is made for that name.

**Do not add an AAAA record.** The Compose network has no IPv6, so as far as we know Caddy would see every
IPv6 client as one Docker address, and they would all share one rate limit. Not tested. Set up IPv6 in
Docker and check the address the gateway counts before adding one.

## 4. The server: the code and `.env`

Over Tailscale:

```sh
ssh ubuntu@portl
cloud-init status --wait   # done when it says "status: done"
docker version             # log out and in again if this is refused
```

Docker's published ports bypass the server's own firewall rules (`ufw`, and Oracle's preset `iptables`), so
nothing needs opening there, and **Oracle's security list is what limits the public ports**. Never add a
`ports:` entry to another service.

The database's connection string is not in Terraform's outputs, so it stays out of your terminal history. From
Neon's console, project `portl`, **Connect**, copy it with **connection pooling off** (the host has no
`-pooler`), and replace everything after `?` with `sslmode=verify-full`, which checks the server's
certificate.

The gateway's AWS key is made by hand, so its secret never enters Terraform's state. Make it when you are ready to
paste it, since it is shown once, and do not save the output to a file:

```sh
aws iam create-access-key --user-name portl-gateway   # on your laptop
```

On the server:

```sh
git clone https://github.com/Youssef-codin/portl.git && cd portl
cp infra/production.env.example .env && chmod 600 .env
openssl rand -base64 32   # BETTER_AUTH_SECRET
openssl rand -hex 24      # once for each REDPANDA_*_PASSWORD
nano .env
```

| Variable                                     | Value                                              |
| -------------------------------------------- | -------------------------------------------------- |
| `API_DOMAIN`                                 | `api.example.com`                                  |
| `BETTER_AUTH_URL`                            | `https://api.example.com/auth`, with no final `/`  |
| `KAFKA_PUBLIC_HOST`                          | `kafka.example.com`                                |
| `DATABASE_URL`                               | from Neon, as above                                |
| `BETTER_AUTH_SECRET`                         | the value just generated; keep a copy elsewhere    |
| `AWS_REGION`                                 | the region you deployed to                         |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | `portl-gateway`'s key                              |
| `TOPR_URL`, `BLNDR_URL`                      | both `stub_url` until products exist               |
| `REDPANDA_ADMIN_PASSWORD`                    | generated; set before the broker's first start     |
| `REDPANDA_IDENTITY_PASSWORD`                 | generated                                          |
| `REDPANDA_STUB_PASSWORD`                     | generated; also goes to Terraform in step 6        |
| `REDPANDA_TOPR_PASSWORD`, `..._BLNDR_...`    | empty until that product reads events (step 8)     |
| `TRUSTED_ORIGINS`, `GOOGLE_*`                | empty unless needed (step 9)                       |

## 5. Start it

The `COMPOSE_FILE=compose.yaml` line in `.env` matters: without it `compose.override.yaml` applies, which
points the stack at a local database and stub with made-up keys. `docker compose config --services` must list
no `postgres` and no `stub`.

```sh
docker compose build
docker compose run --rm identity bun src/migrate.ts   # creates the tables; safe to repeat
docker compose run --rm redpanda-tls > redpanda-ca.crt   # Redpanda's CA and certificate; safe to repeat
docker compose run --rm redpanda-setup                # broker users, topic and ACLs; safe to repeat
docker compose up -d
docker compose ps
docker compose logs -f   # Ctrl+C to stop following
```

The `-f compose.yaml` that [key-rotation.md](key-rotation.md) spells out does the same as that line. Expect identity to say `publishing user events to redpanda:9092`, and Caddy to
report that it obtained a certificate. Containers restart by themselves after a reboot.

## 6. The stub's events

Once the stack runs, give Terraform what only the server has, in `events`. That adds the stub's event source
mapping, which reads `identity.user-events` as group `stub` over Redpanda's TLS listener:

```sh
# On your laptop, from the repo's root. redpanda-ca.crt is printed by redpanda-tls in step 5; it is public.
scp ubuntu@portl:portl/redpanda-ca.crt .
cd infra/cloud/events
cp terraform.tfvars.example terraform.tfvars        # region, kafka.example.com, the CA's path
read -rs TF_VAR_redpanda_stub_password && export TF_VAR_redpanda_stub_password   # paste REDPANDA_STUB_PASSWORD
terraform init -backend-config=../backend.hcl
terraform plan -out=plan
terraform apply plan
```

Then, in the AWS console, the stub function's trigger should show the mapping as **Enabled** with no
"last processing result" error. An error about SASL or the certificate points at the password or the CA.

## 7. Check it

From your laptop:

```sh
infra/smoke.sh https://api.example.com
```

It creates a user, calls the stub through the gateway with awkward paths and queries, and checks that a
client cannot set `X-User-Id`. The signature has only ever been checked by a local
stand-in, so **a 403 from the signed requests** means either IAM (`gateway_invoke` in `infra/cloud/core/aws.tf`) or how the request was signed;
`docker compose logs` on the server shows the status the gateway got.

Then check by hand:

- [ ] Events were published. In Neon's SQL editor, `select type, "sentAt", attempts, "lastError" from
      outbox;` shows `sentAt` set for the smoke test's user.
- [ ] Rate limits see real addresses. Run this from your laptop; some answers must be 429. Then, within the
      same minute, load the URL from another network (a phone off Wi-Fi): it must still answer.
      `for i in $(seq 1 70); do curl -s -o /dev/null -w '%{http_code}\n' -H "X-Forwarded-For: 10.0.0.$i" https://api.example.com/.well-known/jwks.json; done | sort | uniq -c`
- [ ] Both gateways serve: `docker compose logs gateway-1 gateway-2` shows requests in each.
- [ ] No secrets in logs, so this prints `0`:
      `docker compose logs | grep -cE 'eyJ|AKIA|postgres(ql)?://'`
- [ ] From outside, only 80, 443 and 9093 answer: `nmap -Pn -p 22,80,443,3000,3001,6379,9092,9093,9644,19092 <public IP>`.
- [ ] 9093 refuses plaintext and trusts only Redpanda's CA: `openssl s_client -connect kafka.example.com:9093
      -CAfile redpanda-ca.crt -verify_return_error </dev/null` ends with `Verify return code: 0 (ok)`, and without
      `-CAfile` it does not.
- [ ] The server does not look idle to Oracle: `free -m` on the server shows over 2,400 MB used, and after a
      day the instance's memory graph in Oracle's console (**Metrics**) stays over 20%. If it does not,
      Redpanda has not touched the memory it was given; raise another service's use or upgrade the account.
- [ ] After `sudo reboot`, everything comes back.

Then update [product-contract.md](product-contract.md): check its statements about Lambda (permissions,
lower-case header names, `cookies`, base64 bodies) against what you saw, and remove the "nothing here has
been run against a real Lambda function URL" note.

## 8. Remove test data, then connect real products

Before real users sign up, remove the smoke test's users and their events. In Neon's SQL editor:

```sql
delete from "user" where email like 'smoke-%@example.com';
delete from outbox where email like 'smoke-%@example.com';
```

The topic still has their events for 7 days, and a product's new consumer group would read them. If no real
user has signed up yet, empty it too:

```sh
docker compose exec -e RPK_PASS redpanda rpk topic delete identity.user-events \
    -X user=admin -X sasl.mechanism=SCRAM-SHA-256
docker compose run --rm redpanda-setup
```

(`-e RPK_PASS` passes the admin password from your shell; `read -rs RPK_PASS && export RPK_PASS` first.)

Then, for each product:

1. Give its team [product-contract.md](product-contract.md) and the ARN of the gateway's user
   (`aws iam get-user --user-name portl-gateway --query User.Arn`).
2. Add the product's function ARN to `product_function_arns` in `infra/cloud/core/terraform.tfvars`, then
   `plan` and `apply` in `core`. Do not edit `portl-invoke` in the console: the next apply would undo it. A function in **another AWS
   account** also needs the `add-permission` commands in the contract, run by its owner.
3. Set `<NAME>_URL`, then `docker compose up -d gateway-1` and `gateway-2`.

**For a product that reads events:** set `REDPANDA_<NAME>_PASSWORD`, run
`docker compose run --rm redpanda-setup`, and give the team the password, `kafka.example.com:9093` and
`redpanda-ca.crt` for their event source mapping. The CA certificate is public; its key stays in the
`redpanda_tls` volume.

**The certificate lasts 825 days**, and `redpanda-tls` prints its end date. To renew:

```sh
docker compose run --rm --entrypoint rm redpanda-tls /etc/redpanda/tls/server.crt
docker compose run --rm redpanda-tls > redpanda-ca.crt   # a new certificate from the same CA
docker compose restart redpanda
```
 Products keep
trusting it, since the CA is unchanged.

## 9. Optional: web apps and Google login

- `TRUSTED_ORIGINS`: the origins of web apps that call `/auth` with cookies.
- Google: create an OAuth client of type "Web application" with the redirect URI
  `https://api.example.com/auth/callback/google`, set `GOOGLE_CLIENT_ID` (web first, then native ids,
  comma-separated) and `GOOGLE_CLIENT_SECRET`, then `docker compose up -d identity`. It has only been tested
  against a stand-in; see the [README](../README.md#google-login).

## Running it

**Update** (in `~/portl`). One container at a time; a request in flight on a stopping one can fail, and
`/auth` is briefly down while identity restarts.

```sh
git pull
docker compose build
docker compose run --rm identity bun src/migrate.ts
docker compose run --rm redpanda-setup
docker compose up -d --no-deps identity
docker compose up -d --no-deps gateway-1 && sleep 15
docker compose up -d --no-deps gateway-2
docker compose up -d                       # anything else whose settings changed
```

After a change to `infra/Caddyfile`: `docker compose up -d --force-recreate caddy`.

**Roll back:** `git checkout <the previous commit>`, then the same commands without `git pull` and the
migration. Migrations only add things.

**Watch for:**

- `rate limits are off` in a gateway's log: Redis is down or too slow, and nothing is limited. Redis has no
  password and relies on not being published.
- Unsent events: `select "eventId", type, attempts, "lastError" from outbox where "sentAt" is null;`.
  Nothing alerts on them. Sent ones, with names and emails, are deleted after 7 days.
- A product falling behind: `rpk group describe <product>` in the `redpanda` container (with the admin login
  as above) shows its lag.
- Neon's compute hours (step 2), the AWS bill, and the disk (`df -h`; `docker image prune` after updates).
- Security updates: `sudo apt update && sudo apt upgrade`. Newer base images:
  `docker compose build --pull && docker compose pull`, then update as above.

**Backups:** the data is in Neon; check how far back your plan can restore. Redpanda's is on the server's
disk only: losing it loses events no product has read yet. Identity's last 7 days can be published again,
and products skip the `eventId`s they have handled. Keep identity stopped until the outbox is reset: started
earlier, it publishes the unsent events first, and a user's `user.updated` can then land before their
`user.created`.

```sh
docker compose stop identity
docker compose run --rm redpanda-setup
# In Neon's SQL editor: update outbox set "sentAt" = null, attempts = 0, "nextAttemptAt" = now();
docker compose up -d identity
```

`.env` is only on the server:
keep `BETTER_AUTH_SECRET` (and `BETTER_AUTH_SECRETS`) somewhere safe, because the stored signing keys cannot
be read without it.

**Rotating keys:** [key-rotation.md](key-rotation.md).
