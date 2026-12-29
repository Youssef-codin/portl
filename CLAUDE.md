# portl

API gateway and shared identity for topr and Blndr. Bun monorepo:

- `packages/gateway`: Hono. Token checks, rate limits, header rewriting, SigV4 signing.
- `packages/identity`: Hono + Better Auth on Postgres (Neon), plus the outbox relay.
- `packages/auth-contract`: claims, headers and event shapes shared by both and by products.
- `packages/stub-product`: stand-in Lambda for a product.
- `packages/dyno`: starts the gateway and identity in one Heroku dyno, each with only its own secrets.
- `Dockerfile`, `heroku.yml`: the image Heroku builds, and how it is released.
- `infra/`: a smoke test and the list of production variables.
- `infra/cloud/`: the cloud resources (Neon, AWS) in Terraform.

The spec is [docs/system-guide.html](docs/system-guide.html). Read it before writing a feature. Follow its
build order. If the code has to differ from it, say so in the PR description.

## Stack

Decided. Do not swap, add a competing library, or drop one of these without asking first.

- Runtime and package manager: Bun (not Node, npm, yarn or pnpm)
- HTTP: Hono, in the gateway and identity (not Express or Fastify)
- Auth: Better Auth, on Postgres (Neon)
- DB access: Kysely for identity's own queries (no ORM)
- Validation: Zod
- Tests: `bun test` (not Vitest or Jest)
- Lint and format: Biome (not ESLint or Prettier)
- Hosting: one Heroku Basic dyno for the gateway and identity (not a VPS)
- Infra: Terraform (not SST or Pulumi)
- Events: SNS FIFO to an SQS FIFO queue per product (not Kafka or Redpanda)
- Account pages (`/account/*`): a React SPA in `packages/account-web`, built with Vite, served by identity
  (not server-rendered Hono JSX, not Next.js)
    - Router: TanStack Router (not React Router)
    - Forms: TanStack Form with Zod schemas (not React Hook Form)
    - Server calls: plain `fetch` to `/auth/*` and identity's `/account/api/*` (no TanStack Query)
    - Fonts: Geist and Geist Mono self-hosted (not Google Fonts)
    - CSS: plain CSS, one stylesheet (not Tailwind, not CSS-in-JS)
    - Tests: `bun test` with Testing Library and happy-dom (not Vitest, not Playwright)
    - Identity, not the SPA, checks `return_to` and opens products; the SPA only navigates to URLs identity returns

## Always

- Use `bun` only. Never npm, yarn or pnpm.
- Before calling a task done, run `bun lint`, `bun typecheck`, `bun run test` and `bun format`, and make sure they all pass.
- No `any` unless strictly needed.
- Comment sparingly. Write a comment only for what the code can't say: a non-obvious constraint, a spec
  reference, or why the obvious approach was rejected. Default to none.

## Rules that must always hold

- No request reaches a product without a valid token whose audience names that product.
- Only the gateway holds AWS credentials that can invoke the products, and only the event relay can publish identity's events.
- A client can never set `X-User-Id` itself.
- Only identity holds the token-signing private key.
- No password, session, token or key appears in a log.
- Every created user produces exactly one event in the outbox.
- Identity redirects a browser only to the registered origin of the product it names.

## Git

- One branch per PR. PRs are stacked: base each on the branch it builds on (`gh pr create --base <branch>`),
  and only the bottom one on `main`. In a `/split-tasks` worktree, stay on its branch and use the base you
  were given.
- Keep a PR small enough to review in one sitting. The user reviews with `changestack`.
- The user merges. Never merge a PR or push to `main`.
- CodeRabbit doesn't review on its own here. Open the whole stack first, then comment
  `@coderabbitai review` on one PR per hour, bottom first. Fix what genuinely needs fixing and reply with
  a reason to the rest.

## Cloud

- Accounts exist for Heroku, AWS and Neon. Develop and test locally.
- Ask before creating, changing or deploying anything in them, or running load against them.
- Secrets live in `.env` or in Heroku's config vars, never in the repo.
