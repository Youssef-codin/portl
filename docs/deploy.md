# Deploying

From nothing to a running gateway: one Oracle server, Tailscale for admin access, a Neon database and a stub
Lambda behind an IAM-authenticated function URL. The design is in [system-guide.html](system-guide.html).

**These steps have not been run against Oracle, Tailscale, Neon or AWS.** The Compose stack and
`infra/smoke.sh` have been run locally and in CI against stand-ins. Console menus and free allowances change:
the figures here were looked up in late November 2026, so check them again. Fix this file as you go.

## Before you start

You need:

- Accounts for Oracle Cloud, Tailscale, Neon and AWS.
- A domain you can add a DNS record to. Below it is `api.example.com`.
- On your laptop: the repo, `bun`, `jq`, `zip`, Tailscale, and the AWS CLI signed in with rights to manage
  IAM and Lambda.
- The code merged to `main`.

Decide, because it is awkward to change later:

- **Regions.** Your Oracle home region cannot be changed. Put Neon and the Lambdas close to it.
- **Where web apps live.** There is no CORS: a browser app must be on the same origin as the API. The
  session cookie is `SameSite=Lax`. Mobile apps are not affected.

Know before real users arrive:

- Emails are not verified and there is no password reset. Nothing sends mail.
- Any signed-in user can open any product, so `aud` is not an approval.
- Every subscribed product receives every user's email and name.
- Sign-in, sign-up and token share **10 requests a minute per IP address**. People behind one office or
  mobile carrier address share that.
- Sign-in and `get-session` responses include the session token, so a web page's scripts can read it.
- There are no dashboards or alerts.

## 1. Oracle: the server

1. Create the account. Pick the home region deliberately.
2. **Networking → Virtual cloud networks → Start VCN Wizard → Create VCN with Internet Connectivity.**
3. **Compute → Instances → Create instance:**
    - Image: Canonical Ubuntu 24.04 (aarch64).
    - Shape: `VM.Standard.A1.Flex`, **2 OCPUs, 12 GB**. That is the whole Always Free Arm allowance.
    - Network: the VCN's public subnet, with a public IPv4 address.
    - Add your SSH public key. Boot volume: the default (about 50 GB).
    - "Out of host capacity" means no free Arm machine is available right now. Try again later or in
      another availability domain.
4. Give it a **reserved** public IP, so the address survives: instance → attached VNIC → IPv4 addresses →
   edit. Set it to no public IP and save, then edit again and choose a reserved one.
5. In the public subnet's **security list**, add ingress rules for TCP **80** and TCP **443** from
   `0.0.0.0/0`. Leave the rule for 22 until step 2 is done.

**Oracle may reclaim an idle Always Free instance:** over 7 days, CPU, network and memory all under 20%
(95th percentile for CPU). This stack at low traffic is likely to qualify. Upgrading the account to Pay As
You Go is widely reported to prevent it, with Always Free resources still free; that is your call, and set a
budget alert if you do.

## 2. Tailscale: admin access

SSH must be reachable only over your tailnet; the only public ports are Caddy's 80 and 443.

1. Install Tailscale on your laptop and sign in.
2. On the server (`ssh ubuntu@<public IP>`):

    ```sh
    sudo apt update && sudo apt upgrade -y
    curl -fsSL https://tailscale.com/install.sh | sh
    sudo tailscale up   # open the URL it prints
    tailscale ip -4
    ```

3. In the Tailscale admin console, **Machines** → the server → **Disable key expiry**. Otherwise the server
   drops off the tailnet when its key expires.
4. **In a second terminal**, check `ssh ubuntu@<tailscale IP>` works. Keep the first session open.
5. Only then delete the security list's ingress rule for port 22.
6. Check from outside: `ssh -o ConnectTimeout=5 ubuntu@<public IP>` must time out.

This is ordinary SSH with your key, carried over Tailscale; Tailscale SSH is not needed. If you ever lose
the tailnet, add the port 22 rule back in Oracle's console for as long as it takes.

## 3. DNS

Add an **A record** for `api.example.com` pointing at the reserved IP. Do it before starting Caddy, which
needs it to get a certificate.

**Do not add an AAAA record.** The Compose network has no IPv6, so as far as we know Caddy would see every
IPv6 client as one Docker address, and they would all share one rate limit. Not tested. Set up IPv6 in
Docker and check the address the gateway counts before adding one.

## 4. Neon: the database

1. Create a project with **Postgres 17**, in the region nearest the server.
2. From **Connect**, copy the connection string with **connection pooling off** (the host has no `-pooler`).
   Identity keeps its own small pool.
3. Replace everything after `?` with `sslmode=verify-full`, which checks the server's certificate:
   `postgresql://<user>:<password>@<host>/<database>?sslmode=verify-full`
4. Set the compute's maximum size to the smallest (0.25 CU).

**Watch the free plan's compute hours.** It is 100 CU-hours a month, which at 0.25 CU is 400 hours, and a
month is about 730. The compute sleeps after 5 idle minutes. By arithmetic, not measurement: an idle stack
wakes it every 15 minutes (the event relay), about 60 CU-hours a month; with steady traffic the gateways
refetch signing keys every 10 minutes and logins add more, and a compute that never sleeps needs about 180.
When the hours run out the database is suspended and **nobody can sign in or get a token**. Look at the usage
page after the first week, and move to a paid plan before it matters.

## 5. AWS: the stub Lambda and two IAM users

On your laptop, in the repo. `AWS_REGION` is the region for this and for the real products: the gateway signs for
one region only.

```sh
export AWS_REGION=eu-central-1
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
```

### The function

```sh
bun install && bun run stub:build
(cd dist/stub && zip stub.zip index.mjs)

aws iam create-role --role-name portl-stub-role --assume-role-policy-document \
    '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
aws iam attach-role-policy --role-name portl-stub-role \
    --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole

# A new role takes a few seconds to be usable: run this again if it says the role cannot be assumed.
aws lambda create-function --function-name portl-stub \
    --runtime nodejs24.x --architectures arm64 --handler index.handler \
    --role "arn:aws:iam::$ACCOUNT:role/portl-stub-role" \
    --zip-file fileb://dist/stub/stub.zip --timeout 10

aws lambda create-function-url-config --function-name portl-stub --auth-type AWS_IAM
```

Note the `FunctionUrl` it prints. **Never use `--auth-type NONE`.** Add no resource-based permissions: the
users below are in the same account, so their own policies are enough.

### The gateway's user and the relay's user

Two users, so that either key can be revoked or rotated without the other, and their use can be told apart.
Both may call the function URL and nothing else. IAM cannot limit by path, so **either key can call a
product as any user**.

```sh
FUNCTION="arn:aws:lambda:$AWS_REGION:$ACCOUNT:function:portl-stub"
cat > /tmp/portl-invoke.json <<JSON
{
    "Version": "2012-10-17",
    "Statement": [
        {
            "Effect": "Allow",
            "Action": "lambda:InvokeFunctionUrl",
            "Resource": ["$FUNCTION"],
            "Condition": { "StringEquals": { "lambda:FunctionUrlAuthType": "AWS_IAM" } }
        },
        {
            "Effect": "Allow",
            "Action": "lambda:InvokeFunction",
            "Resource": ["$FUNCTION"],
            "Condition": { "Bool": { "lambda:InvokedViaFunctionUrl": "true" } }
        }
    ]
}
JSON
for user in portl-gateway portl-relay; do
    aws iam create-user --user-name "$user"
    aws iam put-user-policy --user-name "$user" --policy-name portl-invoke \
        --policy-document file:///tmp/portl-invoke.json
done
```

Both actions are needed. The condition keys come from AWS's documentation; if step 8 gets 403 from the
function, look here first. Create the keys when you are ready to paste them into the server's `.env` (step 6),
since each secret is shown once:

```sh
aws iam create-access-key --user-name portl-gateway   # AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY
aws iam create-access-key --user-name portl-relay     # RELAY_AWS_ACCESS_KEY_ID, RELAY_AWS_SECRET_ACCESS_KEY
```

Do not save the output to a file. Also create an **AWS Budgets** alert: every request that passes the gateway
invokes a Lambda.

Check that the URL refuses an unsigned request: `curl -i <FunctionUrl>` must answer 403.

## 6. The server: Docker, the code and `.env`

On the server, over Tailscale. Install Docker Engine from Docker's repository
([their instructions](https://docs.docker.com/engine/install/ubuntu/)):

```sh
sudo apt update && sudo apt install -y ca-certificates curl git
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
sudo tee /etc/apt/sources.list.d/docker.sources <<SOURCES
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: $(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}")
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
SOURCES
sudo apt update
sudo apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo usermod -aG docker "$USER"   # this is root access; then log out and in again
```

Docker's published ports bypass the server's own firewall rules (`ufw`, and Oracle's preset `iptables`), so
nothing needs opening there, and **Oracle's security list is what limits the public ports**. Never add a
`ports:` entry to another service.

```sh
git clone https://github.com/Youssef-codin/portl.git && cd portl
cp infra/production.env.example .env && chmod 600 .env
openssl rand -base64 32   # BETTER_AUTH_SECRET
nano .env
```

| Variable                                         | Value                                               |
| ------------------------------------------------ | --------------------------------------------------- |
| `API_DOMAIN`                                     | `api.example.com`                                   |
| `BETTER_AUTH_URL`                                | `https://api.example.com/auth`, with no final `/`   |
| `DATABASE_URL`                                   | from step 4                                         |
| `BETTER_AUTH_SECRET`                             | the value just generated; keep a copy elsewhere     |
| `AWS_REGION`                                     | the function's region                               |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`     | `portl-gateway`'s key                               |
| `RELAY_AWS_ACCESS_KEY_ID`, `..._SECRET_...`      | `portl-relay`'s key                                 |
| `TOPR_URL`, `BLNDR_URL`                      | both the stub's `FunctionUrl` until products exist  |
| `TOPR_EVENTS_URL`, `BLNDR_EVENTS_URL`        | for now `<FunctionUrl without final />/_portl/events` |
| `TRUSTED_ORIGINS`, `GOOGLE_*`                    | empty unless needed (step 10)                       |

Setting the events URLs to the stub tests the relay. **Read step 9 before any real product subscribes.**

## 7. Start it

The `COMPOSE_FILE=compose.yaml` line in `.env` matters: without it `compose.override.yaml` applies, which
points the stack at a local database and stub with made-up keys. `docker compose config --services` must list
no `postgres` and no `stub`.

```sh
docker compose build
docker compose run --rm identity bun src/migrate.ts   # creates the tables; safe to repeat
docker compose up -d
docker compose ps
docker compose logs -f   # Ctrl+C to stop following
```

The `-f compose.yaml` that [key-rotation.md](key-rotation.md) spells out does the same as that line. Expect identity to say `events go to: topr, blndr`, and Caddy to
report that it obtained a certificate. Containers restart by themselves after a reboot.

## 8. Check it

From your laptop:

```sh
infra/smoke.sh https://api.example.com
```

It creates a user, calls the stub through the gateway with awkward paths and queries, and checks that a
client cannot set `X-User-Id` or reach the event path. The signature has only ever been checked by a local
stand-in, so **a 403 from the signed requests** means either IAM (step 5) or how the request was signed;
`docker compose logs` on the server shows the status the gateway got.

Then check by hand:

- [ ] Events landed. In Neon's SQL editor, `select subscriber, "sentAt", attempts, "lastError" from
      outbox_delivery;` shows `sentAt` set. This also proves the relay's key works.
- [ ] Rate limits see real addresses. Run this from your laptop; some answers must be 429. Then, within the
      same minute, load the URL from another network (a phone off Wi-Fi): it must still answer.
      `for i in $(seq 1 70); do curl -s -o /dev/null -w '%{http_code}\n' -H "X-Forwarded-For: 10.0.0.$i" https://api.example.com/.well-known/jwks.json; done | sort | uniq -c`
- [ ] Both gateways serve: `docker compose logs gateway-1 gateway-2` shows requests in each.
- [ ] No secrets in logs, so this prints `0`:
      `docker compose logs | grep -cE 'eyJ|AKIA|postgres(ql)?://'`
- [ ] From outside, only 80 and 443 answer: `nmap -Pn -p 22,80,443,3000,3001,6379 <public IP>`.
- [ ] After `sudo reboot`, everything comes back.

Then update [product-contract.md](product-contract.md): check its statements about Lambda (permissions,
lower-case header names, `cookies`, base64 bodies) against what you saw, and remove the "nothing here has
been run against a real Lambda function URL" note.

## 9. Remove test data, then connect real products

**An event the stub accepted counts as delivered to that product, for good.** Before a real product takes
over a name, remove the test users and that name's delivery records. In Neon's SQL editor:

```sql
delete from "user" where email like 'smoke-%@example.com';
delete from outbox where email like 'smoke-%@example.com';
-- One per product being connected, so that it is sent every real user's events again.
delete from outbox_delivery where subscriber = 'blndr';
```

Order matters:

1. Empty that product's `<NAME>_EVENTS_URL` in `.env` and `docker compose up -d identity`, so nothing more
   goes to the stub.
2. Run the SQL.
3. Give the product team [product-contract.md](product-contract.md) and the ARNs of both IAM users
   (`aws iam get-user --user-name portl-gateway --query User.Arn`, and `portl-relay`).
4. Add the product's function ARN to both users' `portl-invoke` policy. A function in **another AWS
   account** also needs the `add-permission` commands in the contract, run by its owner.
5. Set `<NAME>_URL` and, once it stores events, `<NAME>_EVENTS_URL`. Then
   `docker compose up -d gateway-1`, `gateway-2` and `identity`.

Until a product takes events, leave its events URL empty: events wait in the outbox and are all sent when it
is set.

## 10. Optional: web apps and Google login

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
- Unsent events: `select * from outbox_delivery where "sentAt" is null;`, and
  `select "eventId", type from outbox where "fannedOutAt" is null;` for those the relay has not picked up.
  Nothing alerts on them, and sent events, with names and emails, are never cleaned up.
- Neon's compute hours (step 4), the AWS bill, and the disk (`df -h`; `docker image prune` after updates).
- Security updates: `sudo apt update && sudo apt upgrade`. Newer base images:
  `docker compose build --pull && docker compose pull`, then update as above.

**Backups:** the data is in Neon; check how far back your plan can restore. `.env` is only on the server:
keep `BETTER_AUTH_SECRET` (and `BETTER_AUTH_SECRETS`) somewhere safe, because the stored signing keys cannot
be read without it.

**Rotating keys:** [key-rotation.md](key-rotation.md).
