# Automating one install

Contracts for an installer that sets up, upgrades or fronts a store without a person at a terminal. A manual install needs none of them. Every contract:

- is off by default, except the first-admin setup key, which a new store has on;
- works on D1, TursoDB and PostgreSQL;
- adds no Wrangler `vars` and no installed secret. Every key is derived from `SCALIUS_SECRET`, every flag is a field of the `platform` settings document;
- never logs, echoes or returns a derived secret from a Worker.

| Field | Dashboard location |
|-------|--------------------|
| `setupTokenRequired` | Settings > Advanced > Sign-in and access > "Require a setup key for the first admin" |
| `identityHandoff` (`enabled`, `issuer`, `audience`, `jwksUrl`, `localLoginDisabled`, `name`, `signInUrl`) | Settings > Advanced > Sign-in and access > "Single sign-on" |
| `dashboardUrl` | Settings > Store details > Web addresses > "Dashboard address" |

Through the API, send `PUT /api/v1/admin/settings/platform` with the fields to change and the `expectedRevision` that the `GET` returned. A stale revision is a 409. The public `GET /api/v1/platform` (no-store) returns the four origins, `setupTokenRequired` and the `identityHandoff` object.

## Deriving the keys

```bash
printf %s "$SCALIUS_SECRET" | pnpm secret:derive --purpose admin-setup --stdin
```

| Purpose label | Used for |
|---------------|----------|
| `admin-setup` | the `X-Scalius-Setup-Token` header value |
| `front-proxy` | the HMAC key that signs forwarded host, proto and client IP |
| `identity-handoff` | the HS256 key that signs dashboard handoff tokens |
| `ops-readiness` | the token that shows every check of `/api/v1/readyz`, and unlocks nothing else |

The tool reads the master secret from a hidden prompt, `--stdin` or `--from-env`, never as an argument, and derives only these purposes: every other key is a Worker's alone. `--json` prints the name, purpose and value. Rotating `SCALIUS_SECRET` rotates them all.

## 1. Gated first-admin setup

`POST /api/v1/setup` claims a new store's first account. It also requires the derived token, unless the saved Platform settings say `"setupTokenRequired": false`; settings written without that field still require it. Local development (a loopback request origin) never asks for it.

```text
POST /api/v1/setup
X-Scalius-Setup-Token: <derived admin-setup value>
```

- `pnpm run deploy` prints the token after the API deploy while the store has no admin, derived from `SCALIUS_SECRET` in its environment or typed at a hidden prompt.
- The endpoint answers 403 when an administrator exists, or the token is wrong or missing, and 503 when the Worker cannot derive the token: it never falls open. It is rate limited, and a rejected attempt logs only the client's network (/24 or /48).
- `GET /api/v1/setup` returns `{ adminExists, setupTokenRequired }`.

## 2. Trusted external identity handoff

When your identity provider owns administrator identity, administrators hold no second password. The dashboard accepts a short-lived signed token, creates a normal session from it and writes an audit row.

Set `identityHandoff.issuer` and `audience` (and `jwksUrl` for asymmetric signing), then `enabled`. Optional:

| Field | Meaning |
|-------|---------|
| `name` | What staff read: "Sign in with {name}". At most 40 characters |
| `signInUrl` | The `https` address where signing in begins. The sign-in page then offers a button to it beside the password fields |
| `localLoginDisabled` | Turns off password sign-in. It works only while the handoff is enabled, so a store cannot lock itself out |

| Endpoint | Method | Effect |
|----------|--------|--------|
| `<dashboardUrl>/api/auth/handoff?token=...&return=...` | GET | Verify the token, upsert the administrator, create a session, redirect to the dashboard page `return` names, else to `<dashboardUrl>/admin` |
| `<dashboardUrl>/api/auth/handoff/revoke` | POST | Body `{ "token": "..." }`. Revoke all sessions of that administrator and optionally suspend the account |

- The signed token is the credential; no session is needed. Each endpoint allows 60 requests a minute per address.
- The revoke response is `{ userId, sessionsRevoked, suspended, suspensionRefused }`. Revocation never suspends the store owner (`suspensionRefused: "store_owner"`). A refusal is `{ code, message }`: 404 `HANDOFF_DISABLED` or `HANDOFF_USER_NOT_FOUND`, otherwise 401.

### The page somebody wanted

The button opens `signInUrl` with `return`, the dashboard page that was asked for (`/admin/orders/1001?tab=notes`; missing when there was none). Keep it while the person signs in and hand it back unchanged as `return` on the handoff address. The dashboard follows it only when it is a page of its own, so never follow it yourself.

### When a handoff is refused

`GET /handoff` always answers 302: a person never reads an API answer. A refusal leads to `<dashboardUrl>/auth/login?refused=<reason>`, with `next` when `return` was a good page, and the page says what to do:

| `refused` | When |
|-----------|------|
| `expired` | The token ran out, was used before, or is older than the person's last revoke |
| `suspended` | The store's own team suspended the person |
| `unavailable` | The store could not answer just now: too many at once, a fault, or your keys could not be read |
| `failed` | Everything else, a disabled handoff included |

Which it was, the Worker's log says (`[auth] handoff refused`, with the code) and, for a token you signed, the audit row (`rejected:<code>`).

### Token contract

HS256 tokens use the derived `identity-handoff` key. With a `jwksUrl` set, the Worker instead accepts RS256, PS256, ES256 and EdDSA tokens verified against that JWKS, and rejects HS256.

| Claim | Required | Meaning |
|-------|----------|---------|
| `iss`, `aud` | yes | Must equal the configured issuer and audience |
| `iat`, `exp` | yes | `exp - iat` must be 1 to 120 seconds. The Worker allows 30 seconds of clock skew |
| `jti` | yes | At least 8 characters. Single use |
| `purpose` | yes | `dashboard-handoff` to sign in, `dashboard-revoke` to revoke |
| `email` | yes | The administrator's address. If `email_verified` is present, it must be `true` |
| `role` | sign-in | `owner` grants store-owner authority. Any other value must equal an existing dashboard role name |
| `sub` | no | Your lasting id of the person. With it, somebody who changed their address with you keeps their account here |
| `name` | no | Display name for a new administrator, who may change it here |
| `amr` | no | How they signed in with you, a list of strings (RFC 8176). Without `otp` in it, the dashboard asks for its own code where the person has two-step verification on here or the store requires it. With `otp`, or without the claim, it does not |
| `suspend` | revoke | `true` also suspends the account |

To mint an HS256 token (`--help` lists the options, `--mode revoke` and `--suspend` among them):

```bash
pnpm auth:handoff-token \
  --issuer https://id.example.com --audience scalius:my-store \
  --email operator@example.com --role owner \
  --dashboard-url https://shop.example.com/dashboard --from-env
```

### What a handoff does

- It upserts the administrator by e-mail. The token's role replaces an existing administrator's authority, and the forced password change and 2FA enrollment flags clear.
- The session counts as two-factor verified, unless `amr` says otherwise.
- A suspension that your own revoke set (`suspend: true`) ends when you send the same person again with a valid token. One that the store's team set does not, and a revoke never takes it over.
- A revoke ends every token minted before it: `iat` must not be before the second of the revoke, so keep your clock right.
- Inserting the audit row (`admin_identity_handoff_events`, unique on the hash of `purpose` and `jti`) is the replay guard. It records the outcome, client IP, user agent and token expiry, and is deleted 90 days after the token expired. Failed tokens leave no row.

### Whose password is where

Somebody who comes by your service has one password, and it is with you. Somebody the store invited under Settings > Team has a password of the store. The sign-in page offers both and says which is whose.

- While the handoff is enabled, nobody whose only way in is your service gets a password in the store. "Forgot password?" answers everybody alike, and mails them how they get in, with a button to `signInUrl`.
- A store that nobody has opened yet shows the button too, with a `signInUrl`, instead of the form for the first admin.
- **My account** says that their password and two-step verification are with you, and links to the front page of `signInUrl`'s site. Let people change both there.
- Once the handoff is disabled, "Forgot password?" mails them a link like everybody: it is how they get in when a store moves away.

## 3. Compatibility discovery

`GET /api/v1/meta` answers before an installer commits to anything, also while `SCALIUS_SECRET` is missing and during a migration freeze. It reads no merchant data and is `no-store`. `data` holds:

| Field | Meaning |
|-------|---------|
| `platform` | `{ name: "scalius-commerce", version, commit }`: the release (an app manifest's `minPlatformVersion` is checked against it) and the commit the Worker was deployed from, or null |
| `api` | `{ current, supportedMajors, basePath, openapi }` |
| `database.provider` | `d1`, `turso`, `postgres`, or `null` when the provider configuration is incomplete |
| `database.schema` | `expected` and `applied` (`{ version, name }`: the newest migration the build requires, and the highest row in the store's ledger or `null`), `status`, and `detail` when `unavailable` |
| `automation` | `setupTokenRequired`, `identityHandoffEnabled`, `localLoginDisabled`, `dashboardBasePath` (`""` at a host root), `frontProxySignature` (`"v1"`) |

`status` is `current`, `behind` (migrations are pending; also an empty ledger), `ahead` (the database is newer than this build), `diverged` (a shared revision differs by name or content hash; never resolve this by applying more migrations) or `unavailable`.

## 4. Dashboard under a path prefix

Set `dashboardUrl` to an origin plus a lowercase path prefix, for example `https://shop.example.com/dashboard`, to serve the dashboard from a path on another host.

- The prefix has at most 4 segments of lowercase letters, digits and single hyphens, with no query and no fragment. It is a runtime value: one build serves any prefix. `vite dev` ignores it.
- The front proxy must route `<prefix>/*` on that host to the API Worker, which serves `<prefix>/api/v1/*` as the normal API.
- Once `dashboardUrl` is set, only its host serves the dashboard. On that host, a request outside `/api/v1` and outside the prefix gets a 308 to the prefixed path (GET and HEAD) or a 404 (other methods). Other hosts answer 404 outside `/api/v1`, except on loopback.
- Route the domain (or the prefix) before you save it: a new `dashboardUrl` is saved only once it opens this store's dashboard. The API sends a challenge to `<dashboardUrl>/api/dashboard-proof`; until the right store answers, the save is a 409 `dashboard_address_unproven` and the address in use stays.
- While the dashboard and the storefront share an origin (or the storefront origin is unknown), the first prefix segment is reserved: the pages API refuses a CMS page with that slug, and the storefront redirects a visitor there to the dashboard (302).

## 5. Trusted front-proxy headers

Behind a routing Worker or reverse proxy, every Worker sees the proxy's host and address. Both Workers honor `X-Forwarded-Host`, `X-Forwarded-Proto` and `X-Forwarded-For` only with a valid signature, so an unsigned or stale header cannot move a canonical URL, pass a cookie-origin check or change a rate-limit identity.

```text
X-Scalius-Proxy-Signature: v1,t=<unix seconds>,s=<base64url HMAC-SHA256>
```

The HMAC key is the derived `front-proxy` key. The signed text is these six lines, joined by newlines, with no trailing newline:

```text
v1
<unix seconds>
<proto>           http or https
<host>            public host[:port], lowercase
<pathname>        the request path as forwarded, no query string
<client ip>       first address in X-Forwarded-For, or empty
```

The Worker rejects a timestamp more than 300 seconds from its own clock, an unknown proto, an invalid host, or a signature that does not match. On success it takes the forwarded proto and host as the request's own, and the forwarded client address when that is a valid IP.

## 6. Remote migrations without Wrangler

An installer that applies migrations over the D1 HTTP API must do what `wrangler d1 migrations apply` does, the `d1_migrations` ledger rows included, so that a later Wrangler run finds nothing to apply. `pnpm --filter @scalius/database migration-plan` prints the statements and ledger rows of every file as JSON; [packages/database/README.md](../packages/database/README.md) has the format and the rules. Compare it with the schema block of `GET /api/v1/meta` to decide whether anything needs applying.

## 7. A starting catalogue

`pnpm demo:store` turns a SQLite database that holds a catalogue into a seed bundle, so a new store can start with products without the admin API.

```bash
pnpm demo:store --export ./bundle --source-db ./store.sqlite --media-source-dir ./objects
```

- It needs no credential and no network. It copies 16 catalogue tables and nothing else, so no order, customer, admin, session, settings or credential row reaches a bundle. Two exports of the same database are byte-identical, and `bundle.json` holds the digests. The header of `scripts/demo-store.mjs` describes the files.
- It refuses instead of repairing, and names the rows in the way: another schema revision, reserved stock or order lines on the exported catalogue, a foreign key that points outside the export, or a bad media key or file.
- To load a bundle, run `seed.sql` against a freshly migrated, empty catalogue at the same schema revision, with `PRAGMA foreign_keys = ON`. It is one transaction, so a load over existing rows rolls back.
- For a new release, migrate the source file, clear what the migrations assigned from tables the bundle leaves out (`UPDATE products SET free_delivery = 0, shipping_profile_id = NULL`), then export again.

## 8. Checking a fresh store locally

`pnpm fresh-store:check --state <dir>` runs against a local stack started on a never-used state directory (`pnpm dev --state <dir>`) and checks what a new deployment gives a merchant: schema, first-admin gate, defaults, store setup, readiness, built-in apps, sample products and the storefront home. The script's header lists the steps and options.
