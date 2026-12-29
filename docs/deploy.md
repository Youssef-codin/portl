# Deploying

From nothing to a running gateway: one Heroku dyno running the gateway and identity, a Neon database, and on
AWS the topic for user events and a stub Lambda behind an IAM-authenticated function URL. The design is in
[system-guide.html](system-guide.html).

Neon and AWS are Terraform, in [`infra/cloud/core`](../infra/cloud/core/): the Neon project, the stub Lambda, the
events topic, the stub's queue, and an IAM user each for the gateway and identity. The Heroku app is made by hand;
[`heroku.yml`](../heroku.yml) and the [`Dockerfile`](../Dockerfile) say what it runs.

First deployed on 29 December 2026, as the Heroku app `portl-app` in `eu`, with AWS and Neon in `eu-west-2`. Prices
and limits were looked up that month, so check them again. Fix this file as you go.

## Before you start

You need:

- Accounts for Heroku, Neon and AWS. A Basic dyno is $7 a month. Heroku's
  [student offer](https://www.heroku.com/github-students) is $13 a month of credit for 24 months, and needs a card.
- Access to the DNS of `portl.software`, at Name.com. portl is `accounts.portl.software`, for both the sign-in pages
  and the API. The products' web apps are `topr.portl.software` and `blndr.portl.software`.
- On your laptop: the repo after `bun install`, Terraform 1.10 or later, `jq`, the Heroku CLI (`heroku login`), and
  the AWS CLI signed in as an admin of the account.
- The code merged to `main`.

Decide, because it is awkward to change later:

- **Regions.** Heroku has two for a Basic dyno, `us` and `eu`. Put Neon and the Lambdas close to the one you pick.
- **Where web apps live.** The gateway answers CORS only for each product's registered web origin
  (`TOPR_WEB_ORIGIN` for Topr). The session cookie is `SameSite=Lax`, so a web app must be on the
  gateway's site (`topr.portl.software` beside `accounts.portl.software`), not on `*.workers.dev`.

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
- **Neon:** an API key as `NEON_API_KEY`.

Terraform's state goes in an S3 bucket you make once. **The state holds secrets**: the Neon database's
password. Keep the bucket private, as it is by default:

```sh
aws s3api create-bucket --bucket portl-tfstate-<account id> --region <region> \
    --create-bucket-configuration LocationConstraint=<region>   # leave this line out for us-east-1
aws s3api put-bucket-versioning --bucket portl-tfstate-<account id> --versioning-configuration Status=Enabled
```

Then the settings, from the examples beside them. Both files are ignored by git:

```sh
# From the repo's root.
cp infra/cloud/backend.hcl.example infra/cloud/backend.hcl     # the bucket and its region
cp infra/cloud/core/terraform.tfvars.example infra/cloud/core/terraform.tfvars   # region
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

It prints `stub_url`, `gateway_user`, `identity_user` and `events_topic_arn`.

The database has `prevent_destroy`: a plan that would delete it fails.

**Watch Neon's free compute hours.** The project caps its compute at 0.25 CU and lets it sleep after 5 idle minutes.
The plan allows 100 CU-hours a month, which at 0.25 CU is 400 hours, and a month is about 730. By arithmetic,
not measurement: an idle stack wakes it every 15 minutes (the event relay), about 60 CU-hours a month; with
steady traffic the gateway refetches signing keys every 10 minutes and logins add more, and a compute that
never sleeps needs about 180. When the hours run out the database is suspended and **nobody can sign in or
get a token**. Look at the usage page after the first week.

Check that the function URL refuses an unsigned request: `curl -i <stub_url>` must answer 403.

## 3. The Heroku app

```sh
# From the repo's root.
heroku create <app name> --region eu --stack container
```

The domain comes after the first deploy, in step 5.

## 4. Its config vars

The database's connection string is not in Terraform's outputs, so it stays out of your terminal history. From
Neon's console, project `portl`, **Connect**, copy it with **connection pooling off** (the host has no
`-pooler`), and replace everything after `?` with `sslmode=verify-full`, which checks the server's
certificate.

The two AWS keys are made by hand, so their secrets never enter Terraform's state. Make each when you are ready
to paste it, since it is shown once, and do not save the output to a file:

```sh
aws iam create-access-key --user-name portl-gateway    # AWS_*: may invoke the products
aws iam create-access-key --user-name portl-identity   # EVENTS_AWS_*: may publish user events
openssl rand -base64 32                                # BETTER_AUTH_SECRET
heroku config:edit                                     # opens every var in your editor
```

[`infra/production.env.example`](../infra/production.env.example) lists them all. Leave out the ones that would be
empty. `config:edit` keeps the values out of your shell history, which `config:set` does not.

| Variable                                     | Value                                             |
| -------------------------------------------- | ------------------------------------------------- |
| `BETTER_AUTH_URL`                            | `https://accounts.portl.software/auth`, with no final `/` |
| `DATABASE_URL`                               | from Neon, as above                               |
| `BETTER_AUTH_SECRET`                         | the value just generated; keep a copy elsewhere   |
| `TOPR_WEB_ORIGIN`, `BLNDR_WEB_ORIGIN`        | where each product's web app is served            |
| `AWS_REGION`                                 | the region you deployed to                        |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | `portl-gateway`'s key                             |
| `TOPR_URL`, `BLNDR_URL`                      | both `stub_url` until products exist              |
| `EVENTS_TOPIC_ARN`                           | `events_topic_arn`                                |
| `EVENTS_AWS_ACCESS_KEY_ID`, `..._SECRET_...` | `portl-identity`'s key, never the gateway's       |
| `TRUSTED_ORIGINS`, `GOOGLE_*`                | only if needed (step 9)                           |

Heroku gives them all to the dyno. [`packages/dyno/src/env.ts`](../packages/dyno/src/env.ts) then passes the gateway
and identity only their own; a new variable must be added there too.

## 5. Start it

```sh
git push heroku main       # builds the image, runs the migration, then starts it
heroku ps:type web=basic   # not Eco, which sleeps
heroku logs --tail         # Ctrl+C to stop following
```

The account pages are in the same image, so this deploys them too.

Expect `[identity] publishing user events to` and the topic's ARN, then `[gateway] listening`. **Never run more than
one `web` dyno**: rate limits are counted in the gateway's memory, so a second would double every limit.

Then the domain:

```sh
heroku domains:add accounts.portl.software        # prints a DNS target ending in .herokudns.com
heroku certs:auto:enable
```

At Name.com, add a **CNAME** with host `accounts` pointing at that target, not at the `.herokuapp.com` name. A new
Name.com domain answers every name with a parking page: delete any record for `accounts` or `*`. Heroku gets the
certificate once it resolves; `heroku certs:auto` shows how far it is. If it says "Incorrect DNS Settings" after the
record resolves, run `heroku certs:auto:refresh`. For about a minute after it is issued, some connections still
fail with a TLS error.

**Do not put a proxy in front**, such as Cloudflare's orange cloud. The gateway takes the last `X-Forwarded-For`
address as the client's, so everyone would share the proxy's rate limit.

## 6. The stub's events

Terraform made these in step 2: the stub's queue, `portl-stub-events.fifo`, subscribed to the topic, and its event
source mapping. In the AWS console, the stub function's trigger should show as **Enabled**. The checks below
send it its first event.

## 7. Check it

From your laptop:

```sh
infra/smoke.sh https://accounts.portl.software
```

It creates a user, calls the stub through the gateway with awkward paths and queries, and checks that a
client cannot set `X-User-Id`. **A 403 from the signed requests** means either IAM (`gateway_invoke` in `infra/cloud/core/aws.tf`) or how the request was signed;
`heroku logs` shows the status the gateway got.

Then check by hand:

- [ ] Events were published. In Neon's SQL editor, `select type, "sentAt", attempts, "lastError" from
      outbox;` shows `sentAt` set for the smoke test's user.
- [ ] The stub got them: `aws logs tail /aws/lambda/portl-stub --since 10m` shows `user.created`.
- [ ] Rate limits see real addresses. Run this from your laptop; some answers must be 429. Then, within the
      same minute, load the URL from another network (a phone off Wi-Fi): it must still answer.
      `for i in $(seq 1 70); do curl -s -o /dev/null -w '%{http_code}\n' -H "X-Forwarded-For: 10.0.0.$i" https://accounts.portl.software/.well-known/jwks.json; done | sort | uniq -c`
- [ ] No secrets in logs, so this prints `0`:
      `heroku logs -n 1500 | grep -cE 'eyJ|AKIA|postgres(ql)?://'`
- [ ] Plain HTTP is redirected: `curl -sI http://accounts.portl.software/auth/ok` answers 308 with an `https://` location.
- [ ] After `heroku restart`, everything comes back.
- [ ] Memory stays under 512 MB: no `R14` in `heroku logs`, and the app's **Metrics** page.

Then update [product-contract.md](product-contract.md): check its statements about Lambda (permissions,
lower-case header names, `cookies`, base64 bodies) against what you saw, and remove the "nothing here has
been run against a real Lambda function URL" note.

## 8. Remove test data, then connect real products

Before real users sign up, remove the smoke test's users and their events. In Neon's SQL editor:

```sql
delete from "user" where email like 'smoke-%@example.com';
delete from outbox where email like 'smoke-%@example.com';
```

Then, for each product:

1. Give its team [product-contract.md](product-contract.md) and the ARN of the gateway's user
   (`aws iam get-user --user-name portl-gateway --query User.Arn`).
2. Add the product's function ARN to `product_function_arns` in `infra/cloud/core/terraform.tfvars`, then
   `plan` and `apply` in `core`. Do not edit `portl-invoke` in the console: the next apply would undo it. A function in **another AWS
   account** also needs the `add-permission` commands in the contract, run by its owner.
3. Set `<NAME>_URL` with `heroku config:set`, which restarts the dyno.

**For a product that reads events:** give the team `events_topic_arn`; they make the queue. If it is in another
AWS account, add that account's id to `event_subscriber_accounts` and apply first. Its queue starts empty: to
send it the last 7 days, publish them again (**Publishing again**, below).

## 9. Optional: web apps and Google login

- `TRUSTED_ORIGINS`: the origins of web apps that call `/auth` with cookies.
- Google: create an OAuth client of type "Web application" with the redirect URI
  `https://accounts.portl.software/auth/callback/google`, set `GOOGLE_CLIENT_ID` (web first, then native ids,
  comma-separated) and `GOOGLE_CLIENT_SECRET` with `heroku config:edit`. It has only been tested
  against a stand-in; see the [README](../README.md#google-login).

## Running it

**Update:** `git push heroku main`. If the migration fails, the old version keeps running. Changing the version or a
config var restarts the dyno, and Heroku also restarts it about once a day. Each time, Heroku holds new requests for
the few seconds until the gateway listens, a request in flight can fail, and rate-limit counts start again from zero.

**Roll back:** `heroku rollback`. It does not undo the migration; migrations only add things.

**Watch for:**

- Unsent events: `select "eventId", type, attempts, "lastError" from outbox where "sentAt" is null;`.
  Nothing alerts on them. Sent ones, with names and emails, are deleted after 7 days.
- A product falling behind: its queue's `ApproximateAgeOfOldestMessage` in CloudWatch, and anything in its
  dead-letter queue (`portl-stub-events-failed.fifo` for the stub).
- Neon's compute hours (step 2), and the AWS and Heroku bills. The student credit ends after 24 months.
- Security updates: nothing to patch on Heroku. For a newer base image, change the `Dockerfile` and deploy.

**Backups:** the data is in Neon; check how far back your plan can restore.

**Publishing again:** identity's last 7 days of events can be sent again, to every product at once. Products skip
the `eventId`s they have handled. SNS drops a repeat within 5 minutes of the first,
and the outbox would still mark it sent, so wait that out. Keep the dyno stopped until the outbox is reset: started earlier, it publishes the unsent events first, and a user's `user.updated` can then
land before their `user.created`.

```sh
heroku ps:scale web=0
heroku ps                  # no web dyno listed; now wait 6 minutes
# In Neon's SQL editor: update outbox set "sentAt" = null, attempts = 0, "nextAttemptAt" = now();
heroku ps:scale web=1
```

The config vars are only on Heroku:
keep `BETTER_AUTH_SECRET` (and `BETTER_AUTH_SECRETS`) somewhere safe, because the stored signing keys cannot
be read without it.

**Rotating keys:** [key-rotation.md](key-rotation.md).
