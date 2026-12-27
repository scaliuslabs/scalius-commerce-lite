<p align="center">
  <a href="https://scalius.com">
    <img alt="Scalius Commerce Lite" src="apps/admin-v2/public/logo-dark.png" width="200" />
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
  <a href="https://github.com/scaliuslabs/scalius-commerce-lite/releases">
    <img src="https://img.shields.io/github/v/release/scaliuslabs/scalius-commerce-lite?include_prereleases&label=release" alt="Latest release" />
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-AGPL%20v3-blue.svg" alt="Scalius Commerce Lite is released under the AGPL v3 license." />
  </a>
  <a href="https://github.com/scaliuslabs/scalius-commerce-lite/issues">
    <img src="https://img.shields.io/badge/Issues-welcome-brightgreen.svg?style=flat" alt="Issues welcome!" />
  </a>
  <a href="SECURITY.md">
    <img src="https://img.shields.io/badge/Security-Policy-red.svg" alt="Security Policy" />
  </a>
</p>

<p align="center">
  <a href="https://scalius.com/x">
    <img src="https://img.shields.io/twitter/follow/scaliuslabs.svg?label=Follow%20@scaliuslabs" alt="Follow @scaliuslabs" />
  </a>
  <a href="https://scalius.com/discord">
    <img src="https://img.shields.io/badge/chat-on%20discord-7289DA.svg" alt="Discord Chat" />
  </a>
  <a href="https://scalius.com/facebook">
    <img src="https://img.shields.io/badge/Facebook-Follow-1877F2?logo=facebook" alt="Follow on Facebook" />
  </a>
</p>

---

This page is for operators who deploy a store and contributors who work on the code.

- Website: <https://scalius.com>
- Help and questions: [Discord](https://scalius.com/discord)
- Bugs and proposals: [GitHub issues](https://github.com/scaliuslabs/scalius-commerce-lite/issues)
- License: [AGPL v3](LICENSE). The storefront in `apps/storefront/` is MIT-licensed. The plugin SDK (`packages/plugin-sdk`) and API client (`packages/api-client`) carry the [Scalius Plugin Exception](packages/plugin-sdk/PLUGIN-EXCEPTION): apps, themes and clients built on them may use any license.

## Stack

A Turborepo monorepo. The dashboard is a React 19 SPA, the storefront is Astro 7 SSR, and the API is Hono with `@hono/zod-openapi` and Better Auth (optional TOTP and email OTP 2FA). Drizzle ORM runs on D1 (default), TursoDB or PostgreSQL/Neon. Built-in providers: Stripe, cash on delivery, Cloudflare Email, Resend, WhatsApp and FCM push; the Bangladesh pack app adds SSLCommerz, Pathao, Steadfast, three SMS providers and the fraud checkers. `@scalius/plugin-sdk` builds plugins.

## Repository layout

```text
apps/
  admin-v2/     @scalius/admin-v2    Dashboard SPA; no Worker of its own (dev :4323)
  api/          @scalius/api         API Worker: Hono routes, cron, serves the dashboard (dev :8787)
  storefront/   @scalius/storefront  Storefront Worker: Astro SSR (dev :4322)
packages/
  api-client/   Generated SDK from the API's OpenAPI spec
  cli/          `scalius` CLI: operates a deployed store through its OpenAPI contract
  core/         Domain services (src/modules/<domain>), auth, provider integrations
  database/     Drizzle schema, migrations, provider adapters
  plugin-sdk/   Plugin authoring kit (bundled and sandboxed installs)
  shared/       Pure utilities shared by the Workers and the dashboard
  tsconfig/     Shared TypeScript configs
plugins/        Bundled plugins: bangladesh (bKash, SSLCommerz, couriers, places), noor (editorial theme)
scripts/        Dev tooling, deploy pipeline, release and ops checks
docs/           Architecture, capacity, database portability, performance, providers
tests/          Cross-package tests (not in the public repository)
scalius.plugins.json   Lockfile of the plugins compiled into the API Worker (`pnpm plugin`)
```

## Architecture

```mermaid
flowchart LR
    Buyer["Buyer browser"] --> SF["Storefront Worker<br/>Astro SSR"]
    Merchant["Merchant browser"] --> API
    SF -->|"service binding BACKEND_API"| API["API Worker<br/>Hono + dashboard SPA (ASSETS)"]
    API --> DB[("D1, TursoDB, or PostgreSQL")]
    API --> R2[("R2: BUCKET")]
    CRON["Cron every minute"] --> API
    API -.-> EXT["Stripe, SSLCommerz, couriers, email, SMS, WhatsApp, FCM"]
```

- The API Worker serves `/api/v1/*`, Better Auth (`/api/auth/*`), and the built dashboard (`apps/admin-v2/dist`) on the dashboard host.
- The storefront Worker has no database, provider, or URL configuration. It calls the API Worker through `BACKEND_API`, and each page renders from one `GET /api/v1/storefront/batch` call.
- Public reads use dependency validation (DVC), not purges: [packages/core/src/cache-deps/README.md](packages/core/src/cache-deps/README.md).

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) covers domains, layers, the order lifecycle, and invariants.

## Local development

### Prerequisites

- Node.js 24.21 or later in 24 (pinned in `.nvmrc`; run `nvm use`).
- pnpm, at the version pinned in `package.json` `packageManager` (run `corepack enable`).
- Mailpit, the local inbox for email and OTP (`brew install mailpit`). `pnpm dev` starts it; without it the stack runs and its emails are lost.
- A Cloudflare account, only to deploy.

### Setup

```bash
nvm use
pnpm install
pnpm dev:setup
pnpm dev
```

`pnpm dev:setup` writes the two secrets to `apps/api/.dev.vars` and `apps/storefront/.dev.vars` (git-ignored), applies local D1 migrations, and creates a local admin through `/api/v1/setup`. It writes no URLs. The default admin is `admin@local.scalius.test` with password `amber-lantern-4821`. Override it with `--admin-email`, `--admin-password`, `--admin-name`, or `LOCAL_ADMIN_EMAIL`, `LOCAL_ADMIN_PASSWORD`, `LOCAL_ADMIN_NAME`.

`pnpm dev` runs a doctor preflight, starts or reuses Mailpit, applies local D1 migrations (skip with `SCALIUS_SKIP_DEV_MIGRATIONS=1`), points the local Platform settings at the local ports, then starts the API, the dashboard and the storefront, and reports the stack ready only when all three answer. It refuses to start when a port is in use, and stops the whole stack with an error when any service exits. Without `.dev.vars` files, export `SCALIUS_SECRET` and `CREDENTIAL_ENCRYPTION_KEY` instead (agent and CI stacks): Wrangler binds only those two names from the environment. The key is base64 of 32 bytes (`openssl rand -base64 32`, not `-hex`); reuse the same values on every restart, or the saved admin password and stored credentials stop working.

| URL | Service |
|-----|---------|
| `http://localhost:4323/admin` | Dashboard |
| `http://localhost:4322` | Storefront |
| `http://localhost:8787/api/v1/openapi.json` | OpenAPI contract (open it in any OpenAPI viewer; health at `/api/v1/health`) |
| `http://127.0.0.1:8025` | Mailpit inbox |

`pnpm dev:doctor` reports on Node, secrets, database state, and ports without changing anything. Add a profile after you start servers: `dev:doctor:api`, `dev:doctor:admin`, `dev:doctor:storefront`, or `dev:doctor:all`.

### Parallel local stacks

`scripts/dev-ports.mjs` is the one source of the dev ports: `SCALIUS_DEV_API_PORT`, `SCALIUS_DEV_STOREFRONT_PORT`, and `SCALIUS_DEV_ADMIN_PORT` (defaults 8787, 4322, 4323). Never set them as Wrangler `vars`. To run a second stack, give it its own ports and state directory:

```bash
pnpm dev --api-port 8931 --storefront-port 4531 --admin-port 4532 --state /tmp/slot/state
```

`scripts/dev.sh` runs `node scripts/dev-ports.mjs sync-platform` before the API starts. It replaces only unset or loopback Platform origins, so an origin you saved in the dashboard stays, and it records the stack's ports in its state directory. Helpers that attach to a running stack (`dev:admin:*`, `dev:doctor`) take `--state <dir>` (or `SCALIUS_WRANGLER_STATE`) and read the ports from there unless a `SCALIUS_DEV_*_PORT` is set; they never change the running stack's Platform settings. Wrangler's dev registry is machine-wide, so an API on a non-default port runs as `scalius-api-local-<api port>`. The header of `scripts/dev-ports.mjs` lists the other subcommands (`api-worker-name`, `storefront-config`, `verify-binding`).

Every server listens on this computer alone. `pnpm dev --open-to-network` lets other devices in the same network, such as your phone, open the storefront at this computer's address; the API and the dashboard stay closed, so pictures do not load there. Never use it on a machine with a public address.

Every stack shares one local mailbox (Mailpit on `127.0.0.1:8025`). `scripts/dev.sh` reuses it or starts it detached, and no stack stops it; `node scripts/dev-mailbox.mjs stop` does. `pnpm worktree add <name>` generates the worktree's own `.dev.vars` (`scripts/dev-setup.mjs --env-only`), so a stack starts there with its own ports and `--state`.

A relative `--state` is resolved from the repository root. To start one app alone, export the three port variables and an absolute `SCALIUS_WRANGLER_STATE`, run `sync-platform` while the API is stopped, then run `pnpm --dir <app> dev`.

## Commands

Run every command from the repository root.

| Command | Purpose |
|---------|---------|
| `pnpm dev`, `dev:api`, `dev:admin`, `dev:storefront` | Start the full stack, or the API with one app |
| `pnpm dev:setup [--env-only] [--force]` | Create or repair local secrets, migrate, create the admin |
| `pnpm dev:reset [--state <dir>]` | Delete local D1 and R2 state, migrate, recreate the admin |
| `pnpm dev:admin:create`, `dev:admin:reset`, `dev:admin:status` | Manage the local admin |
| `pnpm db:generate` | Generate Drizzle migrations after a schema change |
| `pnpm db:migrate:local`, `db:migrate:remote` | Apply pending migrations to local or remote D1 |
| `pnpm typecheck` | One TypeScript 7 `tsc --build` over every project (project references), the storefront's `.astro` files included |
| `pnpm lint` | Oxlint (no type information, about a second) over the repository (`.oxlintrc.json`), then ESLint for `.astro` files and the dashboard design rules |
| `pnpm test` | Vitest for the whole repository |
| `pnpm test:affected [--list] [--commit <ref>]` | Only the tests a change can break, by what each test loaded, read, listed and spawned on its last run (recorded by every `pnpm test`; without records it runs everything). `--commit` replays one commit (`scripts/test-affected.mjs`) |
| `node scripts/regen-after-merge.mjs [--check]` | Rebuild every generated file after a merge or rebase, then commit the result; run it once with `--install` to enable the keep-one-side merge driver for generated files (`.gitattributes`) |
| `pnpm check:env` | Fail on Wrangler `vars`, bindings outside the allowed set, and a missing `CF_VERSION_METADATA` |
| `pnpm generate:sdk` | Regenerate the agent operation manifest and `@scalius/api-client`; commit the output |
| `pnpm build` | Build every workspace |
| `pnpm plugin <command>` | Create, add, remove, list, and build bundled plugins; `pnpm plugin live-installs on\|off` |
| `pnpm run deploy` | Print the deploy plan; with `--yes`, deploy the API Worker (with the dashboard) and the storefront Worker |
| `pnpm ops:check` | Read-only production API smoke check |
| `pnpm release:check` | Read-only release smoke check: API, dashboard, storefront, discovery files, UCP |

Use `pnpm run deploy`, not `pnpm deploy`, which is a different pnpm command. `pnpm ops:check` and `pnpm release:check` default to the maintainers' hosts. Pass your own URLs ([Verify](#5-verify)).

The root `package.json` lists the other scripts. Their docs: `perf:storefront` and `catalog-scale-seed.mjs` in [docs/STOREFRONT-PERFORMANCE.md](docs/STOREFRONT-PERFORMANCE.md); `capacity:budget` in [docs/HOSTING.md](docs/HOSTING.md); `secret:derive`, `auth:handoff-token`, and `demo:store` in [docs/AUTOMATED-DEPLOYMENTS.md](docs/AUTOMATED-DEPLOYMENTS.md).

## Configuration

A deployment has two installed secrets, no Wrangler `vars`, and every other setting in the dashboard.

### Installed secrets

| Secret | Worker | Purpose | Generate with |
|--------|--------|---------|---------------|
| `SCALIUS_SECRET` | API, storefront | Master secret, identical on both; at least 32 characters | `openssl rand -base64 48` |
| `CREDENTIAL_ENCRYPTION_KEY` | API | AES-256-GCM key for stored provider credentials, plugin secret settings, gift-card codes, licence keys, and webhook secrets; base64 of 32 bytes | `openssl rand -base64 32` |

At entry, each Worker derives every per-purpose secret (session, JWT, service token, agent token pepper, customer session hash key and three opt-in automation keys) from `SCALIUS_SECRET` with HKDF-SHA256 (`packages/shared/src/runtime-secrets.ts`). Derived values are never installed, stored, or logged.

Without `SCALIUS_SECRET`, the API answers every request with `503 runtime_secret_missing`, except `/api/v1/health`, `/api/v1/readyz`, and `/api/v1/meta`.

- Rotating `SCALIUS_SECRET` rotates every derived secret. Admins sign out, service tokens stop verifying, and agent credentials need reissue. Data encrypted with `CREDENTIAL_ENCRYPTION_KEY` survives.
- Rotating `CREDENTIAL_ENCRYPTION_KEY` makes everything encrypted with it unreadable. Re-enter every provider credential in the dashboard. Staff password hashes are keyed with this key too, so staff cannot sign in with their passwords afterwards: send each one a password reset.

### Platform settings

Public origins are database-backed settings, not environment variables. The API Worker composes `env.STOREFRONT_URL`, `env.PUBLIC_API_BASE_URL`, `env.BETTER_AUTH_URL`, `env.R2_PUBLIC_URL`, `env.CDN_DOMAIN_URL`, and `env.CORS_ALLOWED_ORIGINS` from them at entry (`apps/api/src/runtime/runtime-env.ts`). Never configure those names in Wrangler or `.dev.vars`.

| Setting | Dashboard location | Purpose |
|---------|--------------------|---------|
| Store address (`storefrontUrl`) | Settings > Store details > Web addresses | Canonical storefront origin (links, sitemaps, feeds) |
| Server address (`apiUrl`) | Same | Public API origin for browsers and payment providers |
| Dashboard address (`dashboardUrl`) | Same | Dashboard origin; may carry a path prefix such as `/dashboard` |
| Image address (`mediaUrl`) | Same | Public base URL of the media bucket's custom domain |
| Shared sign-in domain | Settings > Advanced > Sign-in and access | `Domain` of customer session cookies across subdomains |
| Sites allowed to call your store | Same | Extra CORS origins for credentialed API requests |
| Setup key for the first admin | Same | Gates `POST /api/v1/setup` behind a derived token |
| Single sign-on | Same | Identity handoff (issuer, audience, JWKS URL, password sign-in lock) |

Single sign-on is an opt-in contract ([docs/AUTOMATED-DEPLOYMENTS.md](docs/AUTOMATED-DEPLOYMENTS.md)); leave it off for a hand-installed store. The first-admin setup key is on for a new store everywhere but local development, so nobody else can claim it first. `GET /api/v1/platform` returns the four origins and the two opt-in flags (`Cache-Control: no-store`). `GET /api/v1/readyz` reports a `platform_config` problem until all four origins are set.

Provider and integration settings live in the dashboard under Settings > Payments, Shipping and delivery, Notifications and Integrations.

### Database provider

D1 is the default and is bound in the committed Wrangler config. Expect more than about 2,000 orders a day? Start on PostgreSQL: a D1 database holds 10 GB, about a year of orders at that rate ([estimate](docs/HOSTING.md#database-size)). For another provider, install these secrets on the API Worker:

- TursoDB: `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`.
- PostgreSQL: `POSTGRES_DATABASE_URL`, or bind `HYPERDRIVE` with query caching disabled (`--caching-disabled`).
- `DATABASE_PROVIDER` (`d1`, `turso`, or `postgres`) pins the provider. It is required when both Turso and PostgreSQL credentials are installed.

One command moves a live store from D1 to PostgreSQL, `pnpm store:move`. Never swap the credentials yourself: [docs/DATABASE-PORTABILITY.md](docs/DATABASE-PORTABILITY.md).

## Deployment

### 1. Create the Cloudflare resources

The committed `apps/api/wrangler.jsonc` and `apps/storefront/wrangler.jsonc` hold the names and IDs of the maintainers' account. Create each resource in your account and replace them.

| Resource | Worker | Binding |
|----------|--------|---------|
| D1 database (`migrations_dir` is `packages/database/migrations`) | API | `DB` |
| R2 bucket (media under `media/`, sealed agent artifacts under `private/agent-artifacts/`) | API | `BUCKET` |
| Strict rate limiter, 5 per 60 s | API | `RL_STRICT` |
| Standard rate limiter, 6,000 per 60 s | API and storefront | `RL_STANDARD` |
| Email sending | API | `EMAIL` |
| Service binding to `scalius-api` | Storefront | `BACKEND_API` |
| Static assets (`apps/admin-v2/dist`) | API | `ASSETS` |

- Rate limit counters are account-wide per `namespace_id`: use your own IDs, and the same `RL_STANDARD` ID in both configs.
- The deploy sets up the other bindings, so there is nothing to create: the `REALTIME_HUB` Durable Object (API), the Analytics Engine datasets `AGENT_METRICS` (API) and `RUM` (storefront), and with `--capacity standard` the Worker Loader `LOADER` on both Workers, for apps added while the store runs.
- Leave `placement` in the API config as it is: each deploy runs the API beside your database, or where Cloudflare chooses when it cannot tell the region. `--api-region aws:eu-central-1` names one yourself.
- Both Workers set `workers_dev: false`, so each needs a custom domain. The storefront declares its domain in `routes`. The API host and the dashboard host are attached to `scalius-api` in step 2.
- Attach a public custom domain to the media bucket. On that hostname, add a WAF rule that blocks `starts_with(url_decode(http.request.uri.path), "/private/")` (decoded, because the bucket also opens `private%2F…`): the bucket also holds purchased files and buyers' uploads. The deploy and `pnpm ops:check` fail until the rule answers 403. Add an R2 lifecycle rule that deletes `private/agent-artifacts/` objects after one day, as a backstop for the cron cleanup.
- Keep the Wrangler configs to bindings only.

### 2. Install the secrets

Wrangler prompts for each value and writes nothing to disk.

```bash
pnpm --dir apps/api exec wrangler secret put SCALIUS_SECRET
pnpm --dir apps/api exec wrangler secret put CREDENTIAL_ENCRYPTION_KEY
pnpm --dir apps/storefront exec wrangler secret put SCALIUS_SECRET
```

Wrangler offers to create each Worker, because none is uploaded yet: accept. Then attach the API host and the dashboard host to `scalius-api` as custom domains in the Cloudflare dashboard. Do it before the deploy, which checks the API at `--api-url` and stops when nothing answers there.

### 3. Deploy

```bash
pnpm run deploy --api-url https://api.example.com --storefront-url https://shop.example.com        # the plan: changes nothing
pnpm run deploy --api-url https://api.example.com --storefront-url https://shop.example.com --yes  # deploy
```

Without `--yes` the script prints what it would do (account, Workers and their serving versions, pending migrations, the commit) and exits. It deploys only a committed tree (`--allow-dirty` overrides) and tags each Worker version with the commit, which `/api/v1/meta`, the storefront's `/health` and `pnpm release:check` report.

The pipeline runs these steps in order:

1. Typecheck (`scripts/typecheck.mjs`: one TypeScript project-reference build, then the storefront's Astro check).
2. Build all workspaces (the dashboard first, because it is the API Worker's static assets), then run the dist secret and build canary checks.
3. Apply D1 migrations. For TursoDB or PostgreSQL, run a read-only schema check instead: add `--database-provider turso|postgres --database-target-host <host>` ([docs/DATABASE-PORTABILITY.md](docs/DATABASE-PORTABILITY.md)).
4. Deploy the API Worker, then the storefront Worker, and verify each one live.

| Option | Effect |
|--------|--------|
| `--only api` or `--only storefront` | Deploy one Worker (`pnpm run deploy:api`, `deploy:storefront`) |
| `--capacity standard` | For a host that allows more than the smallest: its CPU limit, larger limits and live installs. The default is `small` ([docs/HOSTING.md](docs/HOSTING.md)) |
| `--no-live-installs` | Apps arrive only by a deploy (live installs are on wherever the host supports them) |
| `--yes` | Required for anything that changes Cloudflare (a deploy, `--migrate-only`) |
| `--allow-dirty` | Deploy a tree with uncommitted or untracked changes (the version tag gets `-dirty`) |
| `--dry-run` | Typecheck, build, run the dist checks and `check:env`, and bundle each Worker with its generated Wrangler config (`wrangler deploy --dry-run`); uploads nothing |

The Wrangler configs carry no `vars`, so the script learns your origins from its arguments:

| Origin | Resolution order |
|--------|------------------|
| API | `--api-url` or `SCALIUS_API_URL` |
| Storefront | `--storefront-url` or `SCALIUS_STOREFRONT_URL`, then the `custom_domain` route in `apps/storefront/wrangler.jsonc`, then the Platform `storefrontUrl` read from the API |

Without an API origin, a deploy that must migrate a store with data refuses. Any other deploy succeeds but skips live `/health` and `/readyz` verification and warms only the static storefront paths, not the product and category paths read from the API. The script warns when the deploy target and the Platform `storefrontUrl` differ.

### 4. Complete Platform settings

1. Open the dashboard and create the first admin at `/auth/setup` with the setup key the deploy printed (or `pnpm secret:derive --purpose admin-setup`). A new store asks for it, so nobody else can claim the store first.
2. Fill the four web addresses in Settings > Store details.

Until you do, `/api/v1/readyz` reports a `setup` reason (`platform_config` in the operator's read). The storefront's credentialed features (cart, customer sign-in) fail, because CORS and cookie settings derive from these origins.

### 5. Verify

`/api/v1/readyz` tells anyone only ready or not and the class of what failed; the readiness token (`pnpm secret:derive --purpose ops-readiness`, which unlocks nothing else) in `X-API-Token` gets every check's detail. `ops:check`, `release:check` and the deploy send it when `SCALIUS_SECRET` is exported in the shell.

```bash
curl https://api.example.com/api/v1/readyz
curl -H "X-API-Token: $(pnpm -s secret:derive --purpose ops-readiness)" https://api.example.com/api/v1/readyz
curl https://api.example.com/api/v1/meta
pnpm ops:check --api-base-url https://api.example.com
pnpm release:check --api-base-url https://api.example.com --storefront-url https://shop.example.com --dashboard-url https://dashboard.example.com
```

`GET /api/v1/meta` reports the release, the supported API majors, the database provider, and whether the applied schema matches this build. Add `--skip-wrangler` to either check to skip the Wrangler deployment proof.

### 6. Upgrade

Take the new release, keep your Wrangler names and IDs, commit, and run the same deploy command, `--api-url` included.

- When the release has database migrations, the store pauses for a few minutes: the API answers 503 while the deploy records a recovery point (D1 Time Travel), migrates and checks the new code. Pick a quiet hour.
- When a step fails, the store stays paused so that no order is lost, and the deploy prints what to do: fix the cause and deploy again, or go back with the commands it prints. Each deploy leaves a receipt in `~/.scalius/deploy-receipts/`: keep a copy.
- `node scripts/deploy.mjs --check-upgrade --api-url <api origin>` checks an upgrade first and changes nothing.
- Rolling back only the Worker after a migration puts old code on the new schema. Restore the database with it.

## Troubleshooting

| Problem | Fix |
|---------|-----|
| Port in use on `pnpm dev` | The wrapper prints the port, PID, and command. Stop that process and rerun |
| Forgot the local admin password | `pnpm dev:admin:reset` |
| Local sign-in loops | `pnpm dev:admin:reset`, then `pnpm dev:setup --env-only` (add `--force` when the shared local secrets differ) |
| Local D1 errors | `pnpm dev:reset` |
| `503 database_migration_in_progress` | An upgrade is running, or one failed and kept the store paused. Read the last receipt in `~/.scalius/deploy-receipts/`, then deploy again |
| `503 runtime_secret_missing` | `SCALIUS_SECRET` is missing or shorter than 32 characters. Run `wrangler secret put SCALIUS_SECRET`, or `pnpm dev:setup --env-only` locally |
| `/api/v1/readyz` reports `platform_config` | Set the missing origins in Settings > Store details |
| Cart or sign-in fails with CORS or cookie errors | The Platform origins are wrong or unset |
| Provider credentials do not decrypt | `CREDENTIAL_ENCRYPTION_KEY` changed. Re-enter the credentials in the dashboard |
| `pnpm check:env` fails | Delete the Wrangler `vars` block or the extra binding. URLs belong in Platform settings; secrets use `wrangler secret put` |
| Stale SDK types | Run `pnpm generate:sdk` |

## Documentation

| Document | Covers |
|----------|--------|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Domains, layers, runtime configuration, order lifecycle, invariants |
| [docs/HOSTING.md](docs/HOSTING.md) | Capacity, every limit and how to set your own, live installs |
| [docs/AUTOMATED-DEPLOYMENTS.md](docs/AUTOMATED-DEPLOYMENTS.md) | Opt-in contracts for managed installs |
| [docs/DATABASE-PORTABILITY.md](docs/DATABASE-PORTABILITY.md) | Databases, and moving a store to PostgreSQL |
| [docs/STOREFRONT-PERFORMANCE.md](docs/STOREFRONT-PERFORMANCE.md) | Page render path, per-page budgets, `pnpm perf:storefront` |
| [docs/PERFORMANCE-RELEASE.md](docs/PERFORMANCE-RELEASE.md) | Release performance baseline |
| [packages/shared/src/storefront-theme.md](packages/shared/src/storefront-theme.md) | Storefront theme document and the online store builder |
| [docs/delivery-providers/README.md](docs/delivery-providers/README.md) | Pathao and Steadfast contracts |
| [docs/PLACES.md](docs/PLACES.md) | The place directory, its datasets and their import |
| [docs/MARKETS-DESIGN.md](docs/MARKETS-DESIGN.md) | Markets, currencies, prices, channels, addresses, tax and translations: the decisions |
| [apps/admin-v2/README.md](apps/admin-v2/README.md), [apps/admin-v2/DESIGN.md](apps/admin-v2/DESIGN.md) | Dashboard app and design rules |
| [apps/storefront/README.md](apps/storefront/README.md) | Storefront app |
| [packages/plugin-sdk/README.md](packages/plugin-sdk/README.md) | Plugin authoring |
| [packages/cli/README.md](packages/cli/README.md) | The `scalius` CLI |
| [packages/database/README.md](packages/database/README.md) | Schema, migrations, providers |

## Contributing, security, conduct

- [CONTRIBUTING.md](CONTRIBUTING.md): issue forms and contribution policy
- [SECURITY.md](SECURITY.md): report a vulnerability
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
