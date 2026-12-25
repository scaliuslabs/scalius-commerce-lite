# @scalius/plugin-sdk

The SDK for Scalius apps (plugins), for plugin authors. An app declares what it may do (the manifest) and writes the handlers the platform calls. Workspace imports use source; the package build emits portable JavaScript and declarations for publishing.

This README is the quick start. The full reference ships with the package in [`docs/`](docs/README.md): the platform and app lifecycle ([apps.md](docs/apps.md)), the checkout functions, ports and stable app API ([commerce-hooks.md](docs/commerce-hooks.md)) and storefront components ([storefront.md](docs/storefront.md)). Building a theme? Start with [Build a theme](docs/themes.md): the rules that make it work on any store, not only yours. AI coding tools can read [docs/llms.txt](docs/llms.txt), and every scaffolded app carries an `AGENTS.md`. Deciding whether to build on Scalius for years? Read [What we promise](docs/promise.md) first.

## Quick start

An app is an ordinary npm package that depends on `@scalius/plugin-sdk`. It can live in its own repository; it does not need a clone of Scalius to build or test.

The SDK carries its own CLI, `scalius-plugin`: the same commands `pnpm plugin` runs in a Scalius checkout (`create`, `validate`, `build`, `preview`, `dev`, `pack`, `verify`, `keygen`, `index`), built into the package with the platform contract they check against. An app runs it from the SDK it installed, so validating, previewing and packing need no checkout; only adding the app to a store you run does. `npx scalius-plugin --help` lists the commands.

`@scalius/plugin-sdk` is not on the npm registry yet. `pnpm plugin create` with a `--dir` outside this repository packs this checkout's SDK (`pnpm pack`, the published layout: `dist/` with declarations and the CLI, no workspace dependencies) into the app's `vendor/` folder, and the app depends on `"@scalius/plugin-sdk": "file:vendor/scalius-plugin-sdk-<version>.tgz"`. Keep the tarball in the app's repository so a clone installs it too. The command prints these steps with your paths (here the checkout is `~/scalius`):

```sh
pnpm plugin create acme.tally --dir ~/code/acme-tally   # from a Scalius checkout
cd ~/code/acme-tally && npm install                     # the SDK build with its scalius-plugin CLI, TypeScript and Vitest
npm test                                                # the harness: the platform's runtime, in memory
npm run typecheck
npm run validate                                        # every check a store makes, including the storefront render
npm run preview                                         # dist/preview.html on a sample, an empty and another store
npm run pack -- --key <folder>                          # dist/ and the signed upload ZIP
npm run verify                                          # check the ZIP the way a store checks an upload
npx scalius-plugin add --scalius ~/scalius              # install it in the store pnpm dev runs (it reloads by itself)
```

The scaffold's npm scripts (`validate`, `build`, `preview`, `dev`, `pack`, `verify`) run `scalius-plugin` on the app; `npx scalius-plugin keygen ~/.scalius-keys` makes the Ed25519 signing key `--key` takes (once). An app made with the SDK's own CLI (`npx scalius-plugin create acme.other --dir ../acme-other`) vendors the same SDK build that CLI runs from. The checkout's `pnpm --dir ~/scalius plugin validate ~/code/acme-tally` gives the same answers, and packs an app to the same bytes.

### Upgrade the SDK

The SDK is versioned with the platform: Scalius 2.0.0-rc.3 ships `scalius-plugin-sdk-2.0.0-rc.3.tgz`, and each release a new file name, so npm installs it afresh instead of keeping the old build from its lockfile. To move an app to a newer SDK:

1. Pack the new SDK into the app's vendor folder (from a checkout of the release; its `dist/` is built first):

   ```sh
   pnpm --dir ~/scalius/packages/plugin-sdk pack --pack-destination ~/code/acme-tally/vendor
   ```

2. Point `package.json` at the new file (`"@scalius/plugin-sdk": "file:vendor/scalius-plugin-sdk-<new version>.tgz"`), delete the old tarball, and run `npm install`. Commit the new tarball, `package.json` and `package-lock.json` together.
3. Run `npm test`, `npm run typecheck` and `npm run validate`. `validate` warns when the installed SDK is not the one `package.json` names (npm install was skipped), and when it was built from other sources than the tools expect: the checkout's sources for `pnpm plugin`, or the SDK build `scalius-plugin` came with.

### Moving off a copied toolchain

Before the SDK had its CLI, an app outside a checkout had to copy Scalius' authoring scripts (`plugin-build.mjs`, `plugin-validate.mjs`, `plugin-registry.mjs`, `plugin-dev.mjs`) and bundle the contracts beside them, usually in `vendor/toolchain/` with a refresh script and a wrapper CLI. Those copies assume a checkout's layout and break when the SDK changes. To move to the SDK's CLI:

1. Upgrade the SDK as above (2.0.0-beta.5 or later: `npx scalius-plugin --version` answers).
2. Delete the copies: the toolchain folder (`vendor/toolchain/`), the script that refreshes it, and the wrapper that imports from it (keep anything of your own, such as a ZIP check for your release process).
3. Point the npm scripts at the CLI: `"validate": "scalius-plugin validate"`, `"build": "scalius-plugin build"`, `"preview": "scalius-plugin preview"`, `"dev": "scalius-plugin dev"`, `"pack": "scalius-plugin pack"` (a `zip` script can run the same) and `"verify": "scalius-plugin verify"`. Flags are the same: `npm run pack -- --key <folder> --developer <name>`, `npm run preview -- --store empty --fixture <json>`.
4. Drop `esbuild` from your own dependencies unless your code uses it: the SDK brings the version its CLI needs.
5. Run `npm install`, `npm run validate` and `npm run pack`, and check the packed fingerprint against your last release before you publish.

The scaffold writes `package.json` (no workspace protocol), its own `tsconfig.json`, `src/index.ts` (manifest and handlers: an event, an object, an admin page and a data update), `src/index.test.ts`, with `--storefront` also `src/storefront.tsx` (a section) and its test, an `AGENTS.md` for AI coding agents (with a `CLAUDE.md` pointing to it) and a `.gitignore` that keeps `*.pem` out of version control. `pnpm plugin create <vendor.name> --theme` writes the theme starter instead: a template, a section, header, footer and card skins, an island, a stylesheet, placeholder art and tests on three fixture stores ([Build a theme](docs/themes.md)). Inside this repository, `--dir plugins/<name>` (the default) makes a workspace package instead.

## Install and activate an app locally

How a new app reaches a store you run with `pnpm dev` (on a deployed small capacity store the same steps work, with `pnpm run deploy` after step 2):

1. `pnpm --dir ~/scalius plugin validate <app>` passes.
2. `pnpm --dir ~/scalius plugin add <app>`, from anywhere. `<app>` is the app's folder, wherever it lives, or what `pnpm plugin pack` wrote: the upload ZIP or the `dist` folder. An app outside the checkout is packed, checked as `verify` checks it, and installed as compiled code in `installed-apps/<vendor>-<name>/`, the way a registry release is; an app already under `plugins/` is used where it is. Either way `add` records it in the checkout's `scalius.plugins.json` and regenerates the Workers' generated app registries. Commit all of it, `installed-apps/` included: `pnpm run deploy` refuses a checkout with uncommitted files.
3. A running `pnpm dev` picks the generated files up by itself: both Workers reload in a few seconds, with no restart.
4. Open the dashboard: Apps. The app is listed as installed, not active: nothing of it runs yet. The Apps page and the scheduled tick sync bundled apps into the database.
5. As a Super Admin, open the app and fill its required settings (activation refuses with `installation_settings_incomplete` until they are filled; optional ones can wait).
6. Review the access it asks for (scopes, hosts, storefront parts) and activate it. Its data updates run, then `lifecycle.activate`. Its storefront sections, components and skins are then offered in the theme editor.
7. After a code change: `pnpm plugin add <app>` again (or `pnpm plugin build <plugin id>` for an app under `plugins/`). Never edit a file in `installed-apps/`: each build and deploy compares them with what was added (`pnpm plugin check`) and stops on a changed one. A new version runs at once with the access already approved; what it newly asks for stays off until a Super Admin approves it.

At small capacity every app is bundled into the store's Worker, so an app is added with `pnpm plugin add` on the operator's checkout, not uploaded on the Apps page (the page says so).

On a store with live installs, skip steps 2 and 3: upload the ZIP that `pnpm plugin pack` wrote on the Apps page. An unsigned upload, or one signed by a developer the store does not trust yet, installs only after a Super Admin chooses to trust the developer or to install the unsigned app.

The developer key an app was installed with stays its signer: a registry or uploaded update signed by another key is refused (an app installed unsigned has no developer yet: its first signed update waits until a Super Admin accepts the developer who signed it). To move an app to another developer, uninstall it keeping its data and install the new release. App ids under `scalius.*` are reserved for apps bundled with Scalius; a registry or upload install of one is refused.

Real apps in the Scalius repository's [`plugins/`](https://github.com/scaliuslabs/scalius-commerce-lite/tree/mono-repo/plugins): `bangladesh` (bKash, Nagad and SSLCommerz payments, SMS, courier history, couriers and place seeding, one feature per service) and `noor` (a theme of skins).

Complete examples ship with this package in [`examples/`](examples/README.md) (`node_modules/@scalius/plugin-sdk/examples` in an app): `pos` (a point of sale on its own sales channel, with a quote before taking money), `reviews` (an idempotent review import and moderation), `cart-recovery` (one consented reminder for an abandoned checkout), `delivery-slots` (dated slots offered from a list read, and a hold on the last place), `pixel` (buyer events to an analytics collector) `chat` (a WhatsApp, Messenger and LINE provider for the inbox) and `marketplace` (seller payouts through a payout provider, and reversals after a refund). Each is an app folder with its tests, built only on this SDK. The contract's tables and schemas are in `@scalius/plugin-sdk/manifest`.

## Extension points

| Point | Declare | Implement |
| --- | --- | --- |
| Events | `events` | `events[topic](event, ctx)` |
| Checkout functions | `functions: [{ point, … }]` | `functions[point](input, settings)` |
| Providers | `providers.<port>` | `define<Port>Provider({ … })` |
| Admin routes, pages, cards, actions, widgets | `routes.admin`, `admin.*` | `routes.admin[name]` with `ui.*` |
| Admin list columns and filters | `admin.listColumns` | object records or your custom fields (no code) |
| Order timeline entries | `admin.timeline` | `ctx.timeline.add(…)` |
| Order corrections (contact and addresses, before anything ships) | `write_orders` and the `read_customer_*` scope of each contact field set | `orders.update` with `expectedRevision`: the order page's own edit, its address rules and timeline line; lines and money stay as placed |
| Order risk and holds (after commit) | `events: ["order.created"]`, `write_orders` | `ctx.orders.assessRisk(…)`, `ctx.orders.hold(…)`, and `ctx.orders.release({ orderId, expectedRevision })` (or `orders.release_hold`) for an approval flow: only the app's own hold |
| Objects and custom fields | `objects`, `customFields` | `ctx.objects`, `ctx.customFields` |
| Buyer UI | `storefront.extensions: [{ target, reads }]`, `checkout.attributes` | `extensions[target]`, a pure render returning `{ ui }` |
| Storefront components: sections, components in slots and app pages, skins (header, footer, product card, product page, listing, core sections), templates | `storefront.sections`, `components`, `skins`, `templates` | `defineStorefront` in `src/storefront.tsx` (`@scalius/plugin-sdk/storefront`) |
| Client islands, stylesheet, public files | `storefront.islands`, `stylesheet`, `connect` | `src/islands/<name>.ts` (`defineIsland`), `src/storefront.css`, `public/` |
| Pixels (buyer events on every page, checkout included, sandboxed, after consent) and client-side experiments | `storefront.pixel`, `connect` | `src/pixel.ts` (`definePixel`), `context.events`, `context.visitorId()`, `experimentVariant` ([Pixels](docs/storefront.md#pixels)) |
| Full screens of the dashboard (a till, a label station) | `admin.screens` | `src/screens/<id>.ts` (`defineScreen`), over `routes.admin` ([Full screens](docs/apps.md#full-screens)) |
| Scripts, head, proxy | `storefront.scripts`, `head`, `proxy` | |
| Public routes, webhooks | `routes.public`, `routes.webhooks` | `routes.public[name]`, `routes.webhooks[name]` |
| Customer roles | `read_customers` | `ctx.customers.roles.*`; read back as `request.customer.roles` and `cart.customer.roles` |
| Background jobs (long admin actions) | `jobs` | `jobs[name](ctx, job)`, started with `ctx.jobs.start(…)`; show `ui.progress(…)` |
| Cron, data updates, lifecycle | `cron`, `migrations` | `cron[name]`, `migrations[version]`, `lifecycle.*` |
| Sales channels | `salesChannels` | read your channel's products with `ctx.api` |

## A minimal app

```ts compiled
import { defineManifest, definePlugin, PLUGIN_API_VERSION } from "@scalius/plugin-sdk";

export const manifest = defineManifest({
  id: "acme.tally",                  // <vendor>.<name>
  name: "Order tally",
  version: "1.0.0",
  apiVersion: PLUGIN_API_VERSION,
  description: "Counts orders paid at least once.",
  author: { name: "Acme" },
  events: ["order.paid"],
  objects: {
    seen: { name: "Counted orders", fields: [{ key: "order_id", name: "Order", type: "order_reference" }] },
    tally: { name: "Tallies", fields: [{ key: "count", name: "Count", type: "integer" }] },
  },
});

export default definePlugin({
  manifest,
  events: {
    "order.paid": async (event, ctx) => {
      // Delivery is at least once, and an order can be paid more than once: count by order, not by event.
      if (await ctx.objects.seen.get(event.resource.id)) return;
      const tally = await ctx.objects.tally.getVersion("paid");
      await ctx.objects.batch([
        { op: "put", object: "seen", id: event.resource.id, record: { order_id: event.resource.id }, expectedRevision: null },
        { op: "put", object: "tally", id: "paid", record: { count: (tally?.data.count ?? 0) + 1 }, expectedRevision: tally?.revision ?? null },
      ]);
    },
  },
});
```

`defineManifest` keeps the manifest's literal types, so `definePlugin` types each handler's `ctx` by it (`PluginContextOf<typeof manifest>`): `ctx.objects.tally` reads `{ count?: number | null }` records, `ctx.settings.<key>` has its field's type (a `select` is the union of its option values; a setting with a default and no feature that switches it off is always present), and a checkout function's `settings` the same. A mistake in the manifest is reported at the key that is wrong (`placement: "oders"`: Did you mean `"orders"`?). A storefront component types its settings with `SectionProps<StorefrontSettingsOf<typeof manifest, "section", "banner">>` (`"component"`, `"skin"`). The typed context is still a `PluginContext`, so helpers that take one keep working. A manifest written inline or with `satisfies PluginManifestInput` keeps the loose types (`ctx.objects.<name>` may be undefined; records are `Record<string, unknown>`).

Test it with the harness. It runs the platform's runtime over an in-memory bridge and enforces the manifest (declared object types, indexed queries, unique indexes, revisions, allowed hosts).

```ts fragment
import { createPluginTestHarness } from "@scalius/plugin-sdk/testing";
import tally from "./index";

const harness = createPluginTestHarness(tally);
await harness.event("order.paid", { type: "order", id: "ord_1" }, {}, { id: "evt_1" });
harness.records.get("tally")?.get("paid"); // { count: 1 }
```

`createPluginTestHarness(module, { settings, store, api, fetch })` answers `ctx.api` and `ctx.http` from the callbacks you pass. For `api`, pass `createContractApi({ handlers })`: it checks every `ctx.api.call` against the stable app API this SDK release was sealed with (`stableContract`) in the host's order and returns the platform's refusal as the result, so a test fails where production would. It refuses an unknown operation (`api_unknown_operation`), an operation no granted scope covers (`api_operation_forbidden`; the harness passes the manifest's scopes), a missing or unsupported `idempotencyKey` (`idempotency_key_required`, `idempotency_not_supported`), a body on a GET, an undeclared body field (`unknown_body_property`), missing or extra path parameters, and a path, query or body value that breaks the route's schema (`validation_error`: enums such as a `section`, required fields, the `expectedRevision` precondition). The check covers a JSON Schema subset (types, enums, lengths, patterns, required fields) and ignores `format` and other keywords it does not know: a string declared `format: date-time` passes without a date check, where production rejects it. Test production refinements and format checks against a host. A repeat with the same key replays the first answer without calling your handler; the same key for another request is `idempotency_key_reused`. A handler returns the response's `data` (checked against the response schema, so a test cannot rely on a shape the platform never returns) or a whole `{ ok: false, status, data: null, error }` refusal such as a 409; a valid call without a handler fails the test. A handler receives `{ operation, contract, path, query, body, idempotencyKey }`: `operation` is the app name called and `contract` its sealed entry (method, path, success `statuses`, scopes, schemas); a bare `data` answer gets the operation's first success status (`201` for a create). `api.calls` lists every call in order, each `{ operation, input, result }`: `operation` is the app name the app called (`orders.create`), `input` what it passed (`path`, `query`, `body`, `idempotencyKey`) and `result` the `{ ok, status, data, error }` it got, a refusal included (`expect(api.calls.map((call) => call.operation)).toEqual(["orders.quote"])`).

Build each answer with `sample(name, overrides)`, never by typing out a whole resource: it takes every field from the same sealed contract, so your test states only the fields it is about and keeps passing when the platform adds a field (a new nullable field is null, a new list empty). `name` is a representation type (`order`, `refund`, `product`, …, typed as its `EventRepresentation`) or any schema in `stableContract.components` (`BrandResource`). Overrides merge into nested objects (`contact`, addresses); a list replaces the sample's and each object in it is completed (`lines: [{ quantity: 2 }]` is one whole line). An override the platform would never return throws with the schema's message.

```ts fragment
import { createContractApi, createPluginTestHarness, sample } from "@scalius/plugin-sdk/testing";

const api = createContractApi({
  handlers: { "orders.get": ({ path }) => ({ order: sample("order", { id: String(path.id), lines: [{ title: "Pen", quantity: 1 }] }) }) },
});
const harness = createPluginTestHarness(plugin, { api });
```
Methods: `event`, `fn`, `commit`, `extension`, `route`, `cron`, `lifecycle`, `provider`, `runJob` (start a job and run its steps to the end), `jobStep` (one step of a job the app started). State: `records`, `kv`, `customFields`, `logs`, `sent` (recorded messages), `roles(customerId)`, `jobs()`. Options: `customers` lists the live customer ids (a role grant to any other is refused, as for a deleted customer); `subscribed: { email?, sms? }` lists the customers subscribed to marketing on each channel (a `marketing: true` message to anyone else answers `refused` and sends nothing, as on the platform; by default everyone is subscribed).

- `harness.records` holds each record as `ctx.objects` reads it: money as `{ amountMinor, currency }`, never bare minor units. Set a record directly (`harness.records.get("slots")!.set(id, data)`) in that same shape.
- `harness.fn(point, input)` reads the function's declared reads from the harness's own records and custom fields, as checkout does, unless the input passes `reads` itself. `harness.commit(result)` then places that order: the answer's holds (`commit`) are written at the revision the function read, all or nothing, or the order is refused with `app_offer_changed`. Two checkouts racing for the last place: run `fn` twice on the same records, commit both, and the second loses (the [`delivery-slots` example](examples/delivery-slots)).
- `createScreenTestHarness(app, id, screen, { root?, person?, locale? })` runs a full screen as the dashboard does, its calls through your routes (`offline()`, `online()`, `queued()`, `prints`, `scan(code)`); see [Full screens](docs/apps.md#full-screens).
- `createDeviceTestHarness(app)` is the store as your own phone app or card reader speaks to it: `fetch` answers the sign-in calls and your `external` routes (`allow(code)`, `refuse(code)`, `endSignIns()`, `offline()`, `online()`, `calls`); see [Devices outside the dashboard](docs/apps.md#devices-outside-the-dashboard).
- `createPixelTestHarness(app, pixel, { settings?, consent?, visitorId? })` runs a pixel as the store's frame does (`emit(fixtures.buyerEvent(name, data?))`, `requests`, `running`); see [Pixels](docs/storefront.md#pixels).

The harness keeps the store's limits as the platform does, small capacity unless you pass `capacity: "standard"`. Every `ctx` call that reaches the platform counts (records, key/value, custom fields, messages, jobs, `ctx.api.call`, `ctx.http.fetch`): the 51st in one run is refused with `quota_subrequests` and recorded in `breaches`, as production records a breach (five stop the app). `ctx.api.call` past the app's calls a minute ([Limits](docs/apps.md#limits)) answers `rate_limited` with `details.retryAfterSeconds`, `ctx.http.fetch` past as many throws it, and a fourth running job is refused. Pass `clock: () => now` and move `now` to let a minute pass between runs. A test of bulk work asserts `expect(harness.breaches).toEqual([])`; work larger than one run continues in a background job (`ctx.jobs`), each step inside the budget.

## Build and install

```sh
pnpm plugin create acme.tally   # scaffold plugins/tally
pnpm install
pnpm plugin add plugins/tally   # pack, check, record in scalius.plugins.json (any folder, ZIP or dist works)
git add -A && git commit        # the deploy ships what is committed
pnpm run deploy --yes           # compile the app into the API Worker
```

`pnpm plugin` keeps the checkout's `scalius.plugins.json` and the Workers' generated files in step (the bundled apps, the sandbox wrapper, the listing images and the catalog of first-party apps the lockfile does not list). Do not edit them by hand. Other subcommands:

- `create <vendor.name> [--storefront | --theme] [--dir <folder>]` scaffolds an app with an event, an object, an admin page, a data update and a test, and nothing that runs at checkout (`--storefront` adds a storefront section and its test; `--theme` writes the theme starter): a workspace package under `plugins/`, or, anywhere else, a standalone app on the published SDK (Quick start). `validate [path]` checks the manifest, compatibility, handlers, permissions, images, the storefront part (compiled and smoke-rendered with its defaults, exactly as `pack` does: a skin that breaks its target's embed rule fails here), every theme template and page preset (each applied to the default theme and run through the store's own save check: readable text in every colour set it shows, private pages, sections; the store's words, path and reason for each refusal), the packed code (no code from another website, no private or live key, no name a deploy takes for a leaked secret; it warns about HTML an island writes into the page) and bundle size, one line each. What it passes, a store's build passes.
- `keygen <dir>` makes an Ed25519 signing key, `<dir>/signing-key.pem` (keep it out of every repository). `pack <path> [--key <pem | dir>] [--developer <name>]` writes `dist/` and, with a key (the PEM, or the folder `keygen` wrote), `signature.json` and the upload ZIP. `verify [zip | dist | app]` checks a packed app as a store checks an upload: its manifest, sealed images and storefront files, and its signature. `index <dist>... --out <dir> --name <name>` builds or extends a static registry. `add <vendor.name> --registry <index URL>` installs a signed release into the fork; `trust <name> <public key>` adds a developer key to the lockfile's `trustedKeys`.
- The harness also runs data updates (`runMigration(version)`, `runMigrations()`) and whole events (`deliver`); `@scalius/plugin-sdk/fixtures` builds typed events, checkout inputs, storefront extension inputs (`fixtures.storefrontExtensionInput(target, overrides?)`, for `harness.extension`), read records and admin requests. Like the host, the harness hands a function or extension only your own app's `cart.attributes`.
- `harness.fn(point, input)` is as strict as checkout: it is typed by point, parses the input with the point's schema (a mismatch throws) and checks the answer the way the host does. An invalid answer returns `ok: false` with `function_invalid_output`, which production skips (or, with `onError: "block"`, stops checkout on). Pass `reads` as the host would resolve them. `ctx.messaging` and `ctx.orders` refuse without the scopes the host requires.
- `build [plugin id ...]` packs the listed bundled apps (all by default) again; given app folders, it packs each into its `dist/` as `scalius-plugin build` does. `list` shows each bundled app and whether it is current. `remove <plugin id>` stops bundling one and deletes its folder in `installed-apps/`. `check` judges the packed apps in `installed-apps/` again, as every build and deploy does. A packed app that 2.0.0-rc.3 or older put into `plugins/` is moved by the next `build`, `add` or `remove`.
- `live-installs <on|off>` records whether deploys let the store add apps while it runs. On is the default, wherever the host supports it.
- `preview <path> [--out <html>] [--fixture <json>]` packs the app and writes a static preview using SDK fixtures and the real sanitizer. `dev <path> [--fixture <json>]` watches, repacks and refreshes that preview. A view that renders nothing says so. The fixture fills what the defaults leave out, keyed by view (`section:<type>`, `component:<type>`, `skin:<id>`): `{ "product": { "fields": { "engraving": true } }, "settings": { "component:preview": { "maxLetters": 12 } }, "objects": { "section:lookbook": { "looks": { "records": [], "fields": {} } } }, "context": { … } }`; `product` is merged over the fixture product page (product-slot components and the product_main skin). Core embeds appear as placeholders; this checks component markup and styles, not checkout actions or browser island behavior. Verify the composed journey in a local store before release.
- `wrangler-config [--local] [--capacity standard]` prints the API Wrangler config path. A generated config is `wrangler.deploy.gen.json` (`wrangler.local.deploy.gen.json` with `--local`); small capacity uses the committed config.

After the deploy, the app shows on the Apps page as not active. A Super Admin reviews its requests and activates it. A first-party app in `plugins/` that is not in `scalius.plugins.json` shows under "Available to install" with its `pnpm plugin add` command.

## Two loaders

One module uses the same handler contract in both loaders. Harness tests verify
that contract; they do not prove equivalent isolation, deployment behavior or
performance. Bundled code is trusted code in the host Worker; the Dynamic Worker
has a separate execution boundary. Verify loader-specific behavior separately.

- **Bundled** runs in the API Worker on any host, from `scalius.plugins.json`. Values crossing the bridge are structured-cloned. Bundled code is trusted deployment code, not a sandbox: a best-effort guard refuses a plain `fetch` from app code so an honest app uses `ctx.http.fetch`, but it covers `fetch` only (not `WebSocket`, `caches` or `cloudflare:sockets`), so bundle only code you trust. Without live installs every app is bundled, so an app from another developer runs as trusted code in your store: it can do what the store's Worker can, and a slow or crashing handler shares the request or cron run it is in. The activation dialog of a bundled app that is not first-party (`scalius.*`) says so in one line. Small capacity has no isolation by design: run third-party apps on a store with live installs, or bundle only a developer you trust, like a plugin.
- **Sandbox** runs added apps, on a store with live installs. Each app version runs in its own Dynamic Worker (binding `LOADER`), cached by id, version and SHA-256. It has no network (`globalOutbound: null`), and the CPU limit `limits.cpuMs` within the store's ceiling.
  - What is guaranteed where. The host passes `limits.cpuMs` to every isolate it loads, locally and in production. In production the Worker Loader is documented to end an isolate at that limit; the store's own requests run in other isolates, so the rest of the store and "Stop now" stay reachable. This has not been measured in this repository. Locally, `pnpm dev`'s Worker Loader (workerd 1.20261006.1, measured in `plugins.sandbox.test.ts`) enforces no CPU limit. A function that never returns holds the local API's only thread, so no route answers, including "Stop now", until you restart `pnpm dev`. The wall-time race cannot fire either.
  - What stops a second freeze. Each sandboxed function run is marked in flight in the database before it starts and cleared when it answers. After a restart, the next checkout finds a mark more than 10 seconds old. It stops that app (the emergency stop, with its reason in the app's log and a staff notice) and does not run the function again. Checkout goes on without the app, even one approved as blocking, because a stopped app never blocks. Fix the app, then start it again.

An installation with `source` `bundled` uses the bundled loader. `registry` and `upload` use the sandbox; they install from the dashboard (see "Install, update and trust"). A store without live installs has no `LOADER` binding, so sandbox calls fail as `unavailable` (provider calls as `misconfigured`). A deploy binds the loader wherever the host has one ([Live installs](https://github.com/scaliuslabs/scalius-commerce-lite/blob/mono-repo/docs/HOSTING.md#live-installs)).

## The manifest

`parsePluginManifest` (`@scalius/plugin-sdk/manifest`) validates it. Unknown keys fail. Limits are in parentheses.

**Names.** Every name and key is snake_case. Settings, timeline kinds, checkout attributes, cron jobs, cards, actions, widgets, tabs, list columns, settings groups and storefront section, component, skin and template ids match `^[a-z][a-z0-9_]{0,47}$` (`vendor_split`, `points_banner`). Object types are 2 to 48 characters (`^[a-z][a-z0-9_]{1,47}$`), object fields up to 64 (`^[a-z][a-z0-9_]{0,63}$`), and custom-field keys are 2 to 64 characters under their own rule (`isCustomFieldKey`). A name that is part of a URL may also be kebab-case: route names, page ids, island names, feature ids, provider ids and sales channel ids. A refusal names the rule (`Use snake_case: …`).

- `id`, `name`, `version` (semver), `apiVersion` (`PLUGIN_API_VERSION`, `2026-10`), `description`, `author`: identity. Uploaded apps cannot use `scalius.*` ids.
- `scopes`: access scopes from `PLUGIN_SCOPES` (`read_products`, `write_orders`, ...). The merchant approves them on the consent screen; every `ctx.api` call, timeline write and customer message is checked against the approved ones. A `write_*` scope includes its `read_*`. No scope reaches staff, agent access, webhooks or app management. Stock is `read_inventory`/`write_inventory`, not `write_products`; `write_marketing` sends to consenting customers without revealing their addresses. `read_gift_cards` and `write_gift_cards` (issue, adjust, disable; Sensitive, and the code never reaches the app; `notify` reaches only the owning customer's own contact, an app never changes the owner of a card with a balance, and what one app issues and tops up in a day stays within the merchant's limit, else 403 `app_gift_card_limit`), `write_payments` (Sensitive: record money received against an invoice with `payments.create`; an order you mark paid keeps its gift cards and downloads on a staff review hold, which only staff release), `write_payment_methods` (Sensitive: list, charge off-session and remove the saved methods kept for your own purchase options, and capture or void an authorization; another app's methods read as not found), `write_refunds` (Sensitive: `refunds.create`, optionally naming the order lines), `write_digital_access` (`digital_access.grant` and `.revoke`: give a paid line's buyer their download or licence keys and take them away; revoking has no undo, so the consent screen shows it as destructive, and `write_orders` reaches neither), `write_taxes` (Sensitive: tax regions, rates, classes, which class each product and SKU is in, and the store's tax switches), `write_markets` (Sensitive: markets, their currency, exchange rate and rounding; never the store's default language), `write_themes` (Sensitive: the shared theme draft, never the live theme), `write_navigation` (Sensitive: menus), `write_shipping` (Sensitive: delivery zones and each catalogue and content resource's search engine fields), `write_notification_templates` (Sensitive: the wording of customer emails and SMS, never their rates, local pickup, shipping profiles and the products in them), `read_translations` and `write_translations` (Sensitive: every translatable resource's text in the store's languages, without the resources' own scopes), `write_seo` (SEO settings, URL redirects and each catalogue and content resource's search engine fields), `write_notification_templates` (Sensitive: the wording of customer emails and SMS, never their sending), `write_webhooks` (Sensitive: your own webhook endpoints, see `ctx.api`), `read_conversations` and `write_conversations` (Sensitive: the inbox's threads and lines, staff notes included, and replies or notes that name your app; a chat contact's name and number need the contact scopes), `write_payouts` (Sensitive: send money to payees through a payout provider with `payouts.create` and read only your own payouts), `read_product_costs` (Sensitive: product and purchase costs; it reaches nothing alone, and purchase orders and their webhooks need it beside `read_inventory` or `write_inventory`, else 403 `cost_scope_required`) and `send_messages_any` (Sensitive on the consent screen) lets `ctx.messaging` email or text any address; ask for it only when the recipients are neither customers, staff nor your own records.
- Buyer contact data is its own tier: `read_customer_names`, `read_customer_emails`, `read_customer_phones` and `read_customer_addresses` (street lines, company, neighbourhood; the city, area and country are always visible). Without one, the matching fields of `ctx.api` responses read `null` (they are marked `x-scalius-protected` in the contract), provider inputs leave them out, and filtering by or setting one (`orders.update`) is refused with 403 `contact_scope_required`. Ask only for what you use: a courier provider must declare names, phones and addresses, an SMS gateway or courier-history checker phones, an email provider emails, a chat provider phones, an address provider addresses (the manifest is refused otherwise); a payment provider receives in `buyer` only the fields its scopes reveal.
- `allowedHosts` (20): hosts `ctx.http` may reach and an admin page may load an image from, exact or `*.example.com`. `host:port` names one non-default port. No IP literals or localhost. Empty means no network.
- `events` (40): topics, `<resource>.*` or `*`.
- `functions`: one per declared checkout decision, `{ point, priority, onError, reads }`. Content for buyers is not a function: it is a storefront extension (`storefront.extensions`, Buyer UI below).
- `admin.timeline` (20): `{ kind, title }`, the kinds of order timeline entries the app writes. `admin.settingsGroups` (20): `{ id, title, description?, order? }`, the sections of the app's settings page that `settings[].group` names.
- `objects` (20): named typed entities in the app's namespace (`<plugin id>.<type>`). Each declares fields, optional indexes/uniqueness, display/handle, staff access, public visibility and events. An index (4) or unique set (2) is one field (`"order_id"`) or a list of one to four (`["order_id"]`, `["customer_id", "created_at"]`). Types sync on activation and update.
- `messaging.recipients` (4): `{ object, field }`, `single_line_text` fields of your own objects whose values `ctx.messaging` may email or text by `to`. The field must lead an index or be unique on its own. The consent screen lists them.
- `providers` (24 in all): provider declarations, grouped by port. A regional pack ([`bangladesh`](https://github.com/scaliuslabs/scalius-commerce-lite/tree/mono-repo/plugins/bangladesh)) bundles a country's integrations in one app.
- `routes`: `admin` (40), `public` (20) and `webhooks` (10) entries, each `{ name, methods?, description? }`. `methods` defaults to `["GET"]` for admin and public routes and to `["POST"]` for webhooks.
- `cron` (10): `{ name, schedule }`.
- `jobs` (10): `{ name, title }`, background jobs (see "Background jobs"). Declaring one asks for no access.
- `checkout.attributes` (10): typed buyer inputs scoped as `<app id>.<key>`; up to 8 KiB total on an order. The order keeps the answers in `order.attributes` under the same full keys (`{ "acme.slots.slot": "2026-11-10-am" }`, never the bare `slot`), and `orders.get` shows an app only its own.
- `checkout.purchaseOptions` (10): `{ key, title, description? }`, ways to buy a line (a subscription, a rental). The app needs a checkout function, a storefront extension or a payment provider (checkout reads options through one; a manifest with none is refused). The product page's buy form lists every active app's options beside a one-time purchase (radio buttons of the form, so they post without JavaScript), and the cart keeps the choice per line. A cart line names its options in `purchaseOptions` as `<app id>.<key>`, at most one per app; one no active app declares is refused (`purchase_option_unavailable`). Core prices nothing for it: your functions do (see "Checkout functions").
- `checkout.lineInputs` (10): per-line buyer inputs (`{ key, label, help?, type, maxLength?, digits?, options?, products?, variants?, bulk?, surfaces? }`, a select option may need the buyer's agreement with `confirm: { text, title?, agree? }`, the product's input types text, textarea, select, checkbox, or `file` for buyer uploads with `accept?`, `maxBytes?`, `maxFiles?`; never required: ask for a missing one in `cart.validate`) under `<app id>.<key>`, drawn on the buy form after the product's own and on the cart line (`surfaces: ["product", "cart"]`, the default; `["cart"]` is chosen in the cart only; `[]` is drawn by your own `cart.line.after` extension or island); `products: { customField }` limits one to products whose own boolean storefront-visible product field is true. `labelSetting`, `helpSetting` and an option's `labelSetting` name one of your text settings the merchant writes the words in (a checkbox's label and any help up to 1,000 characters); such an input carries `textRevision` and your functions see `line.inputRevisions[key]` (`{ answered, current }`) to refuse an answer given to words since changed. The app needs a checkout function, a storefront extension or a payment provider, as for purchase options. Your functions see each answer whole, as the order line freezes it; price one with a `cart.line_prices` add-on, and read it back from the order line's `properties`.
- `customFields` (50): fields in the app's namespace on a product, variant, customer, order, category, collection, brand or page. `type` is one of `CUSTOM_FIELD_TYPES` (`@scalius/plugin-sdk/manifest`), checked with the manifest.
- `salesChannels` (3): sales channels the app sells through (`{ id, name }`), Shopify's sales-channel apps. Each becomes the channel `<plugin id>:<id>`, active while the app is. Merchants publish products to it; the app pages them with `ctx.api.call("sales_channels.list_products", { path: { id: "<channel id>" } })` (`read_products`) and follows `product.publication_changed`.
- `features` (24): parts of the app the merchant turns on one at a time (see "Features").
- `settings` (80; 40 for a storefront surface): the merchant's form. Types: `text`, `textarea`, `number`, `boolean`, `select`, `multiselect`, `secret`, `url` (https), `email`, `color`.
- `admin`: `pages` (10), `cards` (20), `actions` (20), `widgets` (5), each naming an admin route; `listColumns` (see "List columns").
- `storefront`: `sections` (32), `components` (16; each names its `targets`: the slots `header.actions`, `footer.columns`, `product.buy_box.before`, `product.buy_box.after`, `product.below`, `product_card.badges`, `product_card.meta`, or `page`), `extensions` (Buyer UI, below), `scripts` (5, https; `pages` is `all`, `home`, `product` or `listing`: app JavaScript never runs on cart, checkout, the receipt or an account page; their hosts join the storefront CSP), `head` and `proxy` flags.
- `limits`: `cpuMs` 5-200 (default 50), `wallMs` 100-30,000 (default 10,000).
- `translations`: text by BCP 47 tag (`bn`, `fr`, `pt-BR`; up to 20) for `name`, `tagline`, `description`, the admin titles and `features.<id>.{name, description}`.

### Listing

These fields describe the app on the Apps page. They give no access, and a change to them needs no new approval. All are optional.

- `icon`: a square SVG or PNG file in the app package, for example `assets/icon.svg`. 64 KiB or less.
- `tagline` (100 characters): one line under the name. Keep it different from `description`.
- `categories` (3): `payments`, `shipping`, `orders`, `inventory`, `returns`, `checkout`, `pricing`, `marketing`, `loyalty`, `store-design`, `content`, `notifications`, `analytics`, `finances`, `support`, `operations`, `compliance`. Put the main one first. The list follows the Shopify App Store subcategories.
- `screenshots` (6): PNG, JPEG or WebP files in the app package, 512 KiB or less each.
- `support`: `{ url?, email? }`. Give at least one.
- `privacyPolicyUrl`, `documentationUrl`, `changelogUrl`: https addresses.
- `countries`: ISO 3166-1 alpha-2 codes, upper case, of the countries the app serves. Leave it out for every country.
- `minPlatformVersion`: the oldest Scalius release the app runs on (semver). A manifest that asks for a newer release than this code does not parse.

Paths are relative to the app package, in lower case, without `..`. The packer reads each file and refuses it when:

- its bytes do not match its type, or it is larger than its limit;
- an SVG has elements other than drawing elements (no `script`, `foreignObject`, `image` or `a`), an `on*` attribute, a reference that is not to its own `#id`, a style that loads anything (`url()` to another file, `@import`, `image-set()`, however it is escaped), an element inside `<style>`, `xml:base`, a DOCTYPE, an entity declaration, or an encoding other than UTF-8.

The packer adds the digests of the images to the end of the bundle as a comment. Thus the bundle SHA-256 changes when only an image changes. The API serves the images to the dashboard at `/api/v1/admin/apps/<id>/assets/<icon | screenshot-N>` on the dashboard origin. It checks each image again, and sends it with `nosniff` and `Content-Security-Policy: sandbox`. An address with the current fingerprint (`?v=`) is cached for one year. A bundled app's images are compiled into the Worker (`assets.gen.ts`). A sandboxed app's images are in R2 at `private/plugins/<id>/<version>/<sha256>/assets/<path>`; `pnpm plugin` writes them to `dist/assets/` beside `dist/plugin.js`.

### Features

An app with several services (a regional pack: payment gateways, couriers, SMS gateways) declares each one as a feature. A feature claims items the manifest declares elsewhere, by name, and adds its own access:

```ts fragment
features: [{
  id: "bkash", name: "bKash", description: "Take bKash payments at checkout.",
  providers: ["bkash"],                       // its fields (group: "bkash") go with it
  allowedHosts: ["tokenized.pay.bka.sh"],     // beyond the app's own allowedHosts
  scopes: [],                                 // beyond the app's own scopes
  // also: settingsGroups, routes { admin, public, webhooks }, cron, events, functions,
  // admin (page, card, action, widget ids), storefront { sections, components, skins, extensions }
  recommended: false,                         // a setup screen may tick it; it still starts off
}]
```

- Every feature starts **off**. What no feature claims is the app's base and runs whenever the app runs. The top-level `scopes` and `allowedHosts` are the base; the consent screen shows the union with each feature's part beside it.
- Turning a feature on asks a Super Admin to approve **that feature's** scopes and hosts only (`dashboard.apps.feature_enable`, a person's step, never an agent's). Turning it off revokes them at once (`dashboard.apps.feature_disable`; agents may). `dashboard.apps.features_list` lists them with their state and request.
- An off feature costs nothing: its providers, routes, cron jobs, event subscriptions and functions are not registered, its settings are hidden and not in `ctx.settings`, and its scopes and hosts are not granted. Its handlers must still be in the module; the runtime refuses to run them. Its saved settings stay for when it is turned on again.
- `ctx.features` lists the features that are on; use it to leave an off feature's parts out of a shared screen.
- `lifecycle.enable(ctx, { feature })` runs after a feature is turned on, with its access; `lifecycle.disable(ctx, { feature })` runs before it is turned off, while it still has it.
- An item belongs to at most one feature, and may point only at items of its own feature or of the base (an admin page at its feature's route, a provider at its feature's settings).
- An update keeps the features that are on and starts new ones off. When an on feature (or the base) asks for more, the app keeps running and only the new access waits for approval.
- `createPluginTestHarness(module, { features })` runs with those features on (default: all).

Activation shows a Super Admin everything the manifest asks for. An update never pauses the app: the new code runs at once with the access already approved (anything the new manifest no longer asks for ends with the update), and whatever it asks for beyond that stays off, exactly as if it never asked, until a Super Admin approves it. Build each release to run under the previous grant: a call outside it is refused, a function point, event, provider, route or storefront part outside it is absent, and a blocking function not yet approved as blocking runs as an optional one.

A `secret` setting is encrypted with a key derived from `CREDENTIAL_ENCRYPTION_KEY` and masked everywhere. It appears decrypted only in `ctx.settings`. A secret that cannot be opened reads as `null`.

## Handlers

Definition keys match the manifest. The host rejects an undeclared handler, and a declared item without one, when the app is packed and when it loads.

- `events["order.paid"]`, `["order.*"]`, `["*"]`: `(event, ctx)`.
- `functions["checkout.discounts"]`: `(input, settings)`. Pure, no `ctx`.
- `routes.admin.<name>`, `routes.public.<name>`, `routes.webhooks.<name>`: `(request, ctx) => { status?, headers?, body? }`.
- `cron.<name>`: `(ctx, { name, scheduledAt })`.
- `jobs.<name>`: `(ctx, { id, name, input, state, step })` => `{ state?, progress?, message?, done? }`.
- `providers.<id>`: `definePaymentProvider`, `defineCourierProvider`, `defineSmsProvider`, `defineEmailProvider`, `defineCourierHistoryProvider`, `defineTaxProvider`, `defineTranslationProvider`, `defineAiProvider`, `defineMessagingProvider`, `definePushProvider`, `defineSearchProvider`, `defineAddressProvider`, `defineFxProvider`, `defineIdentityProvider` or `definePayoutProvider`.
- `lifecycle.install`, `activate`, `deactivate`, `uninstall`, `enable`, `disable`: `(ctx)`. `uninstall` also gets `{ keepData }`; `enable` and `disable` get `{ feature }`. No declaration needed.
- `migrations["1"]`, `["2"]`: `(ctx)`. One for each `manifest.migrations[].version` (see "Data updates").

**Events.** `EVENT_TOPICS` (`@scalius/plugin-sdk/manifest`; every topic's facts in [the event reference](docs/events.md)) lists the versioned topics, including order, inventory, customer, fulfillment, shipment, payment, discount, review, gift-card and object events. `customer.erased` (`{ customerId }`) means staff erased the customer's personal data: erase your own copies of that customer (keep only what your books need) and expect no further event for it; their orders stay with the contact scrubbed. The catalogue changes only by addition. An event carries ids, states and quantities, never contact data or money. Read the resource with `ctx.api`. Fulfilment and refund events (`order.fulfilled`, `fulfillment.created`, `fulfillment.voided`, `refund.created`, `refund.updated`) also list the order lines they cover, `lines: [{ orderItemId, variantId, quantity }]` (at most 500), so a handler can move units without a read; a refund's status is `pending`, then `refunded`, `failed` or `partial`.

- Delivery is at least once. `event.id` is stable across attempts: use it as your idempotency key.
- A handler that throws or times out is retried after 1 min, 5 min, 30 min, 1 h, 3 h, 6 h and 12 h. After 8 attempts the delivery is exhausted and the merchant can retry it from the app's page.
- An app gets only events after its first activation, including those its own writes cause. Write only when something changes, so the handler converges.
- Events are not lost while the app is off. When it is turned off, stopped by its limits or an emergency stop, failed, or waiting for an update's approval, its events wait and are delivered, oldest first, when it runs again. It keeps at most the store's bound: 7 days and 2,000 events at small capacity, 30 days and 50,000 at standard capacity; past it the oldest are dropped (the app's page shows them cancelled). Uninstalling drops them. To catch up after a longer gap, read with `updatedSince` (orders, products, customers).

**Cron.** A schedule has five fields and runs in the store's own time zone (its setting, such as `Asia/Dhaka`). The API checks schedules every 15 minutes at standard capacity and about every 20 minutes at small capacity. A slot runs once and never overlaps the job's previous run. After downtime only the latest missed slot runs (within 24 hours). Use `scheduledAt`, not the clock, for time windows.

## `ctx`

- `features`: the app's features that are on.
- `plugin`, `store`, `settings`: app id and version; store `name`, `url` (null until the merchant sets Settings > Store details > Web addresses), `currency`, `decimalPlaces`, `timezone`, `locale`; the installation's settings with secrets decrypted.
- `api.call(operation, input)`: calls a stable app-API operation by its app name, the resource and the verb (`orders.get`, `products.create`, `objects.upsert`), with the dashboard's validation, the scopes' RBAC and audit. Each operation has exactly one app name (`stableContract.operations` lists them); a dashboard operation id such as `dashboard.resources.orders.get` is unknown to apps (`api_unknown_operation`, whose message names the app name). Stable operations carry `x-scalius-agent.stability: "stable"` in the OpenAPI contract; their schemas change only additively. Resource reads (`orders.get`, `products.get`, ...) return the same representation a webhook carries, and money is integer minor units beside its `currency`. States are typed with their lists (`ORDER_STATUSES`, `PAYMENT_STATUSES`, `FULFILLMENT_STATUSES` and the rest in `@scalius/plugin-sdk/manifest`), and so are an event's `status` and `previousStatus` facts. Every list you read may gain members: the host delivers a state as stored and never drops an event for it, so handle a value your list does not name by the list's fallback ([value lists](docs/commerce-hooks.md#value-lists-you-read-are-open)). A `switch` over a status that ends in a `never` check still needs a default branch. Decide money from `paymentStatus` and hand-over from `fulfillmentStatus`; `status` is the order's workflow stage. The platform's moves are exported too (`ORDER_MACHINE`, `COD_MACHINE`, `SHIPMENT_MACHINE`, `PAYMENT_MACHINE`, `REFUND_RECORD_MACHINE`, `WARRANTY_CLAIM_MACHINE`, `OBJECT_RECORD_MACHINE`, `REVIEW_MACHINE`): ask `ORDER_MACHINE.reaches(order.status, "cancelled")` before `orders.set_status` instead of copying the table. Every stable operation, with its request, response and scopes, is in [the stable app API reference](docs/operations.md), generated from the sealed contract; every event topic and its facts in [the event reference](docs/events.md). Any other operation refuses with `api_operation_not_stable` (bundled first-party apps may also call `beta` ones by their app name). Returns `{ ok, status, data, error }`. Every stable mutation takes one retry key, `idempotencyKey` (sent as the `Idempotency-Key` header, 8-200 printable characters): a repeat within 24 hours returns the first result, and the same key for a different request is refused (`idempotency_key_reused`). If the first call's answer was lost (its Worker died after the write), a repeat after two minutes never acts twice: a write keyed by the request (orders, payments, refunds, stock, gift cards, batch items) answers its first result, a revision-guarded one refuses as stale, and a create with no key of its own answers 409 `idempotency_outcome_unknown` (read to check before creating with a new key). No request body carries a key. Stock moves (`x-scalius-agent.idempotency: required`) need one. Updates take the `revision` you read as `expectedRevision` (in the body; a DELETE in the query; stock moves take `expectedStockVersion`) and refuse with 409 when it changed. A single resource, read or written, answers `{ <singular>: Resource }`; addresses are the `PostalAddress` shape with place ids under `placeIds`. 60 calls a minute. Every list takes `cursor` and `limit` and answers `{ <plural>, nextCursor }`; every instant is an ISO 8601 date-time string; every error code is lower_snake (`price_changed`, `api_operation_not_stable`) and one of the sealed `APP_ERROR_CODES` (exported here, each with its HTTP status), the same table `PluginPlatformError.code` draws from.
- Setting up a store (a theme's onboarding, a demo pack):
  - `categories.batch_create`, `brands.batch_create` and `products.batch_create` take `{ items }`, each the single create's body plus your `key`, in minor units (the bound is a store limit: at small capacity 12 categories, 19 brands or 6 products a call). Each item answers `created`, `replayed` or `failed`. An item's id derives from its key, so repeating a key creates nothing again, whatever the request's `idempotencyKey`.
  - Collections have a handle (`slug` on `collections.create`/`update`; omitted, it reads as the name).
  - `theme.get`, `theme.apply_template` and `theme.set_section_settings` (Sensitive `write_themes`) change the shared theme draft under `expectedRevision` (the draft's `revision`) and `basePublishedRevision`, and answer the theme as `theme.get` reads it, never the live theme: staff publish. An app applies only its own templates, and the draft it replaces is kept as a restore point.
  - Templates, page presets and section settings may name catalogue content by handle: `@category:<handle>` and `@collection:<handle>` in id lists, `{ "kind": "collection", "handle": "hot-deals" }` as a product source, `/collections/@<handle>` as a link. Handles resolve when the template is applied or listed; a homepage section naming a handle the store lacks is left out and reported (`unresolved`).
  - `menus.get`, `menus.create` and `menus.update` (Sensitive `write_navigation`) write a menu and all its links (a flat list in tree order, `parentKey`, three levels, 150 links; a category or collection link may name a handle) under `expectedRevision`, and publish it with `publish: true`. A refused publish answers `published: false` with `publishError` and keeps the links saved. Where a menu shows (header, footer) stays the merchant's choice.
- Translating, SEO and message wording (a translation, SEO or messaging app):
  - `translations.list`, `.get`, `.set` and `.delete` (`read_translations`, Sensitive `write_translations`): one resource's text in a store language (and a market's adaptation) under its opaque `revision`; every translatable kind, a product's options, option values and SKUs included, is listed by cursor.
  - `seo_settings.*`, `url_redirects.*` (`batch_create`: up to 500 per call, atomic) and `seo_fields.list`/`update` (a product's, category's, collection's, brand's or page's meta fields under its own `revision`) need `write_seo` only.
  - `notification_templates.list`, `.get` (`read_settings`) and `.update` (Sensitive `write_notification_templates`): each customer email's and SMS's wording per message and language.
- `http.fetch(url, init)`: https only, to `allowedHosts`. Each redirect hop (at most 5) is checked again. Request and response are at most 1 MiB. `timeoutMs` is 1-30,000 (default 10,000). Its requests a minute are in [Limits](docs/apps.md#limits). `Set-Cookie` is dropped.
- `customFields` (`get`, `set`): values of the app's own declared fields on one resource. The approved grant must cover the owner type. One lane per owner: your fields go through `ctx.customFields`, the merchant's (`custom` namespace) through `ctx.api.call("custom_fields.get_<owner>_values")` and `set_<owner>_values`, which never show an app another app's fields.
- `messaging`: `email`, `sms` and `pushCustomer` through the store's providers, and `notifyStaff` (Firebase devices and Web Push browsers). An email or SMS goes to a `customerId` (needs `read_customers`; the platform resolves the address and never returns it) or a `to` that is a staff member's email or an address one of your `messaging.recipients` fields holds, exactly as the record holds it. Any other `to` needs `send_messages_any`, or it fails with `messaging_recipient_not_allowed`. `pushCustomer({ customerId, title, body?, url?, tag? })` (needs `read_customers`) reaches the browsers the buyer subscribed on the account page (or the store's push app); `url` is a store path. With `marketing: true` (needs `write_marketing`) and a `customerId`, only a subscribed customer gets an email or SMS, with the unsubscribe footer. A subject is at most 200 characters, HTML 100 KiB and text 50 KiB (UTF-8), an SMS 1,000 characters (`PLUGIN_MESSAGE_LIMITS`); the plan's `messagesPerMinute` (60 at small capacity, 300 at standard capacity) counts every send. Both `email` and `sms` take `idempotencyKey` (8-200 printable characters): a repeat within 24 hours answers `duplicate: true` and sends nothing, and a send that certainly failed releases the key; the store's provider gets a key of its own for each message, so one that dedupes never sends it twice. The answer's `status` is `sent`, `later` (with `at`, when to call again) or `refused`, with the `reason` ([Messaging](docs/apps.md#messaging)); a marketing message must have a key. The test harness takes the store's staff addresses as `staff`.
- `timeline.add({ orderId, kind, message, fields?, idempotencyKey? })`: the one way an app writes on an order timeline, a line with your app's name (needs `write_orders` and a kind declared in `admin.timeline`). Staff notes (`orders.comment_add`) are the dashboard's, not part of the app API. `message` is plain text (500 characters), `fields` at most 10. The same `idempotencyKey` adds it once.
- `orders`: actions on a placed order, for event handlers. `riskHistory(orderId)` (needs `read_orders`) gives the buyer's earlier orders as counts `{ orders, cancelled, returnedToSender }`. `assessRisk({ orderId, level, reasons })` (needs `write_orders`) records your advice on the order's customer card (`low | medium | high`, up to five reasons of 200 characters). `hold({ orderId, reason })` (needs `write_orders`) holds the order for staff review: it is not shipped, handed over or moved on until staff release it; cancelling stays possible and nothing is cancelled automatically. Gift cards and downloads of an order paid at checkout wait for the `order.created` delivery of every active app granted `write_orders` (at most 10 minutes after the order was placed), so hold from that handler. Each is once per order and app, so a redelivered event changes nothing.
- `customers.roles` (needs `read_customers`): roles your app gives customers. `grant(customerId, role, { ref? })` gives one (`role` is a lower-case letter, then up to 31 letters, digits, `_` or `-`; `ref` is your own record id, 1-128 printable characters); granting it again only changes `ref`. `revoke(customerId, role)` takes it away (idempotent); `list(customerId)` answers `[{ role, ref, grantedAt }]`. Each app reads and writes only its own roles, at most 10 per customer (`customer_roles_limit`); a missing or deleted customer is refused (`customers_not_found`). Proxied requests carry them as `request.customer.roles` and checkout functions as `cart.customer.roles`, so a seller portal or a members-only price gates on a role without a read of its own. Uninstalling without keeping the data deletes them.
- `jobs`: background jobs (see "Background jobs"): `start(name, { input?, key? })`, `get(id)`, `list({ name?, limit? })`, `cancel(id)`.
- `log`: `debug`, `info`, `warn`, `error`. The platform keeps the newest 500 lines per app and masks secrets, e-mail addresses and phone numbers.
- `objects`, `kv`: see Objects and private cache.

A refusal throws an error with a stable `code` (`object_conflict`, `http_not_allowed`, `rate_limited`). Read it with `platformErrorCode(error)`: the code, or null for any other error.

### Helpers

Small things most apps that talk to a service need, exported by the SDK root:

- `platformErrorCode(error)`: the platform's code when a `ctx` call was refused, else null.
- `decimalToMinor("125.50", "BDT")`: a service's decimal amount as exact integer minor units (`12550`) in the currency's own decimals; null for anything that is not exactly an amount.
- `sameSecret(presented, expected)`: compares a webhook's token or signature in constant time; an empty expected secret never matches.
- `multipartForm({ api_key, to })`: `{ headers, body }` of a `multipart/form-data` request, for `ctx.http.fetch(url, { method: "POST", ...multipartForm(fields) })`.
- `textFor`, `moneyFor`: your words and amounts in a reader's language.

## Objects and private cache

`ctx.objects.<type>` holds records validated against the type's declared fields. A record is at most 64 KiB and its id is 1-128 printable characters. A query uses declared indexes only: equality on the leading fields of one index, ordering by its next field. A unique set also answers an exact lookup on all its fields (every value given), with no index of its own. `limit` is at most 100 (default 50).

Every write advances the record's **revision** (`object_records.revision`). Conditional write:

```ts fragment
const current = await ctx.objects.balances.getVersion(customerId); // { data, revision } | null
await ctx.objects.balances.put(customerId, next, { expectedRevision: current?.revision ?? null });
// A write landed since (or the record exists when null was expected): `object_conflict`, nothing changed.
```

- `update(id, patch, { expectedRevision? })` merges top-level fields. Without a pinned revision it re-reads and merges again, so no update is lost.
- `increment(id, field, delta, { min?, max? })` adds to a whole-number field. A result outside the bounds fails with `object_out_of_range` and changes nothing. A money field is not a whole number: `update` it with the new amount.
- `ctx.objects.batch([...])` writes up to 25 `put`, `delete` and `check` operations across object types, all or nothing. Each may carry `expectedRevision`. A batch writes each record once.
- A unique index violation fails with `object_unique_violation`.
- A status field moves by a declared machine: `moveRecordStatus(ctx.objects.payouts, id, PAYOUT_MACHINE, "paid", { patch })` writes only a move `defineMachine` declares from the status it reads, at the revision it read, and reads again after a conflict, so a late answer never moves a record back (it returns the refusal instead). The [`marketplace` example](examples/marketplace) keeps its payout records this way.

### Money

Money crosses every app boundary in one format: integer minor units plus an ISO 4217 code. Resource reads, webhooks, functions and ports carry `*Minor` fields beside a `currency` field. A `money` field of an object or a custom field holds `PluginMoney`, `{ amountMinor, currency }`, in the store currency (`ctx.store.currency`). A `list.money` field holds an array of them. `ctx.objects`, `ctx.customFields`, declared function reads and the HTTP API (`objects.*`, `dashboard.custom_fields.*`) all read and write this one shape:

```ts fragment
// 1,250 taka in a BDT store (2 decimal places)
await ctx.objects.wallets!.put(customerId, { balance: { amountMinor: 125000, currency: ctx.store.currency } });
const wallet = await ctx.objects.wallets!.get(customerId); // { balance: { amountMinor: 125000, currency: "BDT" } }
```

A write refuses (`object_invalid`) a decimal, a bare number, another currency, a negative or fractional `amountMinor`, and an amount off the store's price increment. Validation bounds (`min`, `max`) on a money field are integer minor units of the store currency. A `where` filter on a money field takes the `PluginMoney` you read or its `amountMinor`; on the HTTP API, `where[price]=125000`. The storefront contract (sections, components, skins and islands) adds the store's text: `StorefrontMoney` is `{ amountMinor, currency, formatted }`, and `formatMoney(context, money)` takes either shape.

`ctx.kv` is a key/value store with TTLs (value 64 KiB, key 256 characters, TTL at most one year, `list(prefix)` at most 1,000 keys). `getVersion` and `compareAndSet(key, expectedRevision | null, value)` give the same compare-and-set (`kv_conflict`). `batch` is a reserved object name. Private caches are never exposed as content to staff or the storefront.

## Checkout functions

A function is pure: `(input, settings) => output`, with no I/O. The host stops it after the smaller of `limits.wallMs` and 1.5 s, validates the output and merges it (schemas: `PLUGIN_FUNCTION_SCHEMAS` in `@scalius/plugin-sdk/manifest`). Points, in checkout order: `cart.transform`, `cart.line_prices`, `cart.validate`, `checkout.discounts`, `checkout.shipping_rates`, `checkout.payment_methods`. They run for the online store and buyer agents; staff orders run all but `cart.transform` and `cart.line_prices` (staff set lines and prices). `cart.customer.tags` lists the signed-in customer's tags, and `cart.customer.roles` the roles your app gave them (`ctx.customers.roles`; each app sees only its own). `cart.market` is `{ id, country }`: the market the order is placed in and the country that chose it (null before an address is known). `cart.salesChannelId` is the channel the order sells from, `cart.customer.segmentIds` the segments of the market's live segment price lists the buyer is priced by (at most 50), and each line carries `requiresShipping`, `weightGrams` (null when unset) and `purchaseOptions` (one per app, sorted). `cart.storeCurrency` is the store's own currency (the one your settings' amounts are in); answer a fixed amount with `currency: "store"` and checkout converts it for the market. `cart.attributes` holds the buyer's accepted answers to **your own** declared checkout attributes, by `<app id>.<key>`; a function never sees another app's answers (they are free text the buyer gave that app). Core cart facts (lines, customer, market, destination, codes) are the same for every app. `checkout.payment_methods` hides, renames and reorders the methods checkout allows; a method marked `gated: true` (the store's invoice, when the merchant lets apps decide who pays later, or your own deferred payment method) is offered to this buyer only if an app answers `{ op: "allow", methodId }` (for an app's deferred method, only that app), and a hide wins over an allow.

Which seam: a decision inside a request is a function; a provider of a capability is a port (`providers`); a reaction after the order commits is an event handler. Order risk is the last kind: handle `order.created` and call `ctx.orders`.

- **`cart.transform`** answers `{ operations: [{ op: "expand", lineId, title?, components: [{ variantId, quantity }] } | { op: "merge", lineIds, title }] }`. A bundle's components become real order lines (stock, tax and refunds per SKU); the buyer sees one line at their summed price. A line's buyer inputs stay on the bundle; a line whose inputs carry a surcharge is not expanded, a gift card line is never changed, and an operation that would take the cart above 99 lines is skipped.
- **`cart.line_prices`** answers `{ prices: [{ lineId, unitPriceMinor }], addOns: [{ lineId, amountMinor, title }] }` (both optional).
  - `prices` are B2B, tiered, member or purchase-option prices (`resolvePrice()`: purchase option > override; otherwise a sale only lowers segment > market list > your price > FX > base). A one-time line takes your price under a sale or when no list does, and the first app in the checkout order (the merchant's, else by priority) wins it. A line bought with a purchase option is priced only by the app that declares the option, and that price wins over every list (a subscription on a sale item costs the subscription price); without your valid answer checkout is refused.
  - `addOns` are add-ons to each unit (an engraving's letters, a gift wrap), applied after that whole precedence, so discounted, sale and price-listed lines take them too. Every app's add-ons apply, at most five per line, each rounded once, half-up, to its line's `addOnStepMinor` (the market's price increment; on a bundle, times its anchor's units per bundle unit). Gift cards take none; an add-on on an expanded bundle's components is the bundle's, one fee per bundle unit. You read them back as `addOns` everywhere (`LineAddOn`). The buyer sees each as "Add-on: <title> (+price)" in the cart, checkout, receipt and emails. Tax, discounts, totals and refunds include it.
- **Declared reads** (every point, and every storefront extension). A function reads the app's own data through the manifest, never through I/O. Up to four reads per function (and four across an app's extensions):

  ```ts
  { point: "cart.validate", onError: "block", reads: [
    { as: "member",  object: "members",   key: "customer" },                    // record id = the buyer's id
    { as: "company", object: "companies", key: { from: "member.company_id" } },   // one hop from a single-key read
    { as: "moq",     object: "moq",       key: "line.variantId", max: 50 },       // one record per cart SKU
    { as: "fields",  customFields: ["product:min_qty"], max: 48 },                // your own fields on the cart's products
  ] }
  ```

  - Keys: `customer`, `line.variantId`, `line.productId`, `attribute.<key>` (the buyer's value of one of your checkout attributes), or `{ from: "<as>.<field>" }`, the id held in a `single_line_text` or `object_reference` field of an earlier single-key read. A composite key `{ join: ["attribute.day", "attribute.window"] }` (2 to 4 of your attributes) names the record whose id joins their values with `:`, and none while any is empty. A list read `{ as, object, list: { where?, orderBy?, direction?, from?: "now", limit } }` answers up to 50 of your records in index order (`readList(reads, as)`: `[{ id, revision, data }]`), through one declared index as `ctx.objects.query` plans it; `from: "now"` starts at the run's clock on an `integer` (epoch ms) or `date_time` field. Every input carries `now`, the minute the run started: read the time only from there. An extension's `ui.field("day", { choices })` offers choices computed now (at most 50) over a `text` attribute (the answer stays text your `cart.validate` checks), a `date` (valid days) or a declared `choice` (some of its values); label a choice with its own value and the store words it, a day in the buyer's format and a declared choice under its translated label, as every later surface (order page, confirmation, emails, invoice) shows the answer (fixture `acme.delivery-slots`: a `date` day and a `choice` window). A custom-field read names fields of one owner type (`product`, `variant` or `customer`) and is keyed by it.
  - `input.reads[as]` is `{ revision, data } | null` for a single key and `Record<key, { revision, data }>` (records that exist) per line; `readOne(reads, as)` and `readMany(reads, as)` read them typed. Custom-field records have revision 0. Data is in the SDK's wire form, as `ctx.objects` reads it (money as `{ amountMinor, currency }`).
  - Bounds: at most four reads per function, each asking for at most 200 keys (a single key counts one; a per-line read its distinct SKUs or products, the ones its bundles were bought as included, at most its `max`), checked before anything is read, and 256 KiB of resolved JSON across the function's reads, measured after they are decoded. A function over a bound does not run, which `onError` treats as a failure.
  - Cost: the reads ride the checkout's own read batch (one statement per object type, hop and custom-field group), so they add statements but never a round trip or wave.

- **`cart.validate`** answers `{ errors: [{ code, message, lineId? }], commit?: [{ as, record }] }`. Any error blocks checkout. When your rule refuses every buyer's checkout for a while (no accepted one between three refusals counted five minutes apart), the merchant's Home and your app's page warn, quoting your latest `message`: write it for both. `commit` is a hold: new versions of single-key records you read (a delivery slot's taken count, a seat, a per-buyer limit), written with the order in its own batch at the revision you read, with every order placed and never on a quote or a refused order; two checkouts racing for the last place cannot both take it (the loser gets `app_offer_changed`). A hold that must never be skipped registers `onError: "block"`. The input's `contact` (`{ name, email, phone, address } | null`) is the buyer's contact as the order keeps it, each field `null` unless you hold its scope (`read_customer_*`); it is `null` on quotes, cart checks and staff orders, so a fraud check blocks at placement (the [`delivery-slots` example](examples/delivery-slots) holds a place and tests two checkouts racing for the last one with `harness.commit`).
- **How apps combine.** Apps at one point run and merge in the merchant's order (Apps → Checkout order), else by `priority`, then app id; answers merge in that order whatever order they arrive in. `cart.transform` and `cart.line_prices` take the first app's decision for a line, `cart.validate` takes every app's errors and holds, discounts stack in order, and shipping-rate and payment-method operations apply in order (a hide always wins). `PLUGIN_FUNCTION_COMPOSITION` names the rule per point. Sandboxed apps run at once (up to four per checkout).

- **Failure policy.** A function that throws, times out or answers invalidly is left out (`onError: "skip"`). Only `cart.transform`, `cart.line_prices`, `cart.validate` and `checkout.payment_methods` may use `onError: "block"`. Checkout then stops with the store's buyer-safe text (Settings > Checkout, "Apps at checkout"). A function that keeps failing trips its circuit: five failed answers within two minutes and checkout stops calling it for five minutes, applying the same policy at once (left out, or, approved as blocking, checkout refuses without waiting on you), then tries it once; a good answer closes the circuit and a failure reopens it. The store's staff are told when it opens, and your app page shows it. An answer that does not fit the point's schema is reported from the first one: once a day staff read that your app's discounts (or prices, rates, checks) are not applied because the app needs an update, and its page says so until a good answer.
- **Commit** (`checkout.discounts`). The answer may carry `commit: [{ as, record }]`: the next version of records this function read (single-key object reads whose key resolved to an id; a missing record is created). The platform writes them in the order's own commit batch, each at the revision you saw, and only when one of your discounts applied.
  - If the record changed meanwhile, the order fails with `app_offer_changed` and the buyer reviews it.
  - Size the discount against `cart.lines[].lineTotalMinor`. A discount's class follows its target (`lines` is a product discount; `order`; `shipping`) and it says what it stacks with, all three: `combinesWith: { product, order, shipping }` (the same shape as a store discount's `combinesWith`). An answer without it is refused. It applies only if it and every discount already applied, the platform's included, combine with each other's class; a skipped one claims no code and commits nothing.
- **Purchase options.** A line bought under your option (`checkout.purchaseOptions`, `<app id>.<key>`) is a line of its own: the same SKU one-time or under the option are two lines. A line carries at most one option of each app (`line.purchaseOptions`, sorted): your functions answer every line carrying yours, with a price or an add-on (`cart.line_prices`, `checkout.discounts`), or check eligibility (`cart.validate`); the order line freezes each as `_purchase_option` and the order representation carries `purchaseOptions`. Core runs no subscription logic: a renewal is your `orders.create` plus `payments.charge` on the saved method. Besides the buy form, a buyer UI button's `{ kind: "cart", op: "add_line", variantId, quantity, purchaseOption? }` and an island's `context.addLine({ variantId, quantity?, purchaseOption? })` add a line under one of your own options (never another app's); `context.product.state().purchaseOptions` is the buy form's choice.
- **Line inputs.** `checkout.lineInputs` asks the buyer for per-line inputs under your keys (a gift message, a device serial), drawn after the product's own; your functions see them in `line.properties` as `<app id>.<key>` beside the product's inputs (never another app's), you price them with add-ons, and `orders.get` reads them back (`lines[].properties` with your `appId`). A `file` input takes buyer uploads: private files typed from their bytes, bound to one order, read back with `order_uploads.list` as 5-minute links. The cart draws and edits each on every line it applies to (unless its `surfaces` leave out `cart`), asks before a choice with `confirm`, and offers your `bulk` apply and clear; an island reads and sets them with `context.cart.lines()` and `context.cart.setLineInput()`. Settings marked `translatable` are entered per store language and read in the buyer's; settings marked `public` reach your storefront parts as `context.app.settings`; `cart.line_prices` line facts carry `storeUnitPrice`, the item in the store's currency, to price a store-currency table once. See [commerce hooks](docs/commerce-hooks.md#line-inputs) and [buyer uploads](docs/commerce-hooks.md#buyer-uploads).
- **Holds** are not a function: handle `order.created` and call `ctx.orders.hold` (see `ctx`).

## Routes and storefront surfaces

| Surface | URL | Access | Body limit |
| --- | --- | --- | --- |
| `admin` | `/api/v1/plugins/<id>/admin/<name>` | Dashboard session. `apps.view` reads; `apps.use` also changes. | 1 MiB |
| `public` | `/api/v1/plugins/<id>/public/<name>` | None. 60 requests a minute per client and app. | 256 KiB |
| `webhooks` | `/api/v1/plugins/<id>/webhooks/<name>` | None. `POST` unless the route's `methods` say otherwise (a provider's `GET` check: `["GET", "POST"]`). 60 requests a minute per client and route. `rawBody` holds the exact body for signature checks. | 1 MiB |

- Only active apps answer, and only declared routes and methods. Cookies never reach a handler. Admin and public handlers see only `accept`, `accept-language`, `content-type`, `if-none-match`, `user-agent` and `x-requested-with`. Webhook handlers see every header except credentials and network headers.
- Responses are JSON. An app cannot set cookies, CSP, CORS, `content-type` or redirect headers. A public or webhook response is `no-store` unless it sets exactly `cache-control: public, max-age=N` with N at most 300.
- Admin pages, cards and widgets answer with `ui.page(...)` or `ui.view(...)`, and buttons and forms with `ui.result(...)`. `adminContext(request)` reads the request, including the dashboard language. Beside layout, text, tables and forms, the dashboard draws `ui.chart` (line, area, bar, donut; money from minor units), `ui.richText` (paragraphs, headings, quotes and lists; never markup), sortable and filterable table columns, and form inputs for several choices, money, a colour and records found through its own search (`ui.multiSelect`, `ui.moneyField`, `ui.colorField`, `ui.resourcePicker`); `visibleWhen: ui.when("mode").equals("fixed")` shows an input only while an earlier one holds a value, and a hidden input is not sent. Test a screen with `adminUi(harness, route)` and `submitForm(harness, document, answers)`. See [Apps: Admin UI](docs/apps.md#admin-ui).
- Private buyer pages use storefront extensions (below); public routes never draw cached static checkout/account HTML.
- With `storefront.proxy`, `/apps/<id>/*` on the storefront reaches the public routes. `request.customer` holds the signed-in customer's id and the roles your app gave them (`roles: [{ role, ref }]`), never a cookie. Answer `{ page }` or `{ redirect }` for a page navigation.

## Background jobs

An admin action that one run cannot finish (an import of 500 products is far more than 50 platform calls) is a job. Declare it (`jobs: [{ name: "import_products", title: "Import products" }]`), start it from a button's route with `ctx.jobs.start("import_products", { input, key })` and answer at once. The platform keeps the job and runs `jobs.import_products(ctx, job)` one step at a time: right after that response, then every minute, the plan's `bulkRunChunksPerDrain` steps per drain (3 at small capacity, 12 at standard capacity). Each step is a run of its own with the run limits below.

- A step gets `{ id, name, input, state, step, dueAt }` and answers `{ state?, progress?: { done, total }, message?, done?, at? }`. `state` (64 KiB of JSON) goes to the next step; left out, the state stays. `done: true` finishes the job. `message` (200 characters) is shown to staff: never put buyer contact data in it.
- A step commits with a compare-and-set on the step counter: a crash between steps repeats at most that step, never commits it twice. Make each step safe to run again (derive idempotency keys from `job.id` and `job.step`).
- A step that throws, times out or answers something invalid is tried again a minute later, three attempts in all, then the job fails with `job_step_failed` or `job_invalid_step`. Turning the app off or uninstalling it fails its running jobs with `app_inactive`.
- **Later.** `start(name, { at })`, or a step answering `{ at }`, sets a time at most 60 days ahead: a reminder, a follow-up. Never before it, normally within a minute or two of it, at least once; a waiting job outlasts the app being off. [Timed jobs](docs/apps.md#timed-jobs) has the promise and what a step must check.
- `start` takes `input` (16 KiB of JSON) and `key` (8-200 printable characters): a second start under the same key answers the first job (`jobs_key_reused` for another input). An app runs at most `runningJobs` jobs at once (3 at small capacity, 10 at standard capacity; `jobs_limit`). `get(id)` and `list()` answer `{ id, name, status: waiting | running | done | failed, progress, message, error, steps, dueAt, createdAt, updatedAt, finishedAt }` for the app's own jobs only; `cancel(id)`, or `cancel({ name, key })`, fails a waiting or running job with `cancelled`.
- Show it on the app's page with `ui.progress(label, job.progress.done, job.progress.total, { live: job.status === "running" })`. While a live progress is on screen the dashboard reads the page again every 3 seconds (for at most 10 minutes).
- Jobs never appear among the store's bulk runs (`bulk_runs.get`, `bulk_runs.list`). Uninstalling without keeping the data deletes them.

## Buyer UI

Declare one storefront extension per UI slot, `storefront: { extensions: [{ target: "checkout.contact.after", reads }] }`, and implement `extensions["checkout.contact.after"]` as a pure render returning `{ ui: ui.view([...]) }` (or `{ ui: null }`): the same `ui` tree and `ui.*` builder as admin pages, held to the buyer surface (`stack`, `columns`, `heading`, `text`, `badge`, `banner`, `divider`, `key-value`, `image`, `link`, `field`, `button`, `mark`, a tone's glyph beside words that say the same, and `disclosure`, a summary line the buyer opens: the browser's own `<details>`, so it works from the keyboard and without scripts; its children count toward the 200 nodes). Targets are UI slots: on the cart page `checkout.contact.after`, `checkout.delivery.after`, `cart.page.summary` and `cart.page.below` (under its lines and summary); on the payment step `checkout.payment.after`, `checkout.actions.before` and `checkout.summary.after` (under its order summary); `cart_drawer.footer` (the cart drawer on every page, above its checkout button); `cart.line.after` (under each cart line, on the cart page and in the drawer: rendered once for the whole cart, with every line's facts in `input.lines`, answering a block per line; write it for one line with `perLine(render)`); `order.confirmation`, `account.order`, `order.line.after` (under each row of a placed order, on the receipt and the account order: rendered once for the whole order with every row's frozen facts in `input.orderLines`, answering a block per row; write it for one row with `perOrderLine(render)`), `account.overview`, `account.profile`. Fields are editable only in the checkout slots, where checkout checks the answer; buttons run cart operations (`ui.cart.*`) there and in the cart drawer, which shows a field's current answer read-only (ask in a checkout slot); order and account slots are read-only. A failed render is omitted; it cannot block checkout. Extensions are not functions: they have no priority or `onError`, and the consent screen lists them under the storefront. Test one with `harness.extension(input)`.

A field (`ui.field(key)`) names a key in `checkout.attributes`; core owns the input, validation and storage. Buttons take one action union: `ui.cart.addLine`, `ui.cart.setAttribute`, `ui.cart.applyCode`, `ui.cart.setLineInput(key, value, lineKeys?)` and `ui.cart.clearLineInput(key, lineKeys?)` (cart and checkout slots), `ui.route(name)` (a declared public route) or `ui.navigate(ui.to.store(path))`. `setLineInput` sets one of your own `checkout.lineInputs` on the named lines (or every line it applies to) through the cart's own action, the one an island's `context.cart.setLineInput` runs: the store checks that the input applies and asks for a choice's agreement in its dialog; the page's next cart check prices the line (an island's edit is checked at once: the lines take the store's price, and an answer the store refuses is undone and returned as `{ ok: false, reason: "refused", code }`); checkout checks every answer again. Write money with `moneyFor(input.language, { amountMinor, currency: input.currency })`: `moneyFor("en", { amountMinor: 35_000, currency: "BDT" })` is "৳350", in Bangla "৳৩৫০", and 35,050 is "৳350.50". Images use store media or this app's sealed public files; links use same-store paths. No app HTML or JavaScript reaches private buyer pages.

The input includes the target, language, locale, currency, relevant cart/order/customer ids, on the cart's slots every line (`input.lines`: its `lineKey`, product, SKU, title, quantity, unit price, whether it is a bundle, its add-ons, and each of your line inputs: `eligible`, the answer, whether checkout needs one and, on `cart.line.after` only, `offers`: what each choice would add to a unit, your own `cart.line_prices` answer for that offer on the real cart as it is, so "Add for ৳350" is what checkout charges for it; price lines and offers with one function through `priceLines`), on the order's slots every row (`input.orderLines`: its `lineKey`, `lineIds`, product, SKU, title, quantity, `unitsTotalMinor`, `bundle`, every app's add-ons as frozen with `per: "unit"` or `"bundle"`, and your own line answers frozen on it, `inputs: [{ key, value }]`), your app's own accepted attributes (`attributes` by key, `cart.attributes` by `<app id>.<key>`), and the reads that slot's extension declares (keyed by the buyer, the cart's or order's lines, or an attribute). UI travels with cart validation, tax quote, receipt and account responses. Attributes enter the quote fingerprint and existing order insert, never URLs or events. The [`delivery-slots` example](examples/delivery-slots) draws its field in a checkout slot and reads its own records.

## Storefront components

An app can redesign the storefront without a fork: component sections, the header, footer and product card, ready-made templates, client islands and a stylesheet, compiled once by `pnpm plugin pack` and run at the edge as a pure function of the page's data. A paid store uploads and activates the app; a free store bundles it with `pnpm plugin add`. Component sections can place the store's own order form (`<OrderForm product={...} />`) for single-page order landings. [Build a theme](docs/themes.md) is the path and the portability rules, [docs/storefront.md](docs/storefront.md) the reference; [`noor`](https://github.com/scaliuslabs/scalius-commerce-lite/tree/mono-repo/plugins/noor) is a complete theme. Core section types, skin units and embed kinds are snake_case (`usp_strip`, `product_card`, `buy_form`; theme document v12), and `StorefrontMoney` is `{ amountMinor, currency, formatted }`. Publishing a theme that draws with parts of an app that is inactive or no longer declares them is refused (`theme_apps_unavailable`, naming each app and its parts), and deactivating or uninstalling an app lists the live parts that would fall back to the store's design.

## Providers

An app can fill a **port**, the typed interface the platform's own adapters implement (each `define<Port>Provider` types it). A provider's store id is `<plugin id>:<provider id>`. Declare providers in the manifest by port and implement each with the matching `define*Provider`.

Declare each provider under its port in `manifest.providers` (`sms`, `payment`, `courier`, …) with an `id`, and implement it in `definePlugin({ providers: { <id>: define<Port>Provider({ … }) } })`, keyed by that id whatever its port. Each operation gets its port's input and `ctx`, and answers its port's output; `harness.provider(id, operation, input)` runs one as the store does. A complete SMS gateway:

<!-- example:sms-gateway -->
```ts
// A provider: the store sends its order messages and sign-in codes through this SMS gateway.
import { defineManifest, defineSmsProvider, definePlugin, PLUGIN_API_VERSION, ProviderError } from "@scalius/plugin-sdk";

export const manifest = defineManifest({
  id: "acme.sms",
  name: "Acme SMS",
  version: "1.0.0",
  apiVersion: PLUGIN_API_VERSION,
  description: "Sends the store's text messages through Acme SMS.",
  author: { name: "Acme" },
  // An SMS gateway receives buyers' phone numbers: it must ask for them.
  scopes: ["read_customer_phones"],
  allowedHosts: ["api.acme-sms.example"],
  settings: [{ key: "api_key", label: "API key", type: "secret", required: true }],
  providers: {
    // Declared by port; `id` names the implementation below.
    sms: [{ id: "gateway", name: "Acme SMS", dedupesOnIdempotencyKey: true }],
  },
});

export default definePlugin({
  manifest,
  // Keyed by the provider's id from the manifest, whatever its port.
  providers: {
    gateway: defineSmsProvider({
      async send({ to, text, idempotencyKey }, ctx) {
        const apiKey = ctx.settings.api_key;
        if (!apiKey) throw new ProviderError("misconfigured", "Enter the Acme SMS API key.");
        let response;
        try {
          response = await ctx.http.fetch("https://api.acme-sms.example/v1/messages", {
            method: "POST",
            // The gateway applies a repeat of one key once: what `dedupesOnIdempotencyKey` promises.
            headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json", ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}) },
            body: JSON.stringify({ to, text }),
          });
        } catch {
          // The message may have gone: the platform resends it under the same key.
          throw new ProviderError("retryable", "Acme SMS could not be reached.", { uncertain: true });
        }
        const body = JSON.parse(await response.text()) as { id?: string; error?: string };
        // Answer only when the gateway took the message.
        if (response.ok && body.id) return { providerRef: body.id };
        const reason = body.error ?? `Acme SMS answered HTTP ${response.status}.`;
        // The key or the balance: the store's messages wait until the merchant acts.
        if (response.status === 401 || response.status === 402) throw new ProviderError("misconfigured", reason);
        // Nothing went, and the same message can pass later.
        if (response.status === 429 || response.status >= 500) throw new ProviderError("retryable", reason);
        // This one message: an invalid number.
        throw new ProviderError("declined", reason);
      },
    }),
  },
});
```
<!-- /example:sms-gateway -->

The [`chat` example](examples/chat) implements the messaging port, inbound pushes included.

Ports have a tier (`PROVIDER_PORT_TIERS`). `payment`, `courier`, `sms` and `courier_history` are **stable**: real providers implement them, and their schemas change only additively within the plugin API version. `email`, `tax`, `translation`, `ai`, `messaging`, `push`, `search`, `address`, `fx`, `identity` and `payout` are **beta** until a real provider proves them: you may implement them, the consent screen labels them Beta, and their schemas may still change. A port is promoted by changing its tier, never demoted.

Each port has required operations, and optional ones that you list in `operations` (`PROVIDER_OPERATIONS` in `@scalius/plugin-sdk/manifest`). Required: `payment` needs `createSession` and `verifyWebhook`, `courier` needs `createShipment` and `trackShipment`, `sms`, `email`, `messaging` and `push` need `send`, `courier_history` needs `check`, `tax` needs `calculate`, `translation` needs `translate`, `ai` needs `generate`, `search` needs `search`, `address` needs `suggest` and `resolve`, `fx` needs `rates`, `identity` needs `authorize` and `exchange`, and `payout` needs `createPayout` and `payoutStatus`. The host dispatches only operations supported and declared by that port. Checkout calls courier `rates` for calculated shipping methods and tax `calculate` when configured; a provider failure follows its explicit fallback policy or fails checkout closed. The merchant picks a provider in Settings > Payments, Shipping and delivery, Notifications (SMS and email) or Integrations (fraud).

The host validates every input and output on both sides. A provider runs only when it is ready: the app is active, approved for the port and runnable here, with complete settings and readable secrets. The dashboard shows readiness and, if you declare `testConnection`, a connection test. A setting named `environment` with the values `sandbox` or `live` marks the provider as test or live.

An app with several providers names each provider's own settings: `{ id, name, settings: ["gateway_token", "gateway_sender"] }`. Those keys need not be `required` for the whole app. The provider is ready only when each one is set, readable and not an obvious placeholder ("test", "your api key"), and a save refuses such a placeholder. Only the provider's own unreadable secrets block it, so one gateway's broken key never stops another ([`bangladesh`](https://github.com/scaliuslabs/scalius-commerce-lite/tree/mono-repo/plugins/bangladesh)).

A provider operation's `ctx.http` calls to its provider do not count against the app's outbound limit: the platform paces the operations it calls.

Fail with `ProviderError(category, message, { uncertain?, code? })`. The message is an [`AppText`](docs/apps.md#a-sentence-in-several-languages): write `{ en: "Acme refused the API key.", bn: "…" }` and each staff member reads their own language; so may a connection test's `message`, a courier lookup's and a refund probe's `error`. `code` is yours, lower_snake and led by your service's name (`acme_key_refused`).

- `declined`: the provider refused and nothing happened. The platform shows it and does not retry.
- `retryable`: try again later. Add `uncertain: true` if the call may have reached the provider. The platform retries or reconciles, and never repeats an uncertain call blindly.
- `misconfigured`: credentials or settings are wrong, or the account is out of balance or quota. The provider is not ready and the platform fails closed; messages wait.

A throw that is not a `ProviderError`, a timeout or an invalid answer counts as `retryable` and `uncertain`. A message is at most 300 characters and must be safe for a merchant: never a credential, a raw provider body or buyer contact data. `ctx.messaging` is refused inside a provider operation: reach your provider with `ctx.http`.

### Build a payment provider

Declare `{ id, name, checkoutName?, flow: "hosted", chargeCurrencies, operations }` under `providers.payment`, plus optional `amountLimits: { currency, minMinor, maxMinor }` and `amountCodecs: { BDT: { wireExponent: 2 } }`. `hosted` redirects to the provider. `deferred` charges nothing at checkout: declare `dueInDays` (1 to 365) and the order is placed unpaid with that due date, its stock reserved; it is offered only to signed-in buyers, and only when your own `checkout.payment_methods` answers `{ op: "allow", methodId }` for that buyer (declare the function: a manifest with a deferred provider and none is refused). If your function fails or times out, the method stays hidden. Its payments arrive as your provider's verified events or are recorded with `payments.create` (scope `write_payments`). `chargeCurrencies` is a list such as `["BDT"]`, or `"any"`. Optional `countries` (default `"any"`) lists the shipping countries the method serves; checkout never offers it for a delivery to another country. Optional `paymentKind` says how the method is paid, for the merchant's reports: `online` for `hosted` (the default); `invoice` (the default), `cash_on_delivery` or `paid_to_store` for `deferred`. It is recorded on each order the method takes, so the order keeps its kind after the app is gone.

A hosted provider must declare `verifyReturn` and `queryPayment`. A provider that declares `refund` must declare `refundStatus`, and may add `listRefunds` (see the refund steps below). For each session the platform builds the return URLs `/api/v1/payment/<provider id>/success|fail|cancel` and the webhook URL `/api/v1/webhooks/<provider id>`. `input.urls` holds them.

1. **`createSession(input, ctx)`** returns `{ providerRef, redirectUrl }` (https only).
   - `input.attemptKey` is your idempotency key. A retry of the same attempt must return the same provider session, so store it.
   - `input.correlationId` (at most 30 characters) is the merchant reference. The provider must echo it.
   - `input.wireAmount` (`{ minor, decimal }`) is the amount in your declared wire form. The platform refuses a charge your codec cannot carry exactly.
2. **`verifyReturn` and `verifyWebhook(request, ctx)`** authenticate before anything changes: check a signature, or ask the provider server to server for the reference the request names. A query string is never authority. Answer `{ status: "event", event }`, `{ status: "ignored", reason }` (authentic, nothing to apply), `{ status: "invalid", reason }` (forged: nothing changes) or `{ status: "retry", reason }` (the provider could not be asked now). Every answer that applies nothing carries `reason` (1 to 300 characters, safe for a merchant: never a secret or buyer data): the store logs it, so the merchant can see why a push changed nothing.
   - If your provider takes the money only when you ask it to (an execute or capture call), make that call in `verifyReturn` and never in `queryPayment`. The platform calls `verifyReturn` only while the page may still be paid. For a page it has closed, or an order that takes no more money, it calls `queryPayment`, which must only read.
   - A confirmed event carries the provider-authenticated `amountMinor` and `currency`.
   - A webhook and a return for the same capture must give the same `eventType` and `eventId`, so the platform applies it once.
   - Failed and cancelled events carry `correlationId`, so the platform releases the right attempt.
   - A confirmed or authorized payment your provider flagged (a fraud or risk screen) carries `review: { reason }`, in the provider's own words. A confirmed payment still counts as paid; an authorized one records the held funds and credits nothing until it is captured. Either way the store holds the order for staff review and shows them the reason.
3. **`queryPayment`** answers "did it go through?": `{ providerStatus, event? }`, with the same `event` a notice of that payment carries when the provider took the money. A buyer or staff may ask, and the store asks before it gives up on any session nobody reported paid (its order's hold ended, a newer session replaced it, or its page was left alone for 24 hours) and once more a day later. For a provider that sends no notices this is the only way the store learns that a buyer paid and closed the browser. So ask the provider each time, and raise `retryable` when it cannot say now: never answer "not paid" for "don't know".
4. **`refund`** runs at most once per `input.idempotencyKey`. Store what you sent. If the answer is lost, raise `retryable` with `uncertain`: the platform then asks `refundStatus` instead of refunding twice.
   - Answer `{ refundId, outcome: "accepted" }` only when your provider reports the refund completed. A refund it took but has not completed (initiated, pending, waiting on the buyer's bank details) is `outcome: "processing"`; an answer with no `outcome` counts as `processing` too. The store keeps such a refund pending, with the money still counted as paid, until `refundStatus` says `accepted` or `rejected`. A refund your provider says did not happen is a `declined` error.
   - `refundId` is that refund's own id at your provider, never the payment's: the store matches later news of the refund by it. If your provider gives none, or the same one for every refund of a payment, leave it out. `harness.provider` refuses an id that repeats.
   - **`refundStatus`** must answer about any refund you completed for as long as your provider can still fail it: `accepted`, `rejected` (it did not reach the buyer, even after you reported it completed), `processing`, or `unknown` (`manualReview` when a person must look).
   - **`listRefunds({ sourceRef })`** lists every refund your provider knows for the captured transaction, each with its own `status` and `succeeded: true` only when completed. Page through your provider's list within a bounded number of requests (the event's whole handling shares one invocation's subrequests); when there are more than 100, put the ones not completed first. The store reads it once per event and never acts on a refund you did not list. The store reads it on each verified `refund_observed` event of yours: a completed refund it has no record of is imported (one made in your dashboard); for each refund you list as not completed that the store recorded as refunded, it asks `refundStatus` about that refund and acts on that answer alone. `rejected` ends the refund failed: its money counts as paid again, the buyer is told, and staff see it in Money to return. `processing` puts it back in flight until a later `refundStatus` settles it. `accepted` changes nothing; `unknown` makes the store try the event again. So report a refund your provider fails after completing it (a closed account, a returned transfer) as a `refund_observed` event for its transaction.
   - A payment your provider is still completing (a bank debit that settles in days) may first be reported as a verified `processing` event (no amount): the store holds its order for it, for at most 14 days, until the `confirmed` or `failed` event.
   - Optional **`cancelSession({ providerRef, orderId, idempotencyKey, requestTimeoutMs })`** closes a session the buyer never paid: when its order's hold ends, a newer session replaces it, staff record the payment by hand with "record anyway", or the buyer leaves a placed order's payment page untouched for 24 hours (the platform knows no expiry of your own; a page that must live longer, a voucher or a bank reference, reports `processing` once the buyer has it, which holds for up to 14 days): answer `{ status: "cancelled" }` (it can take no money now), `{ status: "paid" }` (the buyer already paid it; its confirmed event follows) or `{ status: "not_cancellable", reason }`. Without it the store asks `queryPayment` for about 45 minutes, then lets the order go and asks once more a day later; money the page took for a closed order is refunded automatically through your `refund`. A page that can be paid for longer than a day therefore needs `cancelSession`, or notices.

Saved methods and authorizations (subscriptions, "authorize at order, capture at ship") are two optional capabilities, each declared with its operations: `capabilities: ["vault"]` with `chargeSavedMethod` and `deleteSavedMethod`, `capabilities: ["manualCapture"]` with `capture` and `void`. The store keeps only your reference to a saved method and its display facts; never send a card number or CVC.

5. **Keeping a method.** A session for a signed-in account customer may carry `input.savePaymentMethod: { customerId, usage: "off_session" }`. Your confirmed (or authorized) event then names the kept method: `savedPaymentMethod: { ref, brand?, last4?, expiryMonth?, expiryYear?, label? }`. The store saves it for that customer with the payment.
6. **`chargeSavedMethod({ attemptKey, correlationId, orderId, paymentType, amountMinor, currency, wireAmount, methodRef, capture, requestTimeoutMs })`** charges a kept method without the buyer. `attemptKey` is your provider idempotency key: a retry after a lost answer sends the same key and must get the first outcome. Answer `{ status: "event", event }` (`confirmed`, or `authorized` when `capture` is `"manual"`), `{ status: "pending" }` (a verified webhook follows) or `{ status: "declined", reason, code? }`. No answer is `retryable` with `uncertain`.
7. **`capture({ providerRef, amountMinor, … })`** answers the `confirmed` event under the authorization's `providerRef`; **`void({ providerRef, … })`** answers `{ status: "voided" }`. Both take an `idempotencyKey`. A provider-side expiry of a hold is a verified `cancelled` event naming its `providerRef`.
8. **`deleteSavedMethod({ ref, idempotencyKey })`** detaches the method at the provider: `{ status: "deleted" }` or `"not_found"`.

### Build a courier

Declare `{ id, name, countries?, trackingUrl?, locations?, bookingOptions?, icon?, settings?, operations }` under `providers.courier`. The Bangladesh pack's Pathao and Steadfast ([`couriers.ts`](https://github.com/scaliuslabs/scalius-commerce-lite/blob/mono-repo/plugins/bangladesh/src/couriers.ts)) are complete examples.

- `trackingUrl` is an https template that contains `{trackingId}`, such as `https://track.acme.example/{trackingId}`. The platform saves the page with each shipment.
- `locations: { key, required, numeric }`: your courier books by its own location ids, kept on the store's delivery places ([Delivery places](docs/commerce-hooks.md#event-payloads)) under `externalIds.<key>` (your app may load them with the place import). The platform refuses a booking whose city, zone or area lacks a `required` id before it writes anything, and passes the ids as `recipient.locationIds`.
- `bookingOptions`: at most 10 of your courier's own choices per booking (a delivery speed, a parcel kind), each `{ key, label, type }`: `select` with `choices: [{ value, label }]`, `number` with optional `min` and `max`, or `boolean`. An app passes them to `shipments.create` as `options.bookingOptions` by your keys; the dashboard's booking form does not offer them, so a booking made there uses your defaults. A key you do not declare, or a value outside your declaration, refuses the booking before anything is written. The chosen values reach `createShipment` and `quote` as `input.options.<key>`; an option left unset is absent, so use your own default.
- `icon` is your courier's own mark in the package (SVG or PNG, the app icon's checks). The dashboard shows it beside the courier; without it, the app's icon.

1. **`createShipment(input, ctx)`.** The platform inserts its own shipment row first and passes its id as `input.idempotencyKey`. A retry after a lost answer reuses it, so book at most once per key.
   - `codAmountMinor` is the cash to collect (0 for prepaid), in minor units of `currency`.
   - `service` is the `service` of your rate the buyer chose and paid at checkout: book that one. Null when another courier, or a fixed charge, priced the order's delivery.
   - `parcel.weightGrams`, `itemCount` and `itemDescription` are what this parcel holds: the units still to ship, weighed as `rates` was asked about them (an item without a weight counts with its shipping profile's default). The weight is null when the store knows none.
   - Return `externalId`, `trackingId`, a normalized `status`, your `rawStatus` (your own words, 100 characters, shown to staff beside the state), what you charge the store for it (`chargeMinor`, shown to staff), an optional label (https URL, or a base64 PDF the platform stores privately) and flat `details` for staff.
   - If the call may have reached the courier but you got no answer, raise `retryable` with `uncertain`. `orderId` differs for each booking of an order (a later one adds a code), so send it as the courier's invoice as it is. With `findShipment` (by that ID) the platform then finds the booking instead of booking twice: repeat there what `createShipment` would have answered (`trackingId`, `chargeMinor`, `label`), or the parcel stays without it. When you have no such booking, `message` is what staff read.
2. **`trackShipment`** maps your courier's status onto `COURIER_SHIPMENT_STATUSES` with an ISO timestamp. The platform moves the order from it. Put why a delivery failed into `rawStatus` ("Customer did not answer the phone"): staff read it on the parcel and on the order's timeline.
3. **`verifyWebhook`** authenticates a tracking push to `POST /api/v1/webhooks/couriers/<plugin id>:<provider id>`, the URL the merchant copies into the courier's settings. You get every header (with `authorization`) and the exact body. Answer:
   - `{ status: "update", externalId, tracking, eventId?, orderId? }`: a new state. With `orderId` (the order number the courier echoes) the platform refuses a booking of another order and binds a booking `findShipment` confirmed without its id.
   - `{ status: "note", externalId, eventId, details, orderId? }`: facts (a tracking message) without a state change.
   - `{ status: "ignored", reason }` (authentic, about no shipment: an integration check) or `{ status: "invalid", reason, rejectStatus? }` (401; with `rejectStatus` 4xx for an authentic but malformed push). `reason` (1 to 300 characters) is what the store logs.
   - Any accepted answer may carry `reply: { status (2xx), headers?, body? }`, what your courier expects back (Pathao checks a 202 and a secret header). The platform keeps it JSON, uncached and without cookies.
   - Raise `misconfigured` when your secret is not set: the platform answers 503 and the courier sends again later.

   The platform applies each push once (by `eventId` when you send one). It accepts a push only when exactly one active delivery provider uses your courier.

### SMS, email and courier history

- **SMS and email.** Implement `send`. Every send port uses the same names: `to` (the recipient), `text` (plain text) and `idempotencyKey`; SMS is `send({ to, text, idempotencyKey? })`, email adds `subject` and `html`. Never send twice for one `idempotencyKey`. Answer `{ providerRef?, rawStatus? }` only when the provider took the message, and throw a `ProviderError` when it did not: `declined` for this one message (its number or text; final), `misconfigured` for the store's account (key, sender, balance, quota: the platform pauses the channel, tells the merchant, and buyers' messages wait), `retryable` when nothing went and it can pass later. When a send fails after the message may already have gone (`ProviderError("retryable", …, { uncertain: true })`, e.g. a timeout), the platform sends it again only if the provider's declaration sets `dedupesOnIdempotencyKey: true`, your promise that a repeat under the same `idempotencyKey` is applied once (the gateway dedupes on it, or you do). Left out, such a failure is final and the message is not repeated.
- **Courier history.** Implement `check({ phone, orderId? })`: the parcels courier networks booked, delivered and cancelled for the phone. The merchant reads the answer on the order page as advice. It never blocks automatically. An app that must stop fulfilment handles `order.created` and calls `ctx.orders.hold`. A general order-risk port (`risk`) is planned as beta; until then `ctx.orders.assessRisk` records an app's risk assessment.

### Service ports

- **Messaging.** Declare the built-in `channels` you carry (`whatsapp`, `messenger`, `instagram`, `telegram`, `viber`) and your own in `customChannels` (`[{ key: "line", name: "LINE" }]`, at most 5): one of your own is `<app id>:<key>` on the wire (`acme.chat:line`), only your providers send or deliver on it, and its contact address is the channel's own id. Declare at least one channel in all. `send({ channel, to, text | template, idempotencyKey? })` answers like SMS, including `dedupesOnIdempotencyKey` (declare it only if a repeat under the same key is applied once; left out, a send that may already have gone is never repeated). A WhatsApp app replaces the built-in Meta sender when the merchant chooses it. With `verifyWebhook` (list it in `operations`) the channel's pushes reach the store's inbox at `/api/v1/webhooks/messaging/{app id}:{provider id}`: answer `{ status: "events", events }` with buyer messages (`{ type: "message", channel, messageId, from: { address, name? }, text?, attachments? }`, filed once per provider and `messageId`) and receipts (`{ type: "status", providerRef, status }`), `{ status: "ignored", reason, reply? }` for a subscription check (echo `hub.challenge` with `reply: { status: 200, text }`), or `{ status: "invalid", reason, rejectStatus? }` (401, or your 4xx for an authentic but malformed push). As on every port, an answer that applies nothing carries `reason`. Staff and app replies in a chat thread go out through `send`, keyed by the message id.
- **Payout.** `createPayout({ payoutId, payee: { ref, accountRef? }, amountMinor, currency, description? })` answers `{ status: "processing" | "paid" | "failed", providerRef, failureCode?, reason? }`; apply it once per `payoutId` (a retry of an unanswered payout sends the same id). `payoutStatus({ payoutId, providerRef? })` answers the same shape or `{ status: "unknown" }`. Optional `verifyWebhook` at `/api/v1/webhooks/payouts/{app id}:{provider id}` answers `{ status: "updates", updates: [{ payoutId?, providerRef, status, failureCode?, reason? }] }`; statuses only move forward. A marketplace app pays sellers with `payouts.create` (`write_payouts`).
- **Push.** `send({ audience, to, notification, idempotencyKey? })`: `to` lists Scalius staff or customer ids; map them to your own subscribers. `dedupesOnIdempotencyKey` works as for SMS: left out, a push that may already have gone is not sent again. Web Push is built in; your app replaces it for buyers when chosen.
- **Search.** `search({ query, locale, marketId, limit })` answers `{ productIds, correctedQuery? }`, best first. The platform reads, prices and filters the products itself and uses built-in search when you fail or take more than 1.5 s. Keep your index current from `product.*` events.
- **Address.** `suggest({ query, country, locale, sessionToken })` answers up to 8 suggestions; `resolve({ id, … })` answers the canonical address fields. Declare `countries`. The form still validates the address.
- **FX.** `rates({ base, quotes })` answers exact decimal rates (`"0.0084"`). The scheduled tick asks; buyers never wait on you; a failure keeps the last rate.
- **Identity.** `authorize({ state, nonce, codeChallenge, redirectUri, locale })` answers the provider's https sign-in URL; `exchange({ code, codeVerifier, nonce, redirectUri })` checks the ID token and answers `{ subject, email?, emailVerified, phone?, phoneVerified, name? }`. Set `emailVerified` only when the provider verified it: only verified facts link to an existing account.

## List columns

`admin.listColumns: [{ id, resource, title, type, filterable?, source }]` adds columns to the orders, products or customers list. `type` is `text`, `number`, `money` (store integer minor units; the list shows the amount), `date` or `boolean`. `source` is `{ kind: "object", object, field }` (the record whose id is the row's id) or `{ kind: "customField", key }` (your field on that resource). `filterable` needs a declared index that starts with the field. Merchants pick the columns; a list shows at most 5.

## Data updates

An app declares versioned updates of its own data (`manifest.migrations`, up to 200, versions increasing) and one handler for each (`migrations: { "1": async (ctx) => { … } }`). They use `ctx.objects` and `ctx.kv`, so they work the same on D1, TursoDB and PostgreSQL.

- The platform runs each pending update once, in order, before the app's next run after an install or an update. It records each one (`plugin_migrations`) and stores the newest version on the installation (`migratedVersion`). Checkout functions do not wait for them.
- A failed update stops the run. A dashboard update then puts back the previous version. A bundled app (updated by a deploy) becomes `failed` until it is fixed.
- A rollback does not reverse data. Make each update idempotent (it can run again after a crash), and keep the previous version able to read the result: add first, remove in a later version.
- Never renumber or remove a declared update.
- Uninstall with "keep data" keeps the record, so a reinstall does not run the updates again. "Delete data" removes it.
- "Keep data" keeps your settings too (secrets only for a release signed by the same developer key): a reinstall picks them up. Until then the dashboard lists your data as "From a removed app", and a Super Admin may delete it there.

## Install, update and trust

- **Built in, on every host.** An operator adds the app to the fork and deploys: `pnpm plugin add <folder | zip | dist>` from anywhere on their machine, or `pnpm plugin add <vendor.name> --registry <index URL>` for a signed registry release. The app's compiled code is kept, and committed, in `installed-apps/`. The Apps page shows that command.
- **With live installs.** The Apps page installs from a registry with one click, or from an uploaded package (a ZIP that `pnpm plugin pack` writes). The platform downloads the release, checks its SHA-256, its compatibility, its Ed25519 signature and its images, and stores it in R2. Nothing runs until a Super Admin approves its access.
- **Signatures.** A release is signed over its id, version, bundle SHA-256 and the SHA-256 of its canonical manifest (`pnpm plugin pack` writes it). The store trusts the official key (pinned in code; empty until the official registry exists) and the keys a Super Admin added (Apps → Registries and trusted developers). An upload signed by an unknown developer, or not signed, installs only after a Super Admin chooses "trust this developer" or "install unsigned app".
- **Updates.** The Apps page shows newer registry versions. An update runs with the access already approved; new access it asks for waits for a Super Admin. An active app loads the new code and runs its data updates at once; when either fails, the previous version comes back and the page says why.
- **Private apps.** Keep an app in your fork's `plugins/` folder (both loaders: `pnpm plugin add plugins/<dir>`, then deploy), or sign it with your own key and upload it to a store with live installs. Add your public key as a trusted developer once, and your uploads need no extra step. A private app never needs the official registry.

## Quotas

The capacity (`storeLimits().plugins`) sets each app's ceilings. The manifest's `limits` apply within them.

| Limit | Small capacity | Standard capacity |
| --- | --- | --- |
| CPU per run (sandbox) | 50 ms | 200 ms |
| Wall time per run | 10 s | 30 s |
| Platform calls per run | 50 | 1,000 |
| Stored data (records and key/value) | 50 MiB | 1 GiB |
| Event, route and cron runs per minute | 600 | 6,000 |

- A run past the runs-per-minute limit is refused (a route answers 429) and never counts toward stopping the app.
- A run over any other limit fails, and the app's log records a breach. Five breaches within an hour (at most one counted each minute) stop the app; the staff get a notice. A Super Admin starts it again by approving it.
- Storage is measured once a day. Above the limit, writes that add data fail with `quota_storage`; deletes still work.
- Checkout functions, provider operations and storefront output are paced by the platform, so the runs-per-minute limit does not count them.
- The emergency switch on the Apps page (and the `dashboard.apps.stop` and `dashboard.apps.stop_all` operations) stops one app, or every app, ours included, at once. It runs no app code.

## The stable plugin API

This package, its manifest, the event catalogue, the stable operations, the storefront protocol and the theme document are the contract themes and apps build on. [What we promise](docs/promise.md) says what it covers, what it does not, and how a break would be made.

- `apiVersion` names the contract version an app was built for (`PLUGIN_API_VERSION`, date-versioned). `SUPPORTED_PLUGIN_API_VERSIONS` lists the versions this platform runs. Install, activation and update refuse a manifest built for a version that is not listed, or whose `minPlatformVersion` is newer than this release, with a plain reason.
- Within one version, changes are additive only: new optional manifest fields, new `ctx` methods, new events, new function points, provider operations and stable operations.
- A break needs a new contract version, at most once a year, with a host adapter for the old one. The old version keeps working for at least 24 months after its successor ships.

## Contract checks

The platform seals the manifest JSON Schema, the SDK's emitted declarations, protocol constants, events, function, provider and UI schemas, scopes and every stable operation's schemas: a release changes them only additively, and a breaking change needs a new contract version. Runtime validation still covers refinements JSON Schema cannot express.

## License

AGPL-3.0-only with the [Scalius Plugin Exception](PLUGIN-EXCEPTION): an app, theme or client that uses this package only through its exported entry points may be licensed and distributed on any terms, including bundled into a store. The SDK itself, and changes to it, stay under the AGPL.
