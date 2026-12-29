# Product contract

For teams building a product behind the gateway: topr, Blndr or a third party. It says what your
product receives and what it must do. It describes what the gateway and identity do today; the design is in
[system-guide.html](system-guide.html).

A product is an HTTPS service on a Lambda function URL. Users reach it only through the gateway, and
identity tells it about users with events, through SNS and SQS. The gateway checks who the user is. **What that user may do in
your product is yours to decide.**

## You must

1. Expose your function URL with `AWS_IAM` auth only.
2. Grant invoke to the AWS identity of the gateway, and to nobody else.
3. Take the user from `X-User-Id`, and trust no other request header about who the user is.
4. Send users to portl to sign in, sign up and sign out, and never show a login form of your own.
5. Never handle passwords, sessions or access tokens. Do not ask your clients to send them in a body,
   query string or header of your own.
6. Do your own authorisation. Reaching you does not mean the user was approved for anything.
7. If you take events: give your Lambda a queue of its own that is subscribed to them, report the ones you
   could not store, and accept repeats.

## Setting up

| What           | Value                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------ |
| Auth type      | `AWS_IAM`                                                                                  |
| Region         | The one the gateway signs for (`AWS_REGION`). Ask the operator.                            |
| Product URL    | Your function URL's origin, with no path or query. Set as `<NAME>_URL`.                    |
| Web origin     | Where your web app is served: `https://<name>.<API's domain>`. Set as `<NAME>_WEB_ORIGIN`. |
| Who may invoke | The gateway's IAM principal. Ask the operator for the ARN.                                 |

A function URL needs both `lambda:InvokeFunctionUrl` and `lambda:InvokeFunction`. If your function is in a
different AWS account from that principal, grant both on your function (and the operator must allow both on
their side).

```sh
aws lambda add-permission --function-name <function> \
    --statement-id portl-gateway-url --action lambda:InvokeFunctionUrl \
    --principal <arn> --function-url-auth-type AWS_IAM
aws lambda add-permission --function-name <function> \
    --statement-id portl-gateway-invoke --action lambda:InvokeFunction \
    --principal <arn> --invoked-via-function-url
```

`AWS_IAM` lets in every principal that has been granted invoke, including ones in your own account with a
broad IAM policy. Any of them can set `X-User-Id` to anyone.

### Being added to the gateway

| Product  | Prefix   |
| -------- | -------- |
| topr | `/pay`   |
| blndr    | `/blndr` |

A new product is a change on our side: its name in `PRODUCTS` (`packages/auth-contract`), its prefix in
`packages/gateway/src/routes.ts`, `<NAME>_URL` in the environment, `packages/dyno/src/env.ts` and `compose.yaml`, invoke permission
in the gateway's IAM policy, and a redeploy of the gateway and identity. To read events from another AWS
account, that account's id in `event_subscriber_accounts` too.

## Requests

`/<prefix>/anything` reaches you as `/anything`, and `/<prefix>` alone as `/`. Method and body arrive as
sent.

- `.` and `..` segments are resolved before routing.
- The query string is re-encoded: `a+b` arrives as `a%20b` (send a literal plus as `%2B`), `flag` arrives as
  `flag=`, and parameters with an empty name are dropped. Order and repeats are kept.
- A body may be at most 6 MB (6 × 1024 × 1024 bytes). That is the gateway's limit; less may fit through
  Lambda, which allows 6 MB for the whole request payload. A binary body is base64-encoded in it, a third
  larger, so 4.5 MB of binary is already too much.
- WebSockets are not supported.

### Headers you can trust

| Header             | Value                                                                   |
| ------------------ | ----------------------------------------------------------------------- |
| `X-User-Id`        | The user's id in identity. Always present on a user's request.          |
| `X-Email-Verified` | `true` or `false`, as it was when the access token was issued.          |
| `X-Request-Id`     | A UUID made by the gateway for this request. Log it to trace a request. |

The gateway removes whatever the client sent under these names, including spellings with `_` for `-`. In a
function URL event, header names are lower-case (`x-user-id`).

### Headers that are removed

`Authorization` and `Cookie` (so you never see a token or session), `Host`, `Forwarded`, `X-Forwarded-*`,
`X-Real-IP`, `X-Amz-*`, `Content-Length` and `Expect` as the client sent them, and hop-by-hop headers.

Headers that some frameworks use to override the path or host are removed too, including spellings with `_`
for `-`: `X-Original-URL`, `X-Original-URI`, `X-Original-Path`, `X-Original-Host`, `X-Rewrite-URL`,
`X-Override-URL`, `X-Request-URI`, `X-Envoy-Original-Path`, `X-Matched-Path`, `X-Invoke-Path`,
`X-Script-Name`, `X-Host` and `X-HTTP-Host-Override`.

You therefore do not learn the client's IP address, or the public host and prefix the client used.

### Headers that are the client's own

Every other header passes through unchanged and is **untrusted**. That includes names that look official,
such as `X-User-Email` or `X-Admin`. The list of override headers above cannot cover every framework, and
method overrides such as `X-HTTP-Method-Override` are not removed. Turn off any framework feature that takes
the path, method or user from a header.

An `Authorization` header or `X-Amz-*` headers that you do see are the gateway's AWS signature, not the
user's. Do not log them.

## Users

- `X-User-Id` is the one id for a person across all products. Treat it as an opaque, case-sensitive string
  (today it starts with `usr_`). Key your data on it, not on the email.
- **Most emails are not verified.** Nothing sends verification mail yet, so anyone can sign up with a
  password and an address they do not own, and `X-Email-Verified` is `false`. It is `true` only once the user
  has signed in with Google and Google vouched for that address. Never link accounts, invite or grant access
  by matching an email unless `X-Email-Verified` is `true` on that user's request. Events do not say whether
  an email is verified.
- A user reaches you only if their access token's `aud` names your product. The user adds it themselves, so
  this is **not an approval**: any signed-in user can open any product.
- A token lasts 15 minutes and is not checked against the session. After sign-out, requests can keep
  arriving for up to 15 minutes.
- There is no user deletion, and no event for it.

### What your client app does

1. To sign a user in, send the browser to
   `/account/sign-in?product=<name>&return_to=<a URL on your web origin>`, for example from a "Sign in with
   portl" button. portl signs them in (or offers "Continue as" when they already are), adds your product to
   their account and sends them back to `return_to`. Anything other than an HTTPS URL on your registered web
   origin gets an error page and no redirect. `/account/sign-up` takes the same parameters.
2. Back on your page, `GET /auth/token` with the session cookie (`credentials: 'include'`) to get an access
   token.
3. Send `Authorization: Bearer <token>` on every request to your prefix. On a 401, get a new token and retry
   once. On a 403, the user hasn't opened your product: send them to `/account/sign-in` again.
4. To sign out, send the browser to `/account/sign-out?product=<name>&return_to=<…>`. It signs the user out
   of every product in that browser, after asking.

Your web app must be on a subdomain of the API's domain: the session cookie belongs to the API's host and
is sent with `SameSite=Lax`, so only a page on the same site can use it to get tokens. The gateway answers
CORS preflights from your registered web origin, with credentials, on `/auth/token` and on your own prefix.
Any other origin, or any other path, gets no CORS headers.

## Responses

Your status, headers and body go back to the client, except:

- `Set-Cookie` is dropped (in a function URL response, that includes `cookies`).
- `X-Request-Id` is replaced with the gateway's.
- Hop-by-hop headers are dropped.
- Redirects are passed on, not followed. `Location` is not rewritten, so include your public prefix in it
  yourself.

**Do not answer 401** for your own reasons: clients take it to mean "get a new token and send the request
again". Use 403.

Send your response headers within 30 s, or the client gets 504. The gateway gives up waiting, but your
function may still finish the work, so make operations that matter safe to repeat.

### Answered by the gateway, without reaching you (or instead of you)

| Status | When                                                                            |
| ------ | ------------------------------------------------------------------------------- |
| 400    | The `Host` header is malformed.                                                 |
| 401    | Missing, invalid or expired access token. Sent with `WWW-Authenticate: Bearer`. |
| 403    | A valid token whose `aud` does not name your product.                           |
| 404    | No such prefix.                                                                 |
| 413    | Body over 6 MB.                                                                 |
| 429    | Over the rate limit. `Retry-After` says how many seconds to wait.               |
| 500    | The gateway itself failed.                                                      |
| 502    | You could not be reached. Your function may or may not have run.                |
| 503    | The gateway has never been able to fetch identity's signing keys.               |
| 504    | No response headers from you within 30 s.                                       |

Their bodies are `{ "message": "..." }`. Your own statuses, including these same numbers, pass through.

### Rate limits

| Requests   | Counted per | Limit a minute |
| ---------- | ----------- | -------------- |
| `/pay/*`   | user id     | 120            |
| `/blndr/*` | user id     | 120            |

A new product also gets 120. Counting is in one-minute windows, so up to twice the limit can pass around a
window boundary, and the counts start again when the gateway restarts. Protect anything expensive yourself.

## Events

Identity publishes `user.created` when a user signs up and `user.updated` when their name or email changes.
These are the only two types. Through today's API only the name can change.

**Every product that reads events gets every user's events**, whether or not that user has opened the
product. Events carry names and emails: handle them as personal data.

They are published to an **SNS FIFO topic**, `identity-user-events.fifo`. You make an SQS queue, subscribe it to
the topic, and give your Lambda an event source mapping that reads the queue.

| What                 | Value                                                                              |
| -------------------- | ---------------------------------------------------------------------------------- |
| Topic                | Ask the operator for its ARN. Use the topic's region for your queue and function.  |
| Queue                | FIFO, with a visibility timeout of six times your function's.                      |
| Queue policy         | `sqs:SendMessage` for `sns.amazonaws.com`, only when `aws:SourceArn` is the topic. |
| Dead-letter queue    | FIFO, for messages that fail `maxReceiveCount` times.                              |
| Subscription         | Protocol `sqs`, with **raw message delivery** on.                                  |
| Event source mapping | `ReportBatchItemFailures` and a batch size of 1. The role needs to read the queue. |

`infra/cloud/core/events.tf` does all of this for the stub, to copy from. If you are in another AWS account, the
operator must allow it to subscribe first. Only identity may publish to the topic, so every event from it came
from identity.

AWS invokes your function with `Records`, each with `eventSource: "aws:sqs"`. `createEventsHandler` in
`packages/stub-product` is a short example. A function that also has a function URL tells the two apart by
`Records`.

Each record's `body` is the event as JSON:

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

| Field        | Meaning                                                                                  |
| ------------ | ---------------------------------------------------------------------------------------- |
| `eventId`    | Unique per event, and the same if it is published again.                                 |
| `type`       | `user.created` or `user.updated`.                                                        |
| `userId`     | The same value as `X-User-Id`.                                                           |
| `email`      | Lower-cased, unique among users, **may not be verified**.                                |
| `username`   | The user's display name. Not unique. **Any string**: empty, very long, markup, newlines. |
| `occurredAt` | When the change happened: ISO 8601, UTC, always six decimal places.                      |

`email` and `username` are the values as of that change, not just what changed. (A user who existed before
events were introduced has a `user.created` with the values they had at that point.)

### Delivery

- **Report what you could not store.** Return its `messageId` in `batchItemFailures`, with every later message
  of the same user (`attributes.MessageGroupId`) in the batch, or that user's events get out of order. AWS
  delivers those again after the visibility timeout. If your handler throws, the whole batch comes again.
- A message that keeps failing holds up only its own user. After `maxReceiveCount` tries it goes to your
  dead-letter queue and that user's next event is delivered, so set the count high (the most is 1,000) and
  watch that queue. With a batch size over 1, that user's later events use up their tries along with it.
- Delivery is **at least once**: skip an `eventId` you have already handled. Ideally record it in the same
  transaction that applies the event.
- **One user's events arrive in order**: a `user.updated` never comes before that user's `user.created`,
  unless you gave up on that one as above. Different users' events can interleave in any order.
- **A new queue starts empty**: it gets the events published after it was subscribed. The operator can publish
  the last **7 days** again, to every product. Users older than that reach you only through their requests.
- Events are normally published right after the change. It is not guaranteed: do not assume the event has
  arrived when the user's first request does. Handle an `X-User-Id` you have not seen.

## Trying it locally

The [Compose stack](../README.md#the-whole-stack-in-compose) runs everything with a stub product
(`packages/stub-product`) behind both prefixes. It answers each request with what it received, so you can
see your requests as your product would, and logs the events it gets, calling its batch handler as an event source mapping would. It checks signatures as `AWS_IAM` auth would. It is a stand-in:
a real Lambda has been checked only with `infra/smoke.sh`: signed GETs and POSTs through its function URL, and a
`user.created` event through its queue. Other statements about Lambda itself (cross-account permissions, `cookies`,
base64 bodies, failed batches) come from AWS's documentation and Lambda's behaviour as we understand it.
