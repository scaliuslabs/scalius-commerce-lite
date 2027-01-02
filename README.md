<p align="center">
  <a href="https://scalius.com">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="apps/admin-v2/public/logo-dark.png" />
      <img alt="Scalius Commerce Lite" src="apps/admin-v2/public/logo-light.png" width="200" />
    </picture>
  </a>
</p>

<h1 align="center">
  Scalius Commerce Lite
</h1>

<h4 align="center">
  <a href="https://scalius.com">Website</a> |
  <a href="https://scalius.com/discord">Discord</a> |
  <a href="packages/plugin-sdk/docs/README.md">Build apps and themes</a>
</h4>

<p align="center">
  Self-hosted commerce platform: merchant dashboard, storefront and API, deployed as two Cloudflare Workers on D1, TursoDB or PostgreSQL, with an app, theme and skin platform anyone can build on.
</p>

<p align="center">
  <a href="https://github.com/scaliuslabs/scalius-commerce-lite/releases"><img src="https://img.shields.io/github/v/release/scaliuslabs/scalius-commerce-lite?include_prereleases&label=release" alt="Latest release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL%20v3-blue.svg" alt="Scalius Commerce Lite is released under the AGPL v3 license." /></a>
  <a href="https://github.com/scaliuslabs/scalius-commerce-lite/issues"><img src="https://img.shields.io/badge/Issues-welcome-brightgreen.svg?style=flat" alt="Issues welcome!" /></a>
  <a href="SECURITY.md"><img src="https://img.shields.io/badge/Security-Policy-red.svg" alt="Security Policy" /></a>
</p>

<p align="center">
  <a href="https://scalius.com/x"><img src="https://img.shields.io/twitter/follow/scaliuslabs.svg?label=Follow%20@scaliuslabs" alt="Follow @scaliuslabs" /></a>
  <a href="https://scalius.com/discord"><img src="https://img.shields.io/badge/chat-on%20discord-7289DA.svg" alt="Discord Chat" /></a>
  <a href="https://scalius.com/facebook"><img src="https://img.shields.io/badge/Facebook-Follow-1877F2?logo=facebook" alt="Follow on Facebook" /></a>
</p>

---

This page is for people who deploy a store or work on the code.

- Website: <https://scalius.com>
- Help and questions: [Discord](https://scalius.com/discord)
- Bugs and proposals: [GitHub issues](https://github.com/scaliuslabs/scalius-commerce-lite/issues)
- License: [AGPL v3](LICENSE). The storefront in `apps/storefront/` is MIT-licensed. The plugin SDK (`packages/plugin-sdk`) and API client (`packages/api-client`) carry the [Scalius Plugin Exception](packages/plugin-sdk/PLUGIN-EXCEPTION): apps, themes and clients built on them may use any license.

## What is in it

The dashboard is a React SPA, the storefront is Astro SSR, and the API is Hono with Better Auth. Built-in providers: Stripe, cash on delivery, WhatsApp, FCM push, and for email Amazon SES, Cloudflare, Resend or any mail server (SMTP). The Bangladesh pack app adds bKash, SSLCommerz, Pathao, Steadfast, three SMS providers and fraud checkers.

```text
apps/
  admin-v2/     Dashboard SPA; no Worker of its own
  api/          API Worker: HTTP routes, cron, serves the dashboard
  storefront/   Storefront Worker
packages/
  api-client/   SDK generated from the API's OpenAPI contract
  cli/          `scalius` CLI: operates a deployed store
  core/         Domain services (src/modules/<domain>), auth, provider integrations
  database/     Drizzle schema, migrations, provider adapters
  plugin-sdk/   Kit for building apps and themes
  shared/       Pure utilities shared by the Workers and the dashboard
plugins/        Built-in apps: bangladesh (payments, couriers, SMS, places), noor (editorial theme)
scripts/        Dev tooling, deploy pipeline, release and ops checks
docs/           Architecture, hosting, databases, performance
scalius.plugins.json   The apps compiled into the API Worker (`pnpm plugin`)
```

```mermaid
flowchart LR
    Buyer["Buyer browser"] --> SF["Storefront Worker<br/>Astro SSR"]
    Merchant["Merchant browser"] --> API
    SF -->|"service binding BACKEND_API"| API["API Worker<br/>Hono + dashboard SPA (ASSETS)"]
    API --> DB[("D1, TursoDB, or PostgreSQL")]
    API --> R2[("R2: BUCKET")]
    CRON["Cron every minute"] --> API
    API -.-> EXT["Payments, couriers, email, SMS, WhatsApp, push"]
```

The storefront Worker has no database, provider or URL configuration: it reads everything from the API Worker. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) covers domains, layers and the order lifecycle.

## Local development

You need Node.js 24.21 or later in 24 (`.nvmrc`), pnpm at the version pinned in `package.json` (`corepack enable`), and Mailpit, the local inbox for email and sign-in codes (`brew install mailpit`; without it the stack runs and its emails are lost). A Cloudflare account is needed only to deploy.

```bash
nvm use
pnpm install
pnpm dev:setup
pnpm dev
```

`pnpm dev:setup` writes the two secrets to `apps/api/.dev.vars` and `apps/storefront/.dev.vars` (git-ignored), migrates the local D1 database and creates a local admin: `admin@local.scalius.test` with password `amber-lantern-4821`. Change it with `--admin-email`, `--admin-password`, `--admin-name`, or `LOCAL_ADMIN_EMAIL`, `LOCAL_ADMIN_PASSWORD`, `LOCAL_ADMIN_NAME`.

`pnpm dev` checks the setup, starts or reuses Mailpit, migrates (skip with `SCALIUS_SKIP_DEV_MIGRATIONS=1`), points the local web addresses at the local ports, and starts the API, the dashboard and the storefront. It says the stack is ready only when all three answer, refuses to start when a port is in use, and stops everything when one service exits.

| URL | Service |
|-----|---------|
| `http://localhost:4323/admin` | Dashboard |
| `http://localhost:4322` | Storefront |
| `http://localhost:8787/api/v1/openapi.json` | OpenAPI contract (health at `/api/v1/health`) |
| `http://127.0.0.1:8025` | Mailpit inbox |

- Without `.dev.vars` files (agents, CI), export `SCALIUS_SECRET` and `CREDENTIAL_ENCRYPTION_KEY`; no other name is read from the environment. Use the same values on every restart, or the saved admin password and stored credentials stop working.
- `pnpm dev:doctor` reports on Node, secrets, database state and ports without changing anything; `pnpm dev:doctor:all` also checks the running servers.
- Every server listens on this computer alone. `pnpm dev --open-to-network` lets a phone in the same network open the storefront at this computer's address; the API and the dashboard stay closed, so pictures do not load there. Never use it on a machine with a public address.

### Parallel local stacks

Give a second stack its own ports and state directory (a relative `--state` starts at the repository root):

```bash
pnpm dev --api-port 8931 --storefront-port 4531 --admin-port 4532 --state /tmp/slot/state
```

- `scripts/dev-ports.mjs` is the one source of the dev ports; its header lists the subcommands. The environment names are `SCALIUS_DEV_API_PORT`, `SCALIUS_DEV_STOREFRONT_PORT` and `SCALIUS_DEV_ADMIN_PORT`. Never set them as Wrangler `vars`.
- Starting a stack rewrites only unset or loopback web addresses, so an address you saved in the dashboard stays. The state directory records the stack's ports.
- Helpers that attach to a running stack (`dev:admin:*`, `dev:doctor`) take `--state <dir>` or `SCALIUS_WRANGLER_STATE` and never change its settings.
- All stacks share one Mailpit. No stack stops it; `node scripts/dev-mailbox.mjs stop` does.
- `pnpm worktree add <name>` makes a git worktree with its own `.dev.vars`.
- To start one app alone, export the three port variables and an absolute `SCALIUS_WRANGLER_STATE`, run `node scripts/dev-ports.mjs sync-platform` while the API is stopped, then `pnpm --dir <app> dev`.

## Commands

Run every command from the repository root. `package.json` lists them all.

| Command | Purpose |
|---------|---------|
| `pnpm dev:api`, `dev:admin`, `dev:storefront` | The API alone, or with one app |
| `pnpm dev:setup [--env-only] [--force]` | Create or repair local secrets, migrate, create the admin |
| `pnpm dev:reset [--state <dir>]` | Delete local D1 and R2 state, migrate, recreate the admin |
| `pnpm dev:admin:create`, `dev:admin:reset`, `dev:admin:status` | Manage the local admin |
| `pnpm db:generate`, `pnpm db:migrate:local` | Write a migration after a schema change; apply pending ones locally. A deploy applies them remotely |
| `pnpm lint`, `pnpm typecheck`, `pnpm build` | The code gates; [CONTRIBUTING.md](CONTRIBUTING.md) lists the rest |
| `pnpm generate:sdk` | Regenerate the API contract and `@scalius/api-client` after a route change; commit the output |
| `pnpm regen` | Rebuild every generated file after a merge or rebase; commit the output |
| `pnpm plugin <command>` | Create, add, remove, list and build built-in apps |
| `pnpm limits` | Every limit of a store ([docs/HOSTING.md](docs/HOSTING.md)) |
| `pnpm run deploy` | Print the deploy plan; with `--yes`, deploy. Not `pnpm deploy`, which is a different pnpm command |
| `pnpm ops:check`, `pnpm release:check` | Read-only checks of a live store ([Verify](#5-verify)) |

## Configuration

A deployment has two installed secrets and no Wrangler `vars`. Every other setting is in the dashboard.

| Secret | Worker | Purpose | Generate with |
|--------|--------|---------|---------------|
| `SCALIUS_SECRET` | API and storefront, the same value | Master secret, at least 32 characters. Every session, token and signing key is derived from it (HKDF) and never installed, stored or logged | `openssl rand -base64 48` |
| `CREDENTIAL_ENCRYPTION_KEY` | API | Encrypts stored provider credentials, app secrets, gift-card codes, licence keys and webhook secrets. Base64 of 32 bytes (`-base64 32`, not `-hex`) | `openssl rand -base64 32` |

- **Changing `SCALIUS_SECRET`** signs everybody out, stops service tokens and signed links, and needs new agent credentials. Browser push subscriptions stop working, and what erased customers refused (their marketing opt-outs, kept only as a digest) is forgotten. Encrypted data survives.
- **Changing `CREDENTIAL_ENCRYPTION_KEY`** makes everything encrypted with it unreadable: enter every provider credential again. **Gift cards you sold stop working**, and nobody can type those again: keep the old key, and put it back if `/api/v1/readyz` answers `configuration` after the change. Staff password hashes use this key too, so send each staff member a password reset.

**Web addresses** are settings, not environment variables. Set all four under Settings > Store details > Web addresses: the store address, the dashboard address (it may carry a path prefix such as `/dashboard`), and under Advanced the payment return address (the public API origin) and the image hosting address (the media bucket's domain). Until the store address and the payment return address are set, the cart and customer sign-in fail: the storefront's scripts call the API at the second, and CORS allows them through the first. `/api/v1/readyz` reports `setup` until all four are set. The cookie domain, extra CORS origins, the first-admin setup key and single sign-on are under Settings > Advanced > Sign-in and access; [docs/AUTOMATED-DEPLOYMENTS.md](docs/AUTOMATED-DEPLOYMENTS.md) explains the last two.

### Database provider

D1 is the default and needs no setup beyond its binding. A D1 database holds 500 MB at small capacity and 10 GB at standard, about a year of orders at 2,000 a day ([estimate](docs/HOSTING.md#database-size)): a shop that expects more should start on PostgreSQL. For another provider, install its secrets on the API Worker:

- TursoDB: `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`.
- PostgreSQL: `POSTGRES_DATABASE_URL`, or a `HYPERDRIVE` binding with query caching disabled (`--caching-disabled`).
- `DATABASE_PROVIDER` (`d1`, `turso` or `postgres`) pins the provider. It is required when both Turso and PostgreSQL credentials are installed.

`pnpm store:move` moves a live store from D1 to PostgreSQL. Never swap the credentials yourself: [docs/DATABASE-PORTABILITY.md](docs/DATABASE-PORTABILITY.md).

## Deployment

### 1. Create the Cloudflare resources

`apps/api/wrangler.jsonc` and `apps/storefront/wrangler.jsonc` hold the names and IDs of the maintainers' account. Create each resource in your account and replace them. Keep the configs to bindings only.

| Resource | Worker | Binding |
|----------|--------|---------|
| D1 database (`migrations_dir` is `packages/database/migrations`) | API | `DB` |
| R2 bucket | API | `BUCKET` |
| Strict rate limiter, 5 per 60 s | API | `RL_STRICT` |
| Standard rate limiter, 6,000 per 60 s | API and storefront | `RL_STANDARD` |
| Email sending (optional; the address it writes from is the variable `EMAIL_FROM`: [docs/HOSTING.md](docs/HOSTING.md), "Email") | API | `EMAIL` |
| Service binding to `scalius-api` | Storefront | `BACKEND_API` |
| Static assets (`apps/admin-v2/dist`) | API | `ASSETS` |

- Rate limit counters are account-wide per `namespace_id`: use your own IDs, and the same `RL_STANDARD` ID in both configs.
- The deploy sets up the rest: the `REALTIME_HUB` Durable Object, the Analytics Engine datasets `AGENT_METRICS` (API) and `RUM` (storefront), and with `--capacity standard` the Worker Loader `LOADER`.
- Leave `placement` in the API config as it is: each deploy runs the API beside your database, or where Cloudflare chooses when it cannot tell the region. `--api-region aws:eu-central-1` names one yourself.
- Both Workers set `workers_dev: false`, so each needs a custom domain. The storefront declares its domain in `routes`. The API and dashboard hosts are attached to `scalius-api` in step 2.
- **One name for the store.** `shop.com` and `www.shop.com` are two sites to a browser: a cart or a sign-in made on one is not there on the other. Attach both to the storefront, save the one you want as the store's address, and send the other to it with a [redirect rule](https://developers.cloudflare.com/rules/url-forwarding/) (301, path and query kept). To change your mind later, turn the rule round and save the other address; buyers then sign in once more.
- **Close the private files.** The media bucket needs a public custom domain, but it also holds purchased files and buyers' uploads under `private/`. On that hostname, add a WAF rule that blocks `starts_with(url_decode(http.request.uri.path), "/private/")` (decoded, because the bucket also opens `private%2F…`). The deploy and `pnpm ops:check` fail until the rule answers 403. Also add an R2 lifecycle rule that deletes `private/agent-artifacts/` objects after one day, as a backstop for the cron cleanup.

### 2. Install the secrets

Wrangler prompts for each value and writes nothing to disk.

```bash
pnpm --dir apps/api exec wrangler secret put SCALIUS_SECRET
pnpm --dir apps/api exec wrangler secret put CREDENTIAL_ENCRYPTION_KEY
pnpm --dir apps/storefront exec wrangler secret put SCALIUS_SECRET
```

Wrangler offers to create each Worker, because none is uploaded yet: accept. Then attach the API host and the dashboard host to `scalius-api` as custom domains in the Cloudflare dashboard, before the deploy: it checks the API at `--api-url` and stops when nothing answers there.

### 3. Deploy

```bash
pnpm run deploy --api-url https://api.example.com --storefront-url https://shop.example.com        # the plan: changes nothing
pnpm run deploy --api-url https://api.example.com --storefront-url https://shop.example.com --yes  # deploy
```

It typechecks, builds, scans the output for secrets, applies the D1 migrations, deploys the API Worker and then the storefront Worker, and checks each one live. It deploys only a committed tree and tags each Worker version with the commit.

| Option | Effect |
|--------|--------|
| `--only api`, `--only storefront` | Deploy one Worker |
| `--account <id>` | The Cloudflare account; required when your login reaches several |
| `--capacity standard` | For a host that allows more than the smallest: its CPU limit, larger limits and live installs. The default is `small` ([docs/HOSTING.md](docs/HOSTING.md)) |
| `--no-live-installs` | Apps arrive only by a deploy |
| `--database-provider turso\|postgres --database-target-host <host>` | A store that is not on D1: checks its schema, which you upgrade first ([docs/DATABASE-PORTABILITY.md](docs/DATABASE-PORTABILITY.md)) |
| `--allow-dirty` | Deploy uncommitted or untracked changes (the version tag gets `-dirty`) |
| `--dry-run` | Typecheck, build, check and bundle; upload nothing |

`--api-url` may come from `SCALIUS_API_URL`, and `--storefront-url` from `SCALIUS_STOREFRONT_URL`, the custom domain in `apps/storefront/wrangler.jsonc`, or the store's saved address, in that order. Without an API origin, a deploy that must migrate a store with data refuses; any other deploy succeeds but skips the live checks and warms only the static storefront paths.

### 4. Finish in the dashboard

1. Create the first admin at `/auth/setup` with the setup key the deploy printed (or `pnpm secret:derive --purpose admin-setup`). A new store asks for it, so nobody else can claim the store first.
2. Fill the four web addresses in Settings > Store details.

### 5. Verify

```bash
curl https://api.example.com/api/v1/readyz
pnpm ops:check --api-base-url https://api.example.com
pnpm release:check --api-base-url https://api.example.com --storefront-url https://shop.example.com --dashboard-url https://dashboard.example.com
```

Without those addresses the two checks read the maintainers' hosts. `--skip-wrangler` skips their proof of the deployed version. `/api/v1/readyz` tells anyone only ready or not and what kind of thing failed. The readiness token (`pnpm secret:derive --purpose ops-readiness`, which unlocks nothing else) in `X-API-Token` shows every check; the checks and the deploy send it when `SCALIUS_SECRET` is exported in the shell. `GET /api/v1/meta` reports the release, the commit, the database provider and whether the schema matches the build.

### 6. Upgrade

Take the new release, keep your Wrangler names and IDs, commit, and run the same deploy command, `--api-url` included.

- When the release has database migrations, the store pauses for a few minutes: the API answers 503 while the deploy records a recovery point (D1 Time Travel), migrates and checks the new code. Pick a quiet hour.
- When a step fails, the store stays paused so that no order is lost, and the deploy prints what to do: fix the cause and deploy again, or go back with the commands it prints. Each deploy leaves a receipt in `~/.scalius/deploy-receipts/`: keep a copy.
- `node scripts/deploy.mjs --check-upgrade --api-url <api origin>` checks an upgrade first and changes nothing.
- Never roll back the Worker alone after a migration: old code would run on the new schema. Restore the database with it.

## Troubleshooting

| Problem | Fix |
|---------|-----|
| Port in use on `pnpm dev` | It prints the port, PID and command. Stop that process and run it again |
| Forgot the local admin password | `pnpm dev:admin:reset` |
| Local sign-in loops | `pnpm dev:admin:reset`, then `pnpm dev:setup --env-only` (add `--force` when the two local secrets differ) |
| Local D1 errors | `pnpm dev:reset` |
| `503 database_migration_in_progress` | An upgrade is running, or one failed and kept the store paused. Read the last receipt in `~/.scalius/deploy-receipts/`, then deploy again |
| `503 runtime_secret_missing` | `SCALIUS_SECRET` is missing or shorter than 32 characters. Install it, or run `pnpm dev:setup --env-only` locally |
| `/api/v1/readyz` reports `setup` (`platform_config` with the readiness token), or the cart or sign-in fails with CORS or cookie errors | A web address is unset or wrong: Settings > Store details |
| Provider credentials do not decrypt | `CREDENTIAL_ENCRYPTION_KEY` changed. Enter the credentials again |
| `pnpm check:env` fails | Delete the Wrangler `vars` block or the extra binding: addresses are settings, secrets use `wrangler secret put` |

## Documentation

| Document | Covers |
|----------|--------|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Domains, layers, configuration, order lifecycle, money |
| [docs/HOSTING.md](docs/HOSTING.md), [docs/SCALE.md](docs/SCALE.md) | Capacity, limits, live installs; what each operation costs |
| [docs/DATABASE-PORTABILITY.md](docs/DATABASE-PORTABILITY.md), [packages/database/README.md](packages/database/README.md) | Databases and moving a store; schema and migrations |
| [docs/AUTOMATED-DEPLOYMENTS.md](docs/AUTOMATED-DEPLOYMENTS.md) | Installing a store without a person: setup key, single sign-on, front proxy |
| [docs/STORE-DEFAULTS.md](docs/STORE-DEFAULTS.md), [docs/MARKETS-DESIGN.md](docs/MARKETS-DESIGN.md), [docs/PLACES.md](docs/PLACES.md) | What a new store starts with; markets, currencies and languages; delivery places |
| [docs/STOREFRONT-PERFORMANCE.md](docs/STOREFRONT-PERFORMANCE.md), [docs/PERFORMANCE-RELEASE.md](docs/PERFORMANCE-RELEASE.md) | Page render path and budgets; what a release must meet |
| [docs/ADMIN-QUALITY.md](docs/ADMIN-QUALITY.md), [docs/STOREFRONT-QUALITY.md](docs/STOREFRONT-QUALITY.md), [docs/UI-VERIFICATION.md](docs/UI-VERIFICATION.md) | Checking how the dashboard and the storefront look |
| [docs/delivery-providers/README.md](docs/delivery-providers/README.md) | Pathao and Steadfast contracts |
| [apps/admin-v2/README.md](apps/admin-v2/README.md), [apps/admin-v2/DESIGN.md](apps/admin-v2/DESIGN.md) | Dashboard app and its design rules |
| [apps/storefront/README.md](apps/storefront/README.md) | Storefront app |
| [packages/plugin-sdk/README.md](packages/plugin-sdk/README.md) | Building apps and themes |
| [packages/shared/src/storefront-theme.md](packages/shared/src/storefront-theme.md) | The theme document and the online store builder |
| [packages/cli/README.md](packages/cli/README.md) | The `scalius` CLI |

[CONTRIBUTING.md](CONTRIBUTING.md) has the issue forms and the contribution policy, [SECURITY.md](SECURITY.md) how to report a vulnerability, and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) the rules of the community.
