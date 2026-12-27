# Apps

This page is the platform reference for Scalius apps. The SDK [README](../README.md) is the first page. Checkout, the app API and providers are in [Commerce hooks](commerce-hooks.md). Drawing on the storefront is in [Storefront](storefront.md).

Plugin API version `2026-10`.

## What an app is

An app is an npm package that depends on `@scalius/plugin-sdk`. It has two parts:

- **The manifest.** It declares everything the app may do: its access, its data, its handlers and its surfaces. The store shows it to a Super Admin before anything runs.
- **The handlers.** The functions the platform calls: event handlers, checkout functions, routes, cron jobs, background jobs, providers, data updates and lifecycle hooks.

```ts compiled
import { defineManifest, definePlugin, PLUGIN_API_VERSION } from "@scalius/plugin-sdk";

export const manifest = defineManifest({
  id: "acme.tally",
  name: "Order tally",
  version: "1.0.0",
  apiVersion: PLUGIN_API_VERSION,
  description: "Counts paid orders.",
  author: { name: "Acme" },
  events: ["order.paid"],
});

export default definePlugin({ manifest, events: { "order.paid": async (event, ctx) => { /* … */ } } });
```

The platform has six primitives: **Objects**, **Custom fields**, **Functions**, **Providers**, **Components** and **Buyer UI**. A store that uses none of a primitive pays nothing for it: no reads, no writes, no extra work at checkout.

## Extension points

| Point | Declare | Implement |
| --- | --- | --- |
| Events | `events` | `events[topic](event, ctx)` |
| Checkout functions | `functions: [{ point, priority, onError, reads }]` | `functions[point](input, settings)` |
| Providers | `providers.<port>` | `define<Port>Provider({ … })` |
| Admin pages, cards, actions, widgets | `routes.admin`, `admin.*` | `routes.admin[name]` answering with `ui.*` |
| Full screens (a till, a label station) | `admin.screens` | `src/screens/<id>.ts` (`defineScreen`), reaching your `routes.admin` |
| Admin list columns and filters | `admin.listColumns` | No code: object records or your custom fields |
| Order timeline lines | `admin.timeline` | `ctx.timeline.add(…)` |
| Order risk and holds | `events: ["order.created"]`, `write_orders` | `ctx.orders.assessRisk(…)`, `ctx.orders.hold(…)` |
| Objects and custom fields | `objects`, `customFields` | `ctx.objects`, `ctx.customFields` |
| Buyer UI | `storefront.extensions`, `checkout.attributes` | `extensions[target]`, a pure render returning `{ ui }` |
| Purchase options | `checkout.purchaseOptions` | Your functions price them |
| Storefront sections, components, skins, templates, page presets | `storefront.sections`, `components`, `skins`, `templates`, `pagePresets` | `defineStorefront` in `src/storefront.tsx` |
| Islands, stylesheet, public files | `storefront.islands`, `stylesheet`, `connect` | `src/islands/<name>.ts`, `src/storefront.css`, `public/` |
| Scripts, head tags, storefront proxy | `storefront.scripts`, `head`, `proxy` | |
| Public routes, inbound webhooks | `routes.public`, `routes.webhooks` | `routes.public[name]`, `routes.webhooks[name]` |
| Customer roles | `read_customers` | `ctx.customers.roles.*` |
| Background jobs | `jobs` | `jobs[name](ctx, job)`, started with `ctx.jobs.start(…)` |
| Cron | `cron` | `cron[name](ctx, { name, scheduledAt })` |
| Data updates | `migrations` | `migrations[version](ctx)` |
| Lifecycle | nothing | `lifecycle.install`, `activate`, `deactivate`, `uninstall`, `enable`, `disable` |
| Sales channels | `salesChannels` | Read your channel's products with `ctx.api` |

The platform refuses a handler the manifest does not declare, and a declared item without a handler. It checks this when you pack the app and again when the store loads it.

A declared purchase option can appear in the storefront, but buyer checkout accepts it only when its owning app answers the line through `cart.line_prices`, with a positive safe-integer unit price or an add-on. A payment provider or a discount alone does not supply that price. Staff orders keep the prices staff set.

Several apps at one checkout function point run in the merchant's order (Apps → Checkout order), else by manifest `priority`; how their answers combine there is fixed per point ([Commerce hooks](commerce-hooks.md#how-apps-combine-at-a-point)).

**Which seam to use.** A decision inside a request is a function. A provider of a capability is a port. A reaction after a write commits is an event handler.

## Handlers

Definition keys match the manifest. The host rejects an undeclared handler, and a declared item without one, when the app is packed and when it loads.

- `events["order.paid"]`, `["order.*"]`, `["*"]`: `(event, ctx)`.
- `functions["checkout.discounts"]`: `(input, settings)`. Pure, no `ctx`.
- `routes.admin.<name>`, `routes.public.<name>`, `routes.webhooks.<name>`: `(request, ctx) => { status?, headers?, body? }`; a public route or webhook may answer `file` or `text` in place of `body` ([Routes](#routes)).
- `cron.<name>`: `(ctx, { name, scheduledAt })`.
- `jobs.<name>`: `(ctx, { id, name, input, state, step, dueAt })` => `{ state?, progress?, message?, done?, at? }`.
- `providers.<id>`: `definePaymentProvider`, `defineCourierProvider`, `defineSmsProvider`, `defineEmailProvider`, `defineCourierHistoryProvider`, `defineTaxProvider`, `defineTranslationProvider`, `defineAiProvider`, `defineMessagingProvider`, `definePushProvider`, `defineSearchProvider`, `defineAddressProvider`, `defineFxProvider`, `defineIdentityProvider` or `definePayoutProvider`.
- `lifecycle.install`, `activate`, `deactivate`, `uninstall`, `enable`, `disable`: `(ctx)`. `uninstall` also gets `{ keepData }`; `enable` and `disable` get `{ feature }`. No declaration needed.
- `migrations["1"]`, `["2"]`: `(ctx)`. One for each `manifest.migrations[].version` ([Data updates](#data-updates)).

## Names

Every name in the manifest follows one rule, and a refusal names the rule (`Use snake_case: …`).

| Kind | Rule | Used for |
| --- | --- | --- |
| Key | snake_case, `^[a-z][a-z0-9_]{0,47}$` | Settings, timeline kinds, checkout attributes, purchase options, cron jobs, background jobs, cards, actions, widgets, tabs, list columns, settings groups, storefront section, component, skin, template and page preset ids |
| URL name | snake_case or kebab-case, up to 48 characters | Route names, page ids, island names, feature ids, provider ids, sales channel ids |
| Field key | snake_case, up to 64 characters | Object field keys |
| Object type | snake_case, 2 to 48 characters; full name `<app id>.<type>` | Object types |
| Custom field key | snake_case words joined by single `_`, 2 to 64 characters | `customFields[].key` |

- An app id is `vendor.name` in lower case. Ids under `scalius.*` are reserved for apps bundled with Scalius; an upload or registry install of one is refused.
- A provider's store id is `<app id>:<provider id>`.
- A checkout attribute, a purchase option and a line input are named `<app id>.<key>` outside the manifest.

## The manifest

`parsePluginManifest` (`@scalius/plugin-sdk/manifest`) validates a manifest. Unknown keys fail. `defineManifest` keeps the manifest's literal types, so `definePlugin` types each handler's `ctx` by it (`PluginContextOf<typeof manifest>`): `ctx.objects.tally` reads `{ count?: number | null }` records, `ctx.settings.<key>` has its field's type (a `select` is the union of its option values; a setting with a default and no feature that switches it off is always present), and a checkout function's `settings` the same. A mistake in the manifest is reported at the key that is wrong (`placement: "oders"`: Did you mean `"orders"`?). A storefront component types its settings with `SectionProps<StorefrontSettingsOf<typeof manifest, "section", "banner">>` (`"component"`, `"skin"`). The typed context is still a `PluginContext`, so helpers that take one keep working. A manifest written inline or with `satisfies PluginManifestInput` keeps the loose types (`ctx.objects.<name>` may be undefined; records are `Record<string, unknown>`).

| Field | Limit | Notes |
| --- | --- | --- |
| `id`, `name`, `version`, `apiVersion`, `description`, `author` | | Identity. `version` is semver. `apiVersion` is `PLUGIN_API_VERSION`. |
| `scopes` | | Access scopes (see [Access](#access-and-consent)). |
| `rights` | 20 | `{ id, name, description?, lends? }`: what a merchant lets a person do in your app ([Rights](#rights)). |
| `readAppObjects` | 10 | Full names of other apps' object types you read ([Another app's records](#another-apps-records)). |
| `allowedHosts` | 20 | Hosts `ctx.http` may reach and an admin page may load an image from: exact, or `*.example.com`. `host:port` names one non-default port. No IP literals, no localhost. Empty means no network. |
| `merchantHosts` | | `true`: your app may also send to addresses the merchant types, each agreed to by the store owner ([Addresses the merchant types](#addresses-the-merchant-types)). |
| `events` | 40 | Topics, `<resource>.*` or `*`. |
| `functions` | one per point | `{ point, priority (0 to 1000, default 100), onError, reads }`. |
| `checkout.attributes` | 10 | Typed buyer inputs (`text`, `multiline`, `number`, `boolean`, `date`, `choice`, `file`). All of an order's attributes together are at most 8 KiB. A `file` takes `accept?`, `maxBytes?`, `maxFiles?` ([buyer uploads](commerce-hooks.md#buyer-uploads)). |
| `checkout.purchaseOptions` | 10 | `{ key, title, description? }`. Needs a checkout function, a storefront extension or a payment provider. |
| `checkout.lineInputs` | 10 | `{ key, label, labelSetting?, help?, helpSetting?, type, maxLength?, digits?, options?, accept?, maxBytes?, maxFiles?, products?, variants?, bulk?, decision?, surfaces? }`: per-line buyer inputs under `<app id>.<key>` (`surfaces`: where the store draws it, the buy form and/or the cart) (`file` takes [buyer uploads](commerce-hooks.md#buyer-uploads)), never required; `products` and `variants` name your own storefront-visible boolean product and variant fields that show it, a SKU's value over its product's ([Line inputs](commerce-hooks.md#line-inputs)). Needs a checkout function, a storefront extension or a payment provider. |
| `providers` | 24 in all | Grouped by port. |
| `routes.admin`, `routes.public`, `routes.webhooks` | 40, 20, 10 | `{ name, methods?, description? }`. An admin route also takes `scope?`, `rights?` ([Rights](#rights)) and `external?` ([Devices outside the dashboard](#devices-outside-the-dashboard)). |
| `cron` | 10 | `{ name, schedule }`. |
| `jobs` | 10 | `{ name, title }`. Declaring a job asks for no access. |
| `objects` | 20 types | Typed records in your namespace, each type with up to 4 `indexes`, 2 `unique` sets and 4 `totals`. |
| `customFields` | 50 | Your fields on core resources. |
| `messaging.recipients` | 4 | `{ object, field }`: fields of your objects that may be emailed or texted. |
| `migrations` | 200 | `{ version, description }`, versions increasing. |
| `salesChannels` | 3 | `{ id, name }`. Each becomes the channel `<app id>:<id>`. Page its products with `ctx.api.call("sales_channels.list_products", { path: { id } })` and follow `product.publication_changed`. |
| `features` | 24 | Parts the merchant turns on one at a time. |
| `settings` | 80 | The merchant's form for the app. |
| `admin.pages`, `cards`, `actions`, `widgets` | 10, 20, 20, 5 | Each names an admin route. |
| `admin.listColumns` | 10 | Merchants pick columns; a list shows at most 5. |
| `admin.settingsGroups`, `admin.timeline` | 20, 20 | |
| `storefront.*` | see [Storefront](storefront.md) | Sections, components, skins, extensions, scripts and more. |
| `limits` | | `cpuMs` 5 to 200 (default 50), `wallMs` 100 to 30,000 (default 10,000). |
| `translations` | 20 languages | Your words in other languages by BCP 47 tag, for staff and buyers ([Translations](#translations)). |

**Listing fields** describe the app on the Apps page. They grant nothing, and changing them needs no new approval: `icon` (square SVG or PNG, at most 64 KiB), `tagline` (100 characters), `categories` (3, the main one first: `payments`, `shipping`, `orders`, `inventory`, `returns`, `checkout`, `pricing`, `marketing`, `loyalty`, `store-design`, `content`, `notifications`, `analytics`, `finances`, `support`, `operations`, `compliance`), `screenshots` (6 PNG, JPEG or WebP files, at most 512 KiB each), `support` (`{ url?, email? }`), `privacyPolicyUrl`, `documentationUrl`, `changelogUrl` (https), `countries` (ISO 3166-1 alpha-2, upper case) and `minPlatformVersion`. The packer checks every image file by its bytes and refuses an SVG with scripts, links, external references or entities.

**An app for one country** names it (`countries: ["IN"]`): a store set up there is offered the app in its first steps, with the recommended features ticked. A feature that loads a country's delivery places (regions, cities, areas) says so with `deliveryPlaces: ["IN"]` and asks for `write_places`: the shipping screens then offer it wherever those places are missing.

**Settings types:** `text`, `textarea`, `number`, `boolean`, `select`, `multiselect`, `secret`, `url` (https; with `store: true`, a page of this store instead, a path such as `/pages/protection`: another site's address is refused on save, and one stored before shows as invalid on the settings screen until it is fixed), `email`, `color`. A `secret` is encrypted at rest and masked everywhere. Only `ctx.settings` sees it decrypted. A secret that cannot be opened reads as `null`.

## Access and consent

Your manifest asks; a Super Admin approves. Every `ctx.api` call, timeline write and customer message is checked against the approved access.

### Scopes

| Tier | Scopes | Effect |
| --- | --- | --- |
| Access | `read_products`, `write_products`, `read_inventory`, `write_inventory`, `read_orders`, `write_orders`, `write_payments`, `write_payment_methods`, `write_refunds`, `write_fulfillments`, `write_digital_access`, `write_warranties`, `read_customers`, `write_customers`, `write_marketing`, `read_discounts`, `write_discounts`, `read_content`, `write_content`, `read_objects`, `write_objects`, `read_files`, `write_files`, `read_gift_cards`, `write_gift_cards`, `read_conversations`, `write_conversations`, `write_payouts`, `write_webhooks`, `read_settings`, `write_taxes`, `write_markets`, `write_themes`, `write_navigation`, `write_places`, `write_shipping`, `read_staff`, `read_reviews`, `write_reviews`, `read_analytics`, `read_translations`, `write_translations`, `write_seo`, `write_notification_templates` | Each grants a fixed set of store permissions. A `write_*` scope includes its `read_*` scope. |
| Contact data | `read_customer_names`, `read_customer_emails`, `read_customer_phones`, `read_customer_addresses` | Grant no permission alone. Each reveals one kind of buyer contact data in what your other scopes return. |
| Cost data | `read_product_costs` | Grants only `products.view_costs` and reaches nothing alone: beside `read_orders` it reads what each order earned (`order_margins.list`); purchase orders carry their costs, so `purchase_orders.*` and an app's webhook endpoint for a purchase order topic need it beside `read_inventory` (reads) or `write_inventory` (writes). |
| Capability | `send_messages_any` | Grants no permission. Lets `ctx.messaging` reach any address. |

The consent screen marks these as **Sensitive**: every contact data scope, `read_product_costs`, `send_messages_any`, `write_payments`, `write_payment_methods`, `write_refunds`, `write_gift_cards`, `read_conversations`, `write_conversations`, `write_payouts`, `write_webhooks`, `write_themes`, `write_navigation`, `write_shipping`, `write_taxes`, `write_markets`, `write_translations` and `write_notification_templates`.

Rules worth knowing:

- Stock belongs to `read_inventory` and `write_inventory`, never to `write_products`.
- A buyer question an order cannot be placed without (a `required` checkout attribute, a line input with a `decision`) is listed on the consent screen by its label. One an update adds is optional until it is approved.
- `write_marketing` sends to customers who agreed to marketing. The platform resolves the address and never returns it.
- `write_gift_cards` issues, adjusts and disables cards. The code never reaches the app, `notify` reaches only the owning customer's own contact, the owner of a card with a balance never changes, and what one app issues and tops up in a day stays within the merchant's limit (403 `app_gift_card_limit`).
- `write_digital_access` gives a paid line's buyer their download or licence keys (`digital_access.grant`) and takes them away (`digital_access.revoke`, which has no undo: the consent screen shows it as destructive). `write_orders` reaches neither.
- `write_payments` records money received: against an invoice, as a counter sale's tenders (`orders.create` with `pointOfSale`, beside `write_orders`) or as cash taken at a hand-over (`fulfillments.create` with `cashReceivedMinor`, beside `write_fulfillments`). Without it these are refused with 403 `app_scope_required`. An order your app marks paid keeps its gift cards and downloads on a staff review hold, which only staff release. `write_payment_methods` charges, captures and voids, and lists and removes saved methods, only for your own purchase options. `write_refunds` gives money back.
- `read_conversations` reads the inbox (`conversations.*`): order, store and chat-channel threads and their lines, staff notes included. A chat thread's contact name and address read null without `read_customer_names` / `read_customer_phones`.
- `write_conversations` replies in a thread or adds a staff note (`conversations.create_message`, Idempotency-Key required). The line names your app. A reply reaches the buyer by the thread's own way: email for storefront threads, the chat channel for channel threads.
- `write_payouts` sends money to payees through an installed payout provider (`payouts.create`) and reads the payouts your app sent, never another app's. `payout.*` events reach only the app that sent the payout.
- `write_shipping` sets up delivery: zones and their rates, local pickup points, shipping profiles and which profile a product ships under. Buyers pay the new charges at once.
- `write_themes` changes the shared theme draft, never the live theme. `write_navigation` writes menus. Staff publish the theme and choose where a menu shows.
- `read_translations` and `write_translations` reach every translatable resource's text (`translations.*`: products and their options, option values and SKUs, collections, categories, brands, pages, menus, delivery and payment methods) without the resources' own scopes, and never change the original text. A market's adaptation names its market from `markets.list` (`read_settings`).
- `write_seo` changes the SEO settings (`seo_settings.*`), URL redirects (`url_redirects.*`, `batch_create` for an import) and each product's, category's, collection's, brand's and page's search engine fields (`seo_fields.*`), without `write_products` or `write_content`.
- `write_notification_templates` changes the wording of customer emails and SMS per message and language (`notification_templates.update`), never how or whether they are sent; `read_settings` reads them.
- No scope reaches team management (invitations, roles, sign-in), agent access, the store's own webhook endpoints or app management. `read_staff` reads only the staff directory: names, roles and whether each member is active, never an email, a phone or what they may do.
- An admin route runs as the staff member who opened it: every call it makes through `ctx.api`, `ctx.messaging` and the order helpers gets the app's grant narrowed to what that person may do, and the audit log names them beside your app. A manager without refunds cannot refund through your route. Cron jobs, events and jobs act within the grant, as the Super Admin who approved it.
- An admin route may name one of the app's scopes as its `scope`. Staff then also need that scope's dashboard permission to open the route at all, which keeps them out of a page that would only fail.

### Contact data

Buyer contact data is protected field by field. `address` means the street: address lines, company and neighbourhood. The region (country, admin area, city, delivery places, postal code) is never protected, because shipping, tax and functions need it.

- Without a contact scope, the matching fields of an operation's output read `null`. They are marked `x-scalius-protected` in the contract.
- Filtering or searching by a contact field without its scope is refused with 403 `contact_scope_required`. So is setting one: an app never writes what it may not read (`orders.update`: a contact's name, email or phone, and the shipping and billing addresses).
- A provider port declares the contact data it carries. A courier needs names, phones and addresses. SMS, courier history and messaging need phones. Email needs emails. Address needs addresses. A payment provider receives in `buyer` only the fields its scopes reveal. A manifest that declares a provider without its required scopes is refused.
- Checkout function inputs and event facts carry no contact data, except `cart.validate`'s `contact`, whose fields read `null` without their scopes, as above ([Commerce hooks](commerce-hooks.md#points)).

### Rights

A right is something in your app a merchant lets a person do. It is ticked by name for a role or a person, so a shop can give its cashier the till and nothing else. That person signs in to the dashboard, starts on your screen or page, and finds every other part of the dashboard closed:

```ts fragment
rights: [
  { id: "sell", name: "Sell at the till", lends: ["read_products", "write_orders", "write_payments"] },
  { id: "discount", name: "Give a discount" },
],
routes: { admin: [{ name: "sell", methods: ["POST"], rights: ["sell"] }] },
admin: { screens: [{ id: "till", title: "Till", rights: ["sell"] }] },
```

- `rights` on a route or a screen names the rights that open it: any one of them. Pages, cards, actions and widgets follow their route. A route without `rights` is open to whoever may use the app: staff who may use every app, and those given "Use" of yours, which the role editor lists for each app. Somebody given only a right does not open it, so give a route that everyone needs every right that needs it.
- `request.rights` and `screen.rights` list the rights the person has. Ask your route for what no route of its own guards: `if (discount && !request.rights.includes("discount")) return { status: 403 }`. What a screen hides, its route still has to refuse.
- `lends` names scopes of yours. For a person given that right by name, your admin routes may use them also where the person may not in the dashboard: the cashier's sale is placed, and the dashboard's orders stay closed to them. The merchant reads each beside the right and a Super Admin approves it; an update that lends more waits for that approval. Without `lends`, a route never does more than its person may.
- Everything the person's rights lend is there in every route of yours they open. A buyer's name, email, phone and street in an answer that only lending opened read `null` unless you lend that contact scope too.
- Staff who may use every app have every right, and are lent nothing: they do what they may do themselves.
- `ctx.api`, `ctx.orders`, `ctx.timeline`, `ctx.customers` and `ctx.messaging` ask at each call what the person may do now. A right taken away in the middle of a run ends it there, so send what belongs together in one call. Once the person may not use your app any more, `ctx.messaging` answers `messaging_not_allowed` and `ctx.jobs.start` `jobs_not_allowed`; your own records can still be written until the run ends.
- A right your update drops is taken from everyone who had it. Bring it back under the same id and nobody has it until the merchant ticks it again; a new `name` keeps the ticks.
- Cron, events and jobs have no person, so no rights. A job a route starts runs with all your app was granted: check the right before you start it.
- Say each right's name and description in the merchant's languages: `translations.<tag>.rights.<id>`.

### Consent and approvals

- Activation shows a Super Admin everything the manifest asks for: scopes, hosts, provider ports, message recipients, objects, storefront code, full screens, browser hosts and Buyer UI slots.
- An update never pauses the app: the new code runs at once with the access already approved (anything the new manifest no longer asks for ends with the update), and whatever it asks for beyond that stays off, exactly as if it never asked, until a Super Admin approves it. Build each release to run under the previous grant: a call outside it is refused, a function point, event, provider, route or storefront part outside it is absent, and a blocking function not yet approved as blocking runs as an optional one. An update that asks for the same or less needs no approval.
- Each feature asks for its own access when it is turned on (see [Features](#features)).

## Features

An app with several services declares each as a feature (up to 24). A feature claims, by name, items the manifest declares elsewhere (providers, settings groups, routes, cron jobs, events, functions, admin surfaces, storefront surfaces) and may add its own `scopes` and `allowedHosts`.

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

- Every feature starts off. What no feature claims is the app's base and runs whenever the app runs.
- Turning a feature on asks a Super Admin to approve that feature's access only. Turning it off revokes it at once.
- An off feature registers nothing and costs nothing. Its settings are hidden and absent from `ctx.settings`, but kept for later.
- `ctx.features` lists the features that are on. `lifecycle.enable(ctx, { feature })` runs after a feature is turned on; `lifecycle.disable(ctx, { feature })` runs before it is turned off.
- An item belongs to at most one feature and may point only at items of its own feature or of the base.
- An update keeps the features that are on and starts new ones off.

## Lifecycle

An installed app has one of four states:

| State | Meaning |
| --- | --- |
| `installed` | Installed, not running. New installs and updates waiting for approval sit here. |
| `active` | Running. |
| `disabled` | Turned off by staff, stopped by its limits, or stopped by the emergency switch. |
| `failed` | The store could not load the code or apply an update. The app's page says why. |

### Install

- **Bundled (every host).** An operator adds the app to the store's code and deploys. The Apps page then lists it as installed, not active.
- **Upload or registry (a store with live installs).** A Super Admin installs a release from a registry or uploads the ZIP that `pnpm plugin pack` writes. The store checks the release's SHA-256, its compatibility, its signature and its images, then stores it privately.

Nothing of the app runs after an install. Install refuses a manifest built for an `apiVersion` the store does not support, or a `minPlatformVersion` newer than the store, with a plain reason.

### Activate

A Super Admin reviews the access and activates the app. Required settings must be filled first. The platform then runs pending data updates, then `lifecycle.activate`. The store may still be empty then (no products, no delivery places), and no event tells you when its places are loaded. Only events after the first activation reach the app.

### Update

- An active app loads the new code and runs its data updates at once. If either fails, the previous version comes back and the app's page says why.
- An update that asks for more access keeps the app `active`; only the new access waits for a Super Admin (the dashboard says how many permissions wait). A store can also let checkout continue when one of the app's blocking functions fails: that point then runs as an optional one until the blocking is approved again.
- A bundled app follows the deployed code. If the deployed release cannot be installed, the app becomes `failed` with the reason.
- An update of an installed app must come from the same signing key. The first signed update of an app installed unsigned names a new developer: a Super Admin accepts them in the dashboard before the new code runs, and the app keeps their key from then on. A bundled release is not checked this way.

### Pause and stop

- **Deactivate** (staff) sets `disabled`. `lifecycle.deactivate` runs.
- **Limit breaches.** Five breaches, each within an hour of the last (at most one counted each minute), stop the app, and staff get a notice. A Super Admin starts it again by approving it. CPU time, calls per run and storage size count for every run; [wall time](#limits) counts only for a function.
- **Emergency switch.** The Apps page stops one app, or every app not published by Scalius, at once. It runs no app code.
- While an app is not running, its events wait (see [Events](#events)) and its running jobs fail with `app_inactive`.

### Uninstall

`lifecycle.uninstall(ctx, { keepData })` runs, then the store removes the app. The merchant chooses:

- **Uninstall, keep data.** The app's records, key/value data, custom fields, customer roles, data-update record and settings stay. Waiting event deliveries are cancelled. The dashboard lists the data under Apps, "Data from removed apps", where a Super Admin may delete it later.
- **Uninstall, delete data.** Everything the app owns is deleted: object types and records, custom fields and values, `ctx.kv`, customer roles, jobs, its own webhook endpoints, logs, deliveries and cron runs. Catalogue items the app created and that are in the trash are permanently deleted, unless inventory history, an order or a shown file still needs them. Live catalogue items it created become the store's own.

Uninstalling always deletes the app's own webhook endpoints and drops its waiting events.

### Reinstall and kept data

Kept data belongs to the key that signed the release that wrote it. A bundled or unsigned release has no key.

- A release under the same app id from the **same key** (or, for a bundled or unsigned release, again with no key) reclaims everything, settings included. Data updates already recorded do not run again.
- A release from **another key**, or a move between a signed upload and a bundled or unsigned release, never reclaims the data silently. The install is held. Apps, "Data from removed apps" lists the kept data with the waiting release and two choices:
  - **Delete data.** The data is deleted and the release installs clean.
  - **Hand over data.** A Super Admin confirms that the new release's code may read and change that data. The release then installs and reclaims it.

A held upload offers the same choice in the upload dialog ("Hand over data and install"); a held bundled release shows as waiting in the list and installs as soon as the data is handed over. If the old release kept nothing the new one could read (default settings, no records or values), nothing is held: the new release installs clean.

To move an app to another developer, or from an upload into your store's own bundled code, uninstall it keeping its data, then install the new release and hand the data over.

## Two loaders

One module and one handler contract run in both loaders. Harness tests prove the contract, not equal isolation, deployment behaviour or performance.

| | Bundled | Uploaded or registry |
| --- | --- | --- |
| Where | Every host | A store with live installs: on by default wherever the host supports them |
| Install | Added to the store's code, then deployed | Verified, stored privately, activated from the dashboard; no deploy |
| Execution | In process, as trusted deployment code | A Dynamic Worker isolate per app version |
| Network | Through `ctx.http`; a best-effort guard refuses a plain `fetch` | No outbound network at all; only the platform bridge |
| Bindings | None passed to app code | None |
| CPU limit | Not enforced (a timeout cannot stop synchronous code) | `limits.cpuMs` within the store's ceiling |

### Nothing happens while a file loads

Code outside your handlers runs once, when a file of your app is first loaded, and not inside a request. There Cloudflare refuses `crypto.randomUUID()` and other random values from `crypto`, timers and `fetch`. A file that does one of these at its top level never loads: the app is marked failed and everything it offers, a payment method included, is gone until it is fixed.

```ts fragment
const id = crypto.randomUUID();            // refused: runs while the file loads

function requestId() { return crypto.randomUUID(); } // fine: runs when a handler calls it
```

This holds in both loaders, and for the packages your app imports. A deploy loads every built-in app once before it changes anything, and stops with the app, the file and the line.

A store without the sandbox cannot run uploaded apps: their calls fail as `unavailable` (provider calls as `misconfigured`).

Apps call only `stable` app API operations. The apps Scalius ships are held to the same list.

## Signing and trust

- A release is signed with an Ed25519 key over its app id, version, bundle SHA-256 and the SHA-256 of its canonical manifest (`pnpm plugin pack` writes it). The storefront files are sealed into the bundle, so the signature covers them too.
- `pnpm plugin keygen <dir>` makes a key. `pnpm plugin pack <app> --key <dir>` writes `signature.json` and the upload ZIP. Keep the key out of every repository.
- A store trusts the official key (pinned in code; empty until the official registry exists) and the keys a Super Admin added under Apps, "Registries and trusted developers".
- An upload signed by an unknown key, or not signed, installs only after a Super Admin chooses to trust the key or to install the unsigned app.
- The trust prompt and the app's page show the signing key's **fingerprint**. The developer name beside it is the signer's own label: Scalius does not verify it. A trusted key shows as "Trusted by you", never as a verified developer. Trusting a key is the merchant's decision.
- A registry is a static, signed index any HTTPS host can serve (`pnpm plugin index`). A private app never needs the official registry: sign it with your own key, add the public key as a trusted developer once, and upload.

## Isolation guarantees

What the platform guarantees:

- An app reaches store data only through `ctx`, checked against its approved grant, its scopes' permissions and the operation's tier.
- An uploaded app has no bindings and no network. Its only outside access is `ctx.http` to its approved hosts.
- Values crossing the bridge are structured-cloned.
- Functions and storefront components get their data as input. They do no I/O.
- Each app sees only its own objects, custom fields, `ctx.kv`, customer roles, jobs, webhook endpoints and checkout attributes.
- App JavaScript never runs on cart, checkout, the receipt, account, the payment page or order tracking pages. Buyer UI there is data that core renders.
- Credentials never reach listings, browser output, event payloads or logs. Logs mask secrets, emails and phone numbers.

What it does not guarantee:

- `pnpm dev` enforces no CPU limit: a function that never returns holds the local API until you restart it. After the restart the next checkout stops the app, and goes on without it.
- Bundled code is trusted deployment code, not a sandbox. The `fetch` guard does not cover `WebSocket`, `caches` or sockets. Bundle only code you trust.
- A wall-time limit cannot interrupt synchronous code that blocks a bundled app's event loop.
- Approved browser islands are trusted same-origin JavaScript on public pages.

## Limits

The store's capacity sets each app's ceilings. Your manifest's `limits` apply inside them.

| Limit | Small capacity | Standard capacity |
| --- | --- | --- |
| CPU per run (sandbox) | 50 ms | 200 ms |
| Wall time per run | 10 s | 30 s |
| Platform calls per run | 50 | 1,000 |
| Stored data (records and key/value) | 50 MiB | 1 GiB |
| One file (`ctx.files`) | 10 MiB | 100 MiB |
| Files together | 500 MiB | 500 MiB |
| Event, route and cron runs per minute | 600 | 6,000 |
| `ctx.api.call` calls per minute | 60 | 300 |
| `ctx.http.fetch` requests per minute | 60 | 300 |
| Messages per minute | 60 | 300 |
| Running background jobs | 3 | 10 |
| Jobs waiting for their time, running ones included | 1,000 | 10,000 |
| Database calls a drain spends on job steps | 21 | 300 |
| Held events while not running | 7 days, 2,000 | 30 days, 50,000 |

- A run past the runs-per-minute limit is refused (a route answers 429) and never counts toward stopping the app; the app's log says so at most once an hour.
- A run past its wall time is ended and logged. Only a function's counts as a breach: a function reaches no outside service, so the time is its own. A provider operation, event, cron job, route or job step mostly waits for somebody else's server, so it never counts toward stopping the app; staff get a notice that a service is slow, at most once an hour per app.
- A run over any other limit fails and the app's log records a breach. A function the merchant approved as blocking (`onError: "block"`) is the exception: its run over a limit, like its throw, refuses that checkout and is logged, but never counts as a breach, so a failing blocking app is never stopped for it; staff get a notice about it at most once an hour per app and function point.
- Storage is measured once a day. Above the limit, writes that add data fail with `quota_storage`; deletes still work.
- Checkout functions, provider operations and storefront output are paced by the platform and do not count against runs per minute.
- Past its calls a minute, `ctx.api.call` answers `rate_limited` (429) with `error.details.retryAfterSeconds`; `ctx.http.fetch` and `ctx.messaging` throw `rate_limited`, which has passed after 60 seconds. The refused call did nothing: repeat it with the same `idempotencyKey`. A run cannot wait that long, so let the event be retried, or do the work in a background job and finish it in a later step. A provider operation's calls to its own provider do not count.
- Every `ctx` call that reaches the platform counts as a platform call: records, key/value, custom fields, messages, jobs, `ctx.api.call` and `ctx.http.fetch`. Work bigger than one run (a bulk action on 250 products, a long import) continues in a background job whose steps each stay inside it.
- The SDK's test harness keeps these limits (small capacity unless you pass `capacity: "standard"`), so a test fails where the platform would refuse ([Testing](#testing)).

## `ctx`

What every handler but a checkout function gets:

- `features`: the app's features that are on.
- `plugin`, `store`, `settings`: app id and version; store `name`, `url` (null until the merchant sets Settings > Store details > Web addresses), `currency`, `decimalPlaces`, `timezone`, `locale`; the installation's settings with secrets decrypted.
- `api.call(operation, input)`: calls a stable app-API operation by its app name, the resource and the verb (`orders.get`, `products.create`, `objects.upsert`), with the dashboard's validation, the scopes' RBAC and audit. Each operation has exactly one app name (`stableContract.operations` lists them); a dashboard operation id such as `dashboard.resources.orders.get` is unknown to apps (`api_unknown_operation`, whose message names the app name). Stable operations carry `x-scalius-agent.stability: "stable"` in the OpenAPI contract; their schemas change only additively. Resource reads (`orders.get`, `products.get`, ...) return the same representation a webhook carries, and money is integer minor units beside its `currency`. States are typed with their lists (`ORDER_STATUSES`, `PAYMENT_STATUSES`, `FULFILLMENT_STATUSES` and the rest in `@scalius/plugin-sdk/manifest`), and so are an event's `status` and `previousStatus` facts. Every list you read may gain members: the host delivers a state as stored and never drops an event for it, so handle a value your list does not name by the list's fallback ([value lists](commerce-hooks.md#value-lists-you-read-are-open)). A `switch` over a status that ends in a `never` check still needs a default branch. Decide money from `paymentStatus` and hand-over from `fulfillmentStatus`; `status` is the order's workflow stage. The platform's moves are exported too (`ORDER_MACHINE`, `COD_MACHINE`, `SHIPMENT_MACHINE`, `PAYMENT_MACHINE`, `REFUND_RECORD_MACHINE`, `WARRANTY_CLAIM_MACHINE`, `OBJECT_RECORD_MACHINE`, `REVIEW_MACHINE`): ask `ORDER_MACHINE.reaches(order.status, "cancelled")` before `orders.set_status` instead of copying the table. Every stable operation, with its request, response and scopes, is in [the stable app API reference](operations.md), generated from the sealed contract; every event topic and its facts in [the event reference](events.md). Any other operation refuses with `api_operation_not_stable` (bundled first-party apps may also call `beta` ones by their app name). Returns `{ ok, status, data, error }`. Every stable mutation takes one retry key, `idempotencyKey` (sent as the `Idempotency-Key` header, 8-200 printable characters): a repeat within 24 hours returns the first result, and the same key for a different request is refused (`idempotency_key_reused`). If the first call's answer was lost (its Worker died after the write), a repeat after two minutes never acts twice: a write keyed by the request (orders, payments, refunds, stock, gift cards, batch items) answers its first result, a revision-guarded one refuses as stale, and a create with no key of its own answers 409 `idempotency_outcome_unknown` (read to check before creating with a new key). No request body carries a key. Stock moves (`x-scalius-agent.idempotency: required`) need one. Updates take the `revision` you read as `expectedRevision` (in the body; a DELETE in the query; stock moves take `expectedStockVersion`) and refuse with 409 when it changed. A single resource, read or written, answers `{ <singular>: Resource }`; addresses are the `PostalAddress` shape with place ids under `placeIds`. 60 calls a minute. Every list takes `cursor` and `limit` and answers `{ <plural>, nextCursor }`; every instant is an ISO 8601 date-time string; every error code is lower_snake (`price_changed`, `api_operation_not_stable`) and one of the sealed `APP_ERROR_CODES` (exported here, each with its HTTP status), the same table `PluginPlatformError.code` draws from.
- Setting up a store (a theme's onboarding, a demo pack):
  - `categories.batch_create`, `brands.batch_create` and `products.batch_create` take `{ items }`, each the single create's body plus your `key`, in minor units (the bound is a store limit: at small capacity 12 categories, 19 brands or 6 products a call). Each item answers `created`, `replayed` or `failed`. An item's id derives from its key, so repeating a key creates nothing again, whatever the request's `idempotencyKey`.
  - Collections have a handle (`slug` on `collections.create`/`update`; omitted, it reads as the name).
  - `theme.get`, `theme.apply_template`, `theme.set_section_settings`, `theme.create_page` and `theme.create_section` (Sensitive `write_themes`) change the shared theme draft under `expectedRevision` (the draft's `revision`) and `basePublishedRevision`, and answer the theme as `theme.get` reads it, never the live theme: staff publish. An app applies only its own templates, and the draft it replaces is kept as a restore point.
  - Templates, page presets and section settings may name catalogue content by handle: `@category:<handle>` and `@collection:<handle>` in id lists, `{ "kind": "collection", "handle": "hot-deals" }` as a product source, `/collections/@<handle>` as a link. Handles resolve when the template is applied or listed; a homepage section naming a handle the store lacks is left out and reported (`unresolved`).
  - `menus.get`, `menus.create` and `menus.update` (Sensitive `write_navigation`) write a menu and all its links (a flat list in tree order, `parentKey`, three levels, 150 links; a category or collection link may name a handle) under `expectedRevision`, and publish it with `publish: true`. A refused publish answers `published: false` with `publishError` and keeps the links saved. Where a menu shows (header, footer) stays the merchant's choice.
- Translating, SEO and message wording (a translation, SEO or messaging app):
  - `translations.list`, `.get`, `.set` and `.delete` (`read_translations`, Sensitive `write_translations`): one resource's text in a store language (and a market's adaptation) under its opaque `revision`; every translatable kind, a product's options, option values and SKUs included, is listed by cursor.
  - `seo_settings.*`, `url_redirects.*` (`batch_create`: up to 500 per call, atomic) and `seo_fields.list`/`update` (a product's, category's, collection's, brand's or page's meta fields under its own `revision`) need `write_seo` only.
  - `notification_templates.list`, `.get` (`read_settings`) and `.update` (Sensitive `write_notification_templates`): each customer email's and SMS's wording per message and language.
- `http.fetch(url, init)`: https only, to `allowedHosts`, never localhost or an IP address: answer an outside service in your tests with the harness's `fetch`, or use its public sandbox. Each redirect hop (at most 5) is checked again. Request and response are at most 1 MiB. `timeoutMs` is 1-30,000 (default 10,000). Its requests a minute are in [Limits](#limits). `Set-Cookie` is dropped.
- `customFields` (`get`, `set`): values of the app's own declared fields on one resource. The approved grant must cover the owner type. One lane per owner: your fields go through `ctx.customFields`, the merchant's (`custom` namespace) through `ctx.api.call("custom_fields.get_<owner>_values")` and `set_<owner>_values`, which never show an app another app's fields.
- `messaging`: `email`, `sms`, `chat`, `push` and `notifyStaff` ([Messaging](#messaging)).
- `files`: the files staff gave your forms ([Files](#files)).
- `timeline.add`, `orders`: a line on an order's timeline; its buyer's history, your risk advice and a hold ([Order timeline and risk](#order-timeline-and-risk)).
- `customers.roles`: roles your app gives customers ([Customer roles](#customer-roles)).
- `jobs`: `start(name, { input?, key?, at? })`, `get(id)`, `list({ name?, limit? })`, `cancel(id)` ([Background jobs](#background-jobs)).
- `log`: `debug`, `info`, `warn`, `error`. The platform keeps the newest 500 lines per app and masks secrets, e-mail addresses and phone numbers.
- `objects`, `kv`: your records and your private cache ([Storage](#storage)).

A refusal throws an error with a stable `code` (`object_conflict`, `http_not_allowed`, `rate_limited`). Read it with `platformErrorCode(error)`: the code, or null for any other error.

### Helpers

Small things most apps that talk to a service need, exported by the SDK root:

- `platformErrorCode(error)`: the platform's code when a `ctx` call was refused, else null.
- `decimalToMinor("125.50", "BDT")`: a service's decimal amount as exact integer minor units (`12550`) in the currency's own decimals; null for anything that is not exactly an amount.
- `sameSecret(presented, expected)`: compares a webhook's token or signature in constant time; an empty expected secret never matches.
- `multipartForm({ api_key, to })`: `{ headers, body }` of a `multipart/form-data` request, for `ctx.http.fetch(url, { method: "POST", ...multipartForm(fields) })`.
- `t`, `moneyFor`: your words and amounts for a reader ([below](#a-sentence-in-several-languages)).

## Storage

### Objects

`ctx.objects.<type>` holds typed records of your declared object types (`<app id>.<type>`). Methods: `get`, `getVersion`, `getByHandle`, `put`, `update`, `increment`, `delete`, `query`, `count`, `totals`. The type name `batch` is reserved.

- A type declares up to 40 fields, up to 4 `indexes` and up to 2 `unique` sets. A record is at most 64 KiB; its id is 1 to 128 printable characters.
- An index entry is one field or a list of 1 to 4 fields. `json` and `list.*` fields cannot be indexed. A query gives values for the leading fields of one index, then a range or the order on its next field. A `unique` set also answers an exact lookup on all its fields. `limit` is at most 100 (default 50).
- Every write advances the record's revision. A conditional write passes `expectedRevision` (`null` means "must not exist"). A conflict throws `object_conflict` and changes nothing.
- `update` merges top-level fields and, without a pinned revision, retries the merge so no update is lost. `increment` adds to a whole-number field within optional `min`/`max` bounds (`object_out_of_range`).
- `ctx.objects.batch([...])` writes up to 25 `put`, `delete` and `check` operations across types, all or nothing.
- A unique index violation fails with `object_unique_violation`.
- A status field moves by a declared machine: `moveRecordStatus(ctx.objects.payouts, id, PAYOUT_MACHINE, "paid", { patch })` writes only a move `defineMachine` declares from the status it reads, at the revision it read, and reads again after a conflict, so a late answer never moves a record back (it returns the refusal instead). The [`marketplace` example](../examples/marketplace) keeps its payout records this way.
- A type's `admin` setting (`none`, `read`, `edit`) controls the dashboard's Content, Objects screens. A storefront-visible type exposes only published records.
- Field types: the custom field types below, plus `customer_reference` and `order_reference` (weak references, no cascade).

A conditional write:

```ts fragment
const current = await ctx.objects.balances.getVersion(customerId); // { data, revision } | null
await ctx.objects.balances.put(customerId, next, { expectedRevision: current?.revision ?? null });
// A write landed since (or the record exists when null was expected): `object_conflict`, nothing changed.
```

Any write may answer `object_conflict` when many reach one type at the same moment: nothing was written, so read and try again.

### Ranges and totals

A `where` takes values for an index's leading fields and then at most one range, on its next field: `gte`, `gt`, `lte`, `lt`. The page is then in that field's order. A record without a value there never matches, and a bound is checked as a value of the field is: end a month with `lt` the first of the next. December, for the index `["account", "day"]`:

```ts fragment
await ctx.objects.expenses.query({ where: { account: "rent", day: { gte: "2026-12-01", lt: "2027-01-01" } } });
```

A cursor holds a place in the order, not a copy of the list: a record whose place changes while you page can be skipped or come twice.

A total is a count and sums the store keeps with the records, in the same write, so reading a year costs the same as reading a day. Declare what you group `by` (1 to 4 fields, the one you will give a value for first) and what you `sum` (up to 4 integer or money fields):

```ts fragment
totals: { by_month: { by: ["month", "account"], sum: ["amount"] } },
```

```ts fragment
const { rows } = await ctx.objects.expenses.totals("by_month", { where: { month: "2026-12" }, groupBy: ["account"] });
// [{ key: { account: "rent" }, count: 1, sums: { amount: { amountMinor: 4500000, currency: "BDT" } } }, …]
```

- `where` follows `by` as it follows an index: values for its first fields, then at most one range, on the next. For a span of days by account declare `by: ["day", "account"]`, not the other way round.
- Without `groupBy` there is always exactly one row, of zeros when nothing matches. With it the rows come in the order of the key.
- Writing the same record again changes no sum, so a handler that hears an event twice counts it once. A deleted record, one erased with its customer too, leaves the sum.
- One call adds up at most 10,000 kept rows (days × accounts) and answers at most 500 groups; past either, or with a sum past 9,007,199,254,740,991, it fails with `object_totals_too_wide`. Nothing is ever cut or rounded.
- `by` takes no contact field, no `json` and no `list.*`. A type a `cart.validate` or `checkout.discounts` function reads by key has no totals: every buyer would wait for the same row.
- A money field takes amounts below zero when its declaration says so: `validations: { min: -9000000000000 }`.

An update may add an index, a unique set or a total to a type that has records. The store builds it in the background: a few hundred records at once, the rest within minutes (a store at small capacity spends at most 24,000 written rows a day on it, about 8,000 records). Until it is built, a read through it fails with `object_index_building`, whose message (and `error.details.percent` of `ctx.api.call`) says how much is done; everything else goes on, and writes fill it at once. While a build lasts, the log on your app's page says once a day how far it is, and when it ended: show your users the same, not an error.

- The store knows an index by its fields and a total by what it adds up, never by its place: order them as you like. An index an update drops keeps its records while a place is free, so undoing the update finds it ready.
- An update of a running app whose checkout functions or buyer pages list records through a new index starts when that index is built. Until then the update is refused with `object_index_building`, the version before goes on, and the store builds the index beside its own. An index the running version lists by at checkout keeps its place beside the new version's, so that an update can be undone: four in all, or the update is refused (`installation_incompatible`). Stop listing by one a release before you drop it for a fourth new one. A feature whose function lists records turns on once its index is built.
- While both versions run, a write of either fills what the other needs. A value the installed version cannot index or add up is refused.
- Records that already share a value of a new unique set, or hold more than 256 bytes in a text to be indexed (about 85 letters of Bangla), stop the update with the reason.

### Another app's records

Name the types you read by their full names, and read them as you read your own: `get`, `getVersion`, `getByHandle`, `query`, `count` and `totals`, never a write.

```ts fragment
readAppObjects: ["acme.pos.sessions"],
```

```ts fragment
const { records } = await ctx.objects["acme.pos.sessions"]!.query({ where: { closed_day: "2026-12-26" } });
```

The merchant agrees to each type by name; the other app need not. Its developer may change the type in any release, so read the fields you know and expect none. `where` and `totals` use the indexes and totals the other app declares.

- `object_not_found` with "is not there to read": the other app is not installed, keeps the type from staff (`admin: "none"`), or the merchant has not agreed yet. The yes is for the type that was there: when the other app comes later, or was removed with its data and comes back, your app's page asks the merchant again. Work without the records until then. An app that is only turned off keeps its records, and you read them.
- A type that holds people's emails or phones (a field the other app marks `contact`) needs both `read_customer_emails` and `read_customer_phones`. Without them every read of it answers `object_forbidden`, naming the scopes, and your handler hears nothing of it: the phone may be the record's id. In an admin route, the staff member must be allowed to see contacts too.
- You write nothing there (`object_read_only`). To act together, both apps use the store: a tag, a custom field, an order.

**One app tells another.** The app with the news keeps a type with `events: true`; yours names it, listens and reads. This hears of each loyalty member who moves up:

```ts fragment
readAppObjects: ["acme.loyalty.members"], events: ["object.updated"],
```

```ts fragment
events: {
  async "object.updated"(event, ctx) {
    if (event.facts.objectType !== "oty_acme.loyalty.members") return;
    const member = await ctx.objects["acme.loyalty.members"]!.get(event.resource.id);
    if (member?.tier === "gold") await ctx.messaging.email({ to: { customer: String(member.customer) }, subject: "You are gold", text: "Thank you." });
  },
},
```

Only your handler hears of another app's records; a webhook endpoint of yours never carries them. In a test, `createPluginTestHarness(app, { appObjects: { "acme.loyalty.members": { type, records } } })` puts the other app there; leave it out to test the store without it.

The merchant's own types (`custom.*`) are the `read_objects` scope and `ctx.api.call("objects.list")`.

### Contacts in your records

Say which field holds a person's email or phone, and what goes when the store erases that person:

```ts fragment
fields: [{ key: "phone", name: "Phone", type: "single_line_text", contact: { onErase: "delete" } }, …]
```

`"delete"` removes the record. `"clear"` empties only the field and is for a record whose other fields say nothing about the person, such as a seller's shop: the store cannot see a name or an address standing beside it. The store finds the person however they typed it (`01711-111111`, `+880 1711 111111`), also after your app was removed with its data kept. The field holds the contact alone, no words around it. A field in `messaging.recipients` must have the mark.

What you keep anywhere else (fields without the mark, `ctx.kv`, a service of yours) is yours to erase. The event comes after the store has erased the person: it names an id, and nothing can tell you their phone or email any more. So keep an id beside each copy from the day you make it:

```ts fragment
events: {
  // Somebody with an order or a customer record: keep their `customerId` beside the copy.
  "customer.erased": (event, ctx) => forget(ctx, { customerId: event.facts.customerId }),
  // Somebody who only typed it to you: first put it in a record of a type with `events: true` and
  // `onErase: "delete"`, then keep that record's id beside the copy.
  "object.deleted": async (event, ctx) => {
    if (event.facts.objectType === "oty_acme.restock.waiting") await forget(ctx, { recordId: event.facts.objectId });
  },
}
```

A copy without either id cannot be found again. Nor can the contact of somebody who never became a customer of the store: it erases customers, so a request from anybody else is yours to answer.

### Custom fields

Typed fields on core resources, owned by your namespace: `product`, `variant`, `customer`, `order`, `category`, `collection`, `brand`, `page`. `ctx.customFields.get(ownerType, ownerId)` and `set(...)` read and write only your own fields. The merchant's `custom` namespace is reached through `custom_fields.*` operations, which never show you another app's fields.

Types: `single_line_text`, `multi_line_text`, `integer`, `decimal`, `boolean`, `date`, `date_time`, `url`, `color`, `json`, `money`, `product_reference`, `variant_reference`, `collection_reference`, `media_reference`, `object_reference`. Every type except `boolean` and `json` also has a `list.` form. `object_reference` needs `to`, a qualified object type.

A value reads the same in `ctx.objects`, `ctx.customFields` and a storefront part's records: an `integer` is a number, a `boolean` true or false, `money` `{ amountMinor, currency }`, `json` what you wrote, a list an array of these, and every other type text. A `decimal` is text too (`"27.5"`, never rounded): `Number(value)` before you reckon with it.

#### Text patterns

Text field `validations.regex` matches the whole canonical value, after trimming and newline normalization. The same matcher validates custom fields and object fields, including each item of a text list. It uses Unicode code points and supports:

- Literal characters, `.`, character sets and ranges (`[a-z]`, `[^0-9]`), escaped literals, character classes (`\d`, `\w`, `\s` and their complements), Unicode properties (`\p{L}`, `\P{L}`), and character escapes such as `\t`, `\x41`, `\u0041` and `\u{1F31F}`.
- Concatenation, alternatives (`a|b`), ordinary or noncapturing groups (`(...)`, `(?:...)`), and start/end anchors (`^`, `$`). Groups do not expose captures. Matching is case-sensitive, with no flags; dot excludes line terminators.
- Repetition: `?`, `*`, `+`, `{n}`, `{n,m}` and `{n,}`. Lazy suffixes are accepted and have the same boolean result.

Lookaround, backreferences, named groups, word boundaries (`\b`, `\B` outside a character set), inline flags and possessive repetition are unsupported. Patterns have at most 200 source characters; each finite repetition bound is at most 1,000. Compilation allows at most 2,048 machine states and 4,096 expansion visits. Matching never backtracks and has a cumulative 200,000-work-unit budget per scalar or list, counting input, character predicates and machine traversal. A pattern that exceeds these bounds is refused as an invalid validation, rather than reported as a value mismatch. Simplify the pattern when this occurs.

Since v2.0.0-beta.2, definition writes, app packing, validation, installation, update, activation, feature enable and release restoration reject unsupported patterns before changing state. Previously saved declarations remain readable, and stored values are retained. Replace an unsupported pattern before writing a nonempty value or activating that release. Clearing an optional value or a draft object field remains available without running the pattern; required active object fields still require a value. Disabling or removing an app remains available. This change requires no database migration or manifest-schema change.

### Money

Money crosses every app boundary in one format: integer minor units plus an ISO 4217 code. Resource reads, webhooks, functions and ports carry `*Minor` fields beside a `currency` field. A `money` field of an object or a custom field holds `PluginMoney`, `{ amountMinor, currency }`, in the store currency (`ctx.store.currency`). A `list.money` field holds an array of them. `ctx.objects`, `ctx.customFields`, declared function reads and the HTTP API (`objects.*`, `dashboard.custom_fields.*`) all read and write this one shape:

```ts fragment
// 1,250 taka in a BDT store (2 decimal places)
await ctx.objects.wallets!.put(customerId, { balance: { amountMinor: 125000, currency: ctx.store.currency } });
const wallet = await ctx.objects.wallets!.get(customerId); // { balance: { amountMinor: 125000, currency: "BDT" } }
```

A write refuses (`object_invalid`) a decimal, a bare number, another currency and a fractional `amountMinor`; a negative one too, unless the record field's `min` is below zero. Records hold any minor unit: a cost, a commission or a ledger entry of 12.34 taka is fine. The step a store prices in (whole taka in a new BDT store) holds what a buyer pays: checkout keeps it for every price, add-on and discount your app answers, and `ctx.customFields.set` refuses an amount off it (`custom_fields_invalid`), in the test harness too. Validation bounds (`min`, `max`) on a money field are integer minor units of the store currency. A `where` filter on a money field takes the `PluginMoney` you read or its `amountMinor`; on the HTTP API, `where[price]=125000`. The storefront contract (sections, components, skins and islands) adds the store's text: `StorefrontMoney` is `{ amountMinor, currency, formatted }`, and `formatMoney(context, money)` takes either shape.

### Key/value cache

`ctx.kv` is a private cache with TTLs, never a content API. Values are at most 64 KiB, keys 256 characters, TTLs at most one year, `list(prefix)` at most 1,000 keys. `getVersion` and `compareAndSet(key, expectedRevision | null, value)` give a compare-and-set (`kv_conflict`).

A credential an outside service gives your app (an access token, a refresh token) is written with `secret: true`: the platform encrypts it at rest, as it does your secret settings, and reads answer it opened. A secret value is at most 32 KiB. After the store's encryption key was replaced it reads as null, so fall back to what the merchant saved. The log masks your secret settings, not these: never log one.

A refresh token that works once is lost if two runs spend it, or if a run stops before it saved the new pair. Claim the renewal first, then ask:

```ts fragment
const kept = await ctx.kv.getVersion<Pair>(key);
// Another run claimed it (`kv_conflict`): keep the token that still works, or read again in a moment.
const claim = await ctx.kv.compareAndSet(key, kept?.revision ?? null, { ...pair, renewingSince: Date.now() }, { secret: true });
const next = await renewAt(service, pair.refreshToken);
await ctx.kv.compareAndSet(key, claim.revision, next, { secret: true });
```

Put a hash of the saved credentials in the key, so credentials the merchant saves later start afresh. When the service refuses the pair, say so in the operation's error and with `ctx.messaging.notifyStaff` from a scheduled job. The Bangladesh pack's [`pathao-client.ts`](https://github.com/scaliuslabs/scalius-commerce-lite/blob/mono-repo/plugins/bangladesh/src/pathao-client.ts) is a complete example.

### Data updates

Declare versioned updates of your own data in `manifest.migrations` and one handler each (`migrations: { "1": async (ctx) => { … } }`).

- Each pending update runs once, in order, before the app's next run after an install or update. It is one run with a run's [limits](#limits): change more records than fit in a background job it starts. Checkout functions do not wait for updates.
- A failed update stops the run. A dashboard update then restores the previous version; a bundled app becomes `failed` until fixed.
- A rollback does not reverse data. Make each update safe to run again, and keep the previous version able to read the result: add first, remove in a later version.
- Never renumber or remove a declared update.

## Routes

| Surface | URL | Who may call | Default methods | Body limit |
| --- | --- | --- | --- | --- |
| `routes.admin` | `/api/v1/plugins/<id>/admin/<name>` | Signed-in staff: app access to read, app use to change; with `external: true`, also a device a staff member signed in | `["GET"]` | 1 MiB |
| `routes.public` | `/api/v1/plugins/<id>/public/<name>` | Anyone; 60 requests a minute per client and app | `["GET"]` | 256 KiB |
| `routes.webhooks` | `/api/v1/plugins/<id>/webhooks/<name>` | Anyone; 60 requests a minute per client and route | `["POST"]` | 1 MiB |

- `methods` lists each of `GET POST PUT PATCH DELETE` at most once. Admin and public route names are unique together.
- A handler is `(request, ctx) => { status?, headers?, body? }`. Only active apps answer, and only declared routes and methods.
- A public route or webhook may answer something other than JSON, in place of `body`: one of your app's [files](#files), streamed (`{ file: id }`, with an `ETag`, so who has it already gets 304), or up to 1 MiB of text you wrote now (`{ text: { mediaType: "application/xml", content } }`; also `text/csv` and `text/plain`). A browser saves both, whatever is in them. A file that is gone answers 404, and your app's log says why.
- Cookies never reach a handler. Admin and public handlers see only `accept`, `accept-language`, `content-type`, `idempotency-key`, `if-none-match`, `user-agent` and `x-requested-with`. Webhook handlers see every header except credentials and network headers; `rawBody` holds the exact body for signature checks.
- Every other response is JSON. An app cannot set cookies, CSP, CORS, `content-type` or redirect headers. A public or webhook response is `no-store` unless it sets exactly `cache-control: public, max-age=N` with N at most 300.

**Storefront proxy.** With `storefront.proxy`, `/apps/<id>/*` on the store's origin reaches your public routes. `request.customer` holds the signed-in customer's id and the roles your app gave them, never a session cookie, and only for a navigation or a script's fetch: an image, stylesheet, font or other subresource request (its `Sec-Fetch-Dest`) arrives with no customer, and one from a buyer's own page (account, receipt, checkout, …) never arrives. So a personalised `<img src="/apps/<your app>/…">` cannot show a signed-in buyer's own picture or count: fetch personal data from an island (`fetchApp`) instead. For a page navigation, answer `{ page: { title, description?, component, props, index? } }` (the store draws your `page` component from `props`, at most 64 KiB) or `{ redirect: "/a/store/path" }`. Proxy pages are `noindex` unless `index: true`.

**A page or form for one order.** Write `needs: "order"` on the public route and the store lets in only the buyer of that order: the browser that placed it, or that opened it on Track your order with a code, or the account it is saved to. A guest counts too. The address names the order, `/apps/<id>/return?order=<order id>`; keep the query in your form's `action`.

```ts fragment
// manifest: storefront: { proxy: true }, routes: { public: [{ name: "return", methods: ["GET", "POST"], needs: "order" }] }
return: async (request, ctx) => {
  const { id } = request.order!; // proven; what a form says of an order is only the form's word
  const { data } = await ctx.api.call("orders.get", { path: { id } }); // read_orders
  // …
},
```

Everybody else never reaches your code. A page leads them to Track your order, a script reads 401 `order_proof_required`. A payment link proves nothing: whoever holds it may be paying for somebody else. The order of a person whose data was erased, or one in the trash, is nobody's. `needs: "customer"` asks for a sign-in in the same way (401 `sign_in_required`). Answers of both are never cached. In a test pass the proof: `harness.route("public", "return", { method: "POST", order: { id: "ord_1" }, body })`. The [`returns` example](../examples/returns/src/index.ts) has it all.

### Devices outside the dashboard

Your app's phone app, card reader or till calls your admin routes as a staff member. Mark each route it needs `external: true`; every other route answers it 403. The merchant approves each such route by name, when they install the app and when an update opens another: until then it answers the dashboard only.

1. The device asks for a code: `POST /api/v1/app-sign-in/start` with `{ "appId": "acme.pos", "deviceName": "Till 2" }`. The answer has `userCode`, `verificationUri`, `deviceCode`, `intervalSeconds` and `expiresInSeconds`.
2. It shows (or prints) `userCode` and `verificationUri`. A staff member opens that page of their dashboard and types the code; within seconds, once your device asked again, they read your app's name and the device's, and allow it. Keep asking while the code shows. Do not put the code in the link: the page never reads one, so that a link someone is sent can sign nothing in. They need two-step verification, as for giving an agent access.
3. Meanwhile it asks every `intervalSeconds`: `POST /api/v1/app-sign-in/token` with `{ "deviceCode": "…" }`. 202 means nobody typed it or decided yet. 200 has `token`: store it where the device keeps its secrets. A lost answer is asked again, within ten minutes, and gets the same token. 410 (`sign_in_over`) means the code was refused or its ten minutes are over: start again.
4. It calls your route with `Authorization: Bearer <token>`: `/api/v1/plugins/acme.pos/admin/<name>`. `request.staffId` is the person, and every call acts within their permissions, as from the dashboard.

```ts fragment
const ask = (path: string, body: object) => fetch(`${store}/api/v1/app-sign-in/${path}`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});
const { userCode, verificationUri, deviceCode, intervalSeconds } = await (await ask("start", { appId: "acme.pos", deviceName: "Till 2" })).json();
show(userCode, verificationUri);
let answer = await ask("token", { deviceCode });
while (answer.status === 202) {
  await wait(intervalSeconds * 1000);
  answer = await ask("token", { deviceCode });
}
if (answer.status === 200) save((await answer.json()).token);
```

- The token opens this app's `external` routes and nothing else: no store operation, no other app, no MCP. It works from a device or a server, not from a web page on another site.
- It ends after 90 days without use, after a year in any case, when the person or whoever manages apps signs the device out, when the person changes their password, signs out everywhere, is suspended or removed, and with the app. Your routes then answer 401: ask for a new code. 403 means the person may not do this.
- `POST /api/v1/app-sign-in/end` with the token signs the device out: call it from your app's own "Sign out".
- Codes are limited to 10 a minute per address and 60 per store, and calls with a token to 600 a minute per address; past it the answer is 429 with `Retry-After`.
- Test the device's own code with `createDeviceTestHarness(app)` from `@scalius/plugin-sdk/testing`: its `fetch` answers as a store does, `allow(code)` and `refuse(code)` decide as a staff member, `endSignIns()` makes the next call 401, `offline()` and `online()` cut and restore the line. The [`pos` example](../examples/pos)'s `src/device/phone.ts` is a seller's phone: it signs in, sells as the person who allowed it, and sells once when an answer is lost.

## Admin UI

Admin pages, cards, actions and widgets are drawn by the dashboard from a declarative UI tree your admin route answers. No app code runs in the dashboard's own page: no HTML, style or JavaScript of yours. Work a page of blocks cannot do is a [full screen](#full-screens).

- **Pages** (10) appear under the navigation group their `placement` names (`apps` (default), `orders`, `products`, `customers`, `marketing`, `content`, `analytics`, `settings`), optionally with 2 to 8 tabs, each its own route.
- **Cards** (20) and **actions** (20) appear on the detail page their `target` names: `product`, `variant`, `order`, `customer`, `category`, `collection`, `brand`, `page` or `return` (`cards: [{ id: "points", target: "order", title: "Points", route: "order-points" }]`). Their route reads the same word: `adminContext(request)` answers `target` and `id`. An action may be `bulk` (up to 250 ids) or `destructive`.
- **`target` is the one word** for where a part of your app attaches, in the dashboard and on the storefront: cards, actions, list columns, buyer extensions, skins and (as `targets`) components.
- **Widgets** (5) appear on the dashboard home.
- **The dashboard's language.** `adminLocale(request)` is `en` or `bn`; write your words for both, and numbers in your text with `adminNumber(value, locale)` ("1,250", "১,২৫০"), never `Intl` directly. Money and date cells of a `ui.table` are formatted by the dashboard.
- Answer pages, cards and widgets with `ui.page(...)` or `ui.view(...)`, and buttons and forms with `ui.result(...)`. The builder covers layout (`stack`, `columns`, `section`, `card`, `divider`), text (`heading`, `text`, `badge`, `banner`, `richText`; `ui.text([{ text: "Synced. " }, { text: "Open the log", to: ui.to.page("log") }])` draws a link inside a sentence, underlined), data (`keyValue`, `stat`, `table`, `chart`, `progress`, `empty`, `image`, `link`), and forms (`form`, `textField`, `textarea`, `numberField`, `moneyField`, `select`, `multiSelect`, `checkbox`, `dateField`, `colorField`, `resourcePicker`, `fileField`, `button`). `adminContext(request)` reads the request, including the dashboard language.
- An `image` on an admin page loads only from your approved `allowedHosts` and the store's own media (a product's image address as `products.get` answers it). One from any other host shows its `alt` text: an address your app writes could otherwise carry a buyer's details to a host the merchant never approved.
- **Links** (`ui.to.resource(resource, id)`) open every resource a card or action attaches to: `product`, `variant` (its product's page), `order`, `customer`, `category`, `collection`, `brand`, `page` and `return` (its order's page). `ui.to.page(id)` opens one of your pages; `ui.to.external(url)` an https site in a new tab. `ui.to.file(id)` saves one of your app's [files](#files).

### List columns

`admin.listColumns: [{ id, target, title, type, filterable?, source }]` adds columns to the list its `target` names: `order`, `product` or `customer`. `type` is `text`, `number`, `money` (store integer minor units; the list shows the amount), `date` or `boolean`. `source` is `{ kind: "object", object, field }` (the record whose id is the row's id) or `{ kind: "customField", key }` (your field on what the list holds). `filterable` needs a declared index that starts with the field. Merchants pick the columns; a list shows at most 5.

### Charts, rich text and tables

- **Charts.** `ui.chart(kind, title, labels, series, { format?, currency?, description? })` draws your numbers in the dashboard's own chart style: `line`, `area` or `bar` series (at most 5, one value per label, `null` for a gap, negatives allowed) over up to 100 labels, or a `donut` of one series' shares (up to 5 slices, each zero or more: join the rest as one). `format` writes the values: `number` (default), `percent` (12.5 is 12.5%) or `money` (integer minor units of `currency`, formatted by the dashboard). Keyboard users read each point with the arrow keys; screen readers get the numbers as a table. No code runs: a chart is data.
- **Rich text.** `ui.richText([ui.rich.heading("…"), ui.rich.paragraph([{ text: "Synced " }, { text: "12", bold: true }]), ui.rich.list(["One", "Two"], { ordered: true }), ui.rich.quote("…")])`: paragraphs, headings, quotes and lists of pieces (`{ text, bold?, italic?, code?, to? }`; a link follows a link's rules). Never markup: every piece is drawn as text, so a `<b>` shows as typed. Up to 100 blocks and 10,000 characters.
- **Tables** sort and filter their own rows when a column says its `type` (`text`, `number`, `money`, `date`, `badge` or `boolean`; every cell of a typed column is that type or null) and is `sortable` (a header staff click: largest first for numbers, money and dates, then the other way, then your order) or `filterable` (a `text` column joins the table's search, a `badge` or `boolean` column gets a filter of the values its rows hold). Only the rows a table holds (at most 100): a paged table sorts and filters on your side, so `sortable` and `filterable` are refused beside `pagination`.

### Forms

- Inputs belong in a `ui.form(ui.route(name), submitLabel, children)`; the form sends `{ values }` (by input name) to that admin route, which answers `ui.result(...)` (a toast, `errors` by input name, `refresh`, `navigate` or a new `ui`), or an empty body when there is nothing to say. The dashboard checks what it can first (required, lengths, bounds, formats); check again in your route.
- A form about one record carries its id in `body`: `ui.route("save", { body: { id, revision } })` arrives as `request.body.id` and `request.body.revision`, beside `adminContext(request).values`. Link from a list to one record of the same page with `ui.to.page("charts", { chart: id })`, read as `request.query.chart`.
- `ui.multiSelect(name, label, options, { min?, max? })`: ticks for up to 7 options, a searched list with chips beyond. Sends the chosen values in the options' order.
- `ui.moneyField(name, label, { currency?, value?, min?, max? })`: typed and shown as the dashboard types money (the currency's symbol and decimals, the store's whole-unit rule for its own currency). `value`, `min` (default 0) and `max` are integer minor units of `currency` (default: the store's). Sends `{ amountMinor, currency }` or null.
- `ui.colorField(name, label, { value? })`: a swatch that opens the system colour picker beside a `#rrggbb` field. Sends `#rrggbb` in lower case, or null.
- `ui.resourcePicker(name, label, resource, { multiple?, max?, value?, placeholder? })`: products, variants (SKUs), customers, collections, categories or orders found through the dashboard's own search and named by the dashboard, never by your app. Sends the id or null; with `multiple: true` a list of up to `max` ids (at most 50). Staff who may not see that resource see the field read-only.
- `ui.fileField(name, label, { accept?, maxBytes? })`: the dashboard uploads the file first and the form sends its id; read it with `ctx.files.read` ([Files](#files)).
- `ui.hostField(name, label, { value?, placeholder? })`: an https address your app will send to. Sends it as text, or null ([Addresses the merchant types](#addresses-the-merchant-types)).
- **`visibleWhen`.** Any input, and a `ui.section` inside a form, takes `visibleWhen: ui.when(field).equals(value)` (also `.notEquals(value)`, `.in([values])`, `.truthy()` and `.truthy(false)`), naming an input before it in the same form. While it does not hold, the input (or every input in the section) is not drawn, not checked and **not sent**: its key is absent from `values`, so your route never sees a stale answer staff could not see, and must not require it. Conditions compare the value the form would send: a list equals a value it holds and is `in` a list it shares one with, money compares its `amountMinor`, and a hidden input reads as null, so a chain of conditions hides together.
- **Test it.** `adminUi(harness, route)` from `@scalius/plugin-sdk/testing` runs an admin route and checks its answer as the dashboard does (throwing with the issues staff would see); `nodes("chart")` finds blocks. `submitForm(harness, document, answers, { form?, resource? })` fills in a form, applies `visibleWhen` and the dashboard's checks, and sends exactly the body the dashboard would (or reports `problems` and sends nothing). `pressAction(harness, document, "Delete")` presses a button the same way.

### Addresses the merchant types

A rule that ends in "send it to this address" cannot name the host in its manifest. Say `merchantHosts: true` there, and take the address with a host field in an admin form:

```ts fragment
ui.form(ui.route("save_rule"), "Save", [ui.hostField("webhook", "Where to send it", { value: rule?.webhook })]);
```

```ts fragment
save_rule: async (request, ctx) => {
  const webhook = adminContext(request).values.webhook as string | null;
  await ctx.objects.rules!.put("orders", { webhook });
  return { body: ui.result({ toast: { message: "Saved" } }) };
},
```

When staff save the form, the store asks the owner in its own dialog: "Let Automations send to hooks.example.com?" Your route gets the form only after the yes, and `ctx.http.fetch` reaches that host from then on, in every run.

- The yes is for one exact host (and its port), over https, never a private address; a redirect to another host is refused. An app has at most 20.
- Only a Super Admin can say yes. Other staff are told to ask them, and nothing is sent.
- Your app cannot add a host: a text field, a route or a value you fill in yourself is only text, and `ctx.http.fetch` answers `http_not_allowed`. Expect that code later too: the owner can take a host away on your app's page, and your next request to it is refused.
- An update keeps the hosts. One that drops `merchantHosts` lets them go.
- In a test, `submitForm` stands for the owner's yes, `createPluginTestHarness(app, { merchantHosts: ["hooks.example.com"] })` for one given before, and `harness.merchantHosts.delete(host)` for the day they take it away.

### Build a landing page

An app, or an agent that builds one for the merchant, puts a page into the theme draft with `theme.create_page` (Sensitive `write_themes`). The sections are written as a page preset's (`StorefrontPresetSections`):

```ts fragment
const read = await ctx.api.call("theme.get");
if (!read.ok) return;
const { draft } = read.data.theme;
const made = await ctx.api.call("theme.create_page", {
  body: {
    title: "Eid sale", slug: "eid-sale", expectedRevision: draft.revision, basePublishedRevision: draft.basePublishedRevision,
    sections: [{ type: "product_grid", settings: { title: { en: "Eid sale", bn: "ঈদ সেল" }, source: { kind: "collection", handle: "eid" }, columns: 4, rows: 2 } }],
  },
  idempotencyKey: "eid-sale",
});
```

`theme.create_section` puts one more section on the homepage (`page: "home"`) or a landing page, at `position` or last. Both hold it to the checks of a merchant's own save, and answer the theme as it now reads. A wrong setting names its path; `handle_unresolved` names a collection the store lacks; `page_exists` asks for another slug; a 409 says the draft changed: read it again. Buyers see the page when staff publish the theme. Tell them where it is: it stands in the theme editor under `/pages/eid-sale`.

### Files

`ctx.files` holds your app's own files: a CSV for the accountant, a payslip, a product feed, a courier's label. They are private to your app until you hand one out by its id. There are three ways in:

```ts fragment
// 1. Your app writes it.
const file = await ctx.files.create({ name: "sales-2026-12.csv", mediaType: "text/csv", data: "order,total\n1001,500\n" });

// 2. The store fetches it from a host you may reach: a PDF never passes through your code.
const label = await ctx.files.create({
  name: "label.pdf", mediaType: "application/pdf",
  from: { url: "https://api.courier.example/labels/17", headers: { Authorization: `Bearer ${ctx.settings.api_key}` } },
});

// 3. Staff give it to a form: the value of a ui.fileField is a file's id.
const { text, nextOffset, done } = await ctx.files.read(values.file, { offset: 0 });
```

and three ways out:

```ts fragment
// 1. To staff, from a page: a link, a button (ui.navigate) or a table's link saves it.
ui.link("Save December's sales", ui.to.file(file.id))

// 2. To staff, from a full screen.
await screen.download(file.id);

// 3. To the world, from a public route: https://<store>/apps/acme.feeds/feed never changes, the file behind it does.
feed: async (_request, ctx) => ({ file: await ctx.kv.get<string>("feed"), headers: { "cache-control": "public, max-age=300" } })
```

A long file is written by a job, a piece each step:

```ts fragment
export_year: async (ctx, job) => {
  const { id, cursor } = (job.state ?? { id: null, cursor: null }) as { id: string | null; cursor: string | null };
  const { rows, next } = await readOrders(ctx, cursor); // your own: one page of orders.list as CSV lines
  const file = id ? await ctx.files.append(id, rows) : await ctx.files.create({ name: "2026.csv", mediaType: "text/csv", data: `order,total\n${rows}` });
  if (next) return { state: { id: file.id, cursor: next } };
  await ctx.kv.set("export", file.id); // whole now: hand it out
  return { done: true };
},
```

- **Types:** `text/csv`, `text/plain`, `application/json`, `application/xml`, `application/pdf`, `.xlsx`, `image/png` and `image/jpeg`. Never a web page, an SVG or a script. A PDF, a picture and an `.xlsx` must start as one does, so an error page your service answered in place of a label is refused. Start a CSV in Bangla with `"\uFEFF"`, or Excel shows it broken.
- **Always saved, never shown:** a browser that opens the address of a file or of a `text` answer downloads it.
- **A public route is open to everyone.** A file with somebody's name, phone or pay goes to staff, never through a route. Staff who may open anything of your app can save a file whose id you gave them.
- **An end.** A file lives `ttlSeconds`: 72 hours when you leave it out, from 60 seconds to a year. `delete(id)` ends it at once; whoever is reading it reads to its end, so swap a feed by making the next file, storing its id, then deleting the old one. All of them go with your app's data. When a customer is erased (`customer.erased`), delete the files that name them.
- **Sizes:** one `create` or `append` takes 1 MiB, a file 500 pieces, and 10 MiB at small capacity or 100 MiB at standard. An app keeps 1,000 files and 500 MiB.
- **One writer.** Write a file from one job. A step that runs again after a crash replaces the pieces it wrote before, so nothing is in the file twice.
- `from` goes where `ctx.http.fetch` may, checked again at every redirect, and counts as one of its calls. The store keeps none of the address, the headers and the body. An answer that is not 2xx throws `http_failed`.
- `read` answers text in slices of whole lines. A PDF is handed out, not read.
- In a test, `harness.files()` lists them, `harness.fileBytes(id)` has what is in one, and a screen harness's `downloads` what the person saved.

### Full screens

A till, a label station or a floor plan is your own browser code over the whole window. Declare it and write `src/screens/<id>.ts`:

```ts fragment
admin: { screens: [{ id: "till", title: "Till", placement: "orders" }] },
```

```ts fragment
// src/screens/till.ts
import { defineScreen } from "@scalius/plugin-sdk/screen";

export default defineScreen(async (screen) => {
  const { body } = await screen.call<{ products: { id: string; name: string }[] }>("catalog");
  const list = document.createElement("ul");
  for (const product of body.products) list.append(Object.assign(document.createElement("li"), { textContent: product.name }));
  screen.root.append(list);
});
```

- Up to 5, at most 1 MiB of script and 256 KiB of style (`src/screens/<id>.css`) each. Any library that draws in an element works; `pack` bundles it. Helpers go in folders below `src/screens`. `scope` on a screen also asks the staff member for that scope's permission, as on a route; `rights` names the [rights](#rights) that open it, and `screen.rights` lists the person's.
- It appears in the navigation under its `placement` and opens at an address of its own, under a bar the dashboard draws: your app's name, who is signed in, Close.
- It runs in a sealed frame: no cookies, no storage, no network, no pop-ups, no form posts (a form's `submit` event fires and nothing is sent: read the form and use `screen.call`), pictures only as `data:`, `blob:` or from the store's media. Installing the app asks for it on a line of its own. What it may do is the `screen` it is given:
- `screen.call(route, { method?, subpath?, query?, body?, id? })` calls one of your own `routes.admin` as the signed-in person, within their permissions. `subpath` is plain parts such as `orders/17` (letters, digits, `.`, `_`, `~`, `-`, none starting with a dot); anything else is refused. It resolves with `{ status, ok, body }`, your route's answer whatever its status, and rejects with an error whose `code` says why when your app did not answer: `offline`, `not_declared`, `app_timeout`.
- `screen.queue.add(route, options)` is for work that must not be lost. The call is written to the device before the promise resolves, survives a closed browser, and is sent in order while a screen of your app is open, again under the same id until your app answers. Your route reads the id as `request.headers["idempotency-key"]`: do the work once per id. Answer 2xx when it is done; 429 or 503 makes it wait; any other 4xx, or your fifth 5xx, sets it aside as `refused` (`queue.list()`), to `retry(id)` or `remove(id)`; the dashboard's bar offers to try again too. While your app is off, crashes or does not answer, calls wait and none is set aside, except one that keeps crashing it while others get through. `remove` ends a call for good: one on its way may still reach your route, and is not sent again. `screen.on("answered", …)` hears each outcome. Queued work belongs to the person who queued it, and stays on the device when they sign out.
- `screen.storage` keeps 100 values of 1 MiB on the device for this person, until they sign out: a catalogue to go on selling from. `screen.online()` and `screen.on("connection", …)` tell you about the line.
- `screen.print(html)` prints a page of yours: styles and pictures, no scripts. `screen.scan()` opens the dashboard's camera and resolves with `{ code }`, or null when the person closes it; a barcode reader that types works without it. `screen.download(fileId)` saves one of your app's [files](#files) on the device. `screen.close()` leaves.
- An open screen goes on working without a connection. Opening or reloading one needs a connection.
- Test it with `createScreenTestHarness(app, "till", screenModule, { root })` from `@scalius/plugin-sdk/testing`, in a DOM test environment: its calls run your routes in the plugin harness, `offline()` and `online()` cut and restore the line, `queued()`, `prints` and `scan(code)` do what they say. The [`pos` example](../examples/pos) is a complete till.

## Translations

The manifest is English. `translations.<tag>` (a BCP 47 tag: `bn`, `pt-BR`) gives its words in another language; anything left out shows in English, and a translation of something the manifest does not declare fails to parse. The words under `storefront` are written by language in place instead ([themes](themes.md#7-every-language-and-logical-css)).

```ts fragment
translations: {
  bn: {
    name: "গিফট নোট",
    pages: { slips: "গিফট স্লিপ" },                       // and tabs, cards, actions, widgets, listColumns, timeline, salesChannels
    settings: { wrap_fee: { label: "গিফট র‍্যাপের দাম", help: "…" } }, // and settingsGroups, features
    providers: { wallet: { name: "একমি ওয়ালেট", checkoutName: "মোবাইল ব্যাংকিং", checkoutDescription: "ওয়ালেট ও কার্ড" } }, // by provider id
    checkout: {
      attributes: { gift_receipt: { label: "এটি একটি গিফট" } },            // label, help, choices by value
      lineInputs: { wrap: { label: "গিফট র‍্যাপ", help: "…" } },            // label, help, options by value
      purchaseOptions: { monthly: { title: "মাসিক বাক্স" } },               // title, description
    },
    objects: { slips: { name: "গিফট স্লিপ", fields: { order_id: { name: "অর্ডার" } } } },
    customFields: { product: { giftable: { name: "গিফট করা যায়" } } },
    jobs: { print: "স্লিপ প্রিন্ট করুন" },
  },
},
```

- **Staff** read the dashboard's language: your name, pages, settings, objects, their fields and your custom fields. Your own admin screens pick theirs from `adminContext(request).locale`.
- **Buyers** read the page's language: the product page, the cart, checkout (no-script and quick checkout included) and the order line draw your line inputs, checkout attributes and purchase options in it. A word you leave out falls back like every buyer word (`translationChain()`): the page's language, then the store's default, then your English. The order line keeps the words the buyer saw; the stored values never change.
- **Your checkout functions** hear the buyer's language as `input.language` ([Commerce hooks](commerce-hooks.md#the-buyers-language)): answer add-on titles and error messages in it with `t(input, { en, bn })`.
- `translationCoverage(manifest, "bn")` (`@scalius/plugin-sdk/manifest`) lists every word still English (`missing`) and every sentence whose `{marks}` do not fit (`errors`); a first-party app ships with none.


### A sentence in several languages

Wherever the contract takes an `AppText`, hand it over as it is; the platform shows each reader their exact language (`pt-BR`), else its base language (`pt`), else English. Write:

- one string, in English as the manifest is;
- the sentence by language, English among them: `{ en: "Points", bn: "পয়েন্ট" }`;
- that with values, because digits, grouping and money differ by language:

  ```ts fragment
  {
    words: { en: "Use {points} points (−{off})", bn: "{points} পয়েন্ট ব্যবহার করুন (−{off})" },
    values: { points: 1250, off: { amountMinor: 25_000, currency: "BDT" } },
  } // "Use 1,250 points (−৳250)", "১,২৫০ পয়েন্ট ব্যবহার করুন (−৳২৫০)"
  ```

  A value is a number, an amount in minor units, a string shown as it is (a courier's name), or words by language. Numbers and amounts are written as the rest of the reader's page, also where your words fall back to English ("1.250 left at 18,99 € off" on a German page). Never format a number into the words yourself: a translator cannot move it, and its digits stay in one language.

Your own markup needs a plain string: `t(where, text)` reads an `AppText` for a storefront context, a handler's `ctx`, a function's input, an `adminContext(request)` or a language tag.

An app others may translate names its sentences once: `const words = defineWords({ points: { en: "{n} points", bn: "{n} পয়েন্ট" } })`. They stay `AppText` (`{ words: words.points, values: { n } }`), and the names are the keys a word pack translates, so a key never changes its meaning. Test both: `translationCoverage(manifest, "bn", words)` answers what is `missing` in a language and the `errors` of its marks (one without a value, or one a language leaves out).

### Merchant text in the store's languages

A `text` or `textarea` setting with `translatable: true` is buyer-facing text the merchant enters per store language: the settings form shows one more box for each of the store's other languages. Your functions read it in the buyer's language (`input.language`), then the store's default language, then the setting's own value; an empty box falls back. Name such a setting from a line input (`labelSetting`, `helpSetting`) to let the merchant write its words ([Line inputs](commerce-hooks.md#line-inputs)). The harness takes the merchant's other languages as `settingTranslations` (`{ bn: { decline_text: "…" } }`) and the store's as `defaultLanguage`.

### Settings your storefront parts read

A setting with `public: true` reaches your storefront components as `context.app.settings` (defaults filled, translatable text in the page's language): a plan's price, a policy link. Anyone can read the page, so never mark a secret public (the manifest refuses it); component settings are public already and take neither flag. The dashboard marks a public setting "Shown on your storefront". Test with `fixtureAppContext(manifest, values)` from `@scalius/plugin-sdk/storefront/testing`.

## Messaging

`ctx.messaging` sends `email`, `sms`, `chat` and `push`, and `notifyStaff`. It is refused inside a provider operation. `to` names one person; the platform finds the address and never returns it:

```ts fragment
await ctx.messaging.sms({ to: { order: event.resource.id }, text: { en: "Your order is ready.", bn: "আপনার অর্ডার তৈরি।" }, idempotencyKey: `ready-${event.resource.id}` });
```

| `to` | Reaches | Needs |
| --- | --- | --- |
| `{ customer: id }` | Their own email or phone | `read_customers` |
| `{ order: id }` | The contact given with a placed order, a guest's too, never the parcel's recipient | `read_customers` and `read_orders` |
| `{ address }` | A staff member's email | Nothing extra |
| `{ address }` | An address a declared `messaging.recipients` field holds | The declaration; the consent screen lists it |
| `{ address }` | Anyone else | `send_messages_any`; otherwise `messaging_recipient_not_allowed`. In an admin route also the person's own right to send marketing, or a right of yours that lends `send_messages_any` |

**A yes your app collects** (a pop-up, a chat, a till) goes to the store with the words the person saw, and `write_marketing`:

```ts fragment
const { data } = await ctx.api.call("customer_consents.create", {
  body: { contact: { phone: form.phone }, channel: "sms", words: "Text me offers. I can stop any time.", page: "/products/tee" },
});
data?.consent.status; // "received", or "pending" when the store confirms by e-mail: the same for everybody
```

Somebody new becomes a customer; whoever said no before stays out, and the answer does not tell you: whether a number once said no is not a visitor's to learn. Name a customer you know with `customerId` instead and `status` says how it stands (`subscribed`, `pending`, `unsubscribed`). Start the box unticked, and record it only when they tick it. The customer's page shows staff your app, the page and the words.

With `marketing: true` (`write_marketing`) a message goes only to a subscribed customer, or an order's subscribed customer, at the address they subscribed; email carries the unsubscribe footer. `push` takes a customer, or an order for its signed-in buyer (`delivered: false` for a guest).

A service message or a push reaches everybody the store has dealt with: who ever placed an order, who has an account, and whom staff added. Anybody else is only a name somebody typed into a checkout or a form: `{ order }` of a checkout that waits for its payment or ended without it, and `{ customer }` known only from one, answer `no_contact` and `delivered: false`. To write to them is marketing and needs their consent.

Write each text (`subject`, `html`, `text`, `title`, `body`) as `{ en: "…", bn: "…" }`, or as one string for everyone. The reader's language goes out, else English: that of the order for `{ order }`, of their latest order for `{ customer }`, the store's for `{ address }` and where there is no order. Every language is held to the limits. `html` is finished markup: escape what a buyer typed before you put it in.

### In a chat

`chat` writes to a buyer on WhatsApp, Messenger or Instagram. Those channels take free words only for 24 hours after the buyer last wrote there. After that WhatsApp takes a template the merchant had approved in their own account, and the others take nothing. Give both, and the store sends the one that may go:

```ts fragment
const answer = await ctx.messaging.chat({
  to: { order: orderId },
  text: { en: "Your order is waiting. Pay here: {payLink}", bn: "আপনার অর্ডার অপেক্ষায় আছে। টাকা দিন এখানে: {payLink}" },
  template: { name: ctx.settings.reminder_template, language: "bn", parameters: ["{payLink}"] },
  payLink: orderId,
  idempotencyKey: `pay-reminder-${orderId}`,
});
if (answer.status === "refused" && answer.reason === "window_closed") { /* only text, and the 24 hours are over: try sms */ }
```

- `channel` left out: where the buyer wrote last, else WhatsApp at their phone. Messenger and Instagram need a thread the buyer opened (`no_contact`), and never take a template.
- `template`: ask the merchant for its `name` and `language` in a setting, as their WhatsApp account lists them. The store cannot know which are approved: one WhatsApp refuses answers `provider_failed`.
- `marketing: true` needs the customer's WhatsApp subscription, and keeps the store's quiet hours and weekly limit. On every other channel it is always `no_consent`: nobody can subscribe there.
- What goes is filed in the buyer's thread under your app's name. A buyer who never wrote has no thread, and a template does not open one.
- It goes through the sender the merchant chose; with none, it throws `messaging_unavailable`. To answer a thread you are reading, `conversations.create_message` is enough.

### A pay link

`payLink: orderId` on `email`, `sms` or `chat`, and on `conversations.create_message`, writes that order's private pay link where your words say `{payLink}`, in every language. It needs `read_orders`. The store makes the link as the message leaves and your app never gets it: whoever holds one sees the order. A thread you read back shows "[payment link]" in its place. (An app that itself carries the channel is handed the finished words to deliver: keep none of them.)

The reader must be the order's buyer, which the store tells by where the message goes: the email or phone on the order, one its account proved, or the chat the order was placed in (`conversationId` on `orders.create`). Sharing a customer is not enough: anybody can type a number on Messenger. `refused` then says why there was no link: `nothing_to_pay` (paid or closed), `not_payable` (no online method on, a card already held, a checkout that ran out), `links_off` (staff turned them off), `not_their_order`. `conversations.create_message` answers these as 422 `pay_link_refused` with `details.reason`.

A recipient field is a `single_line_text` field of your own object that leads an index or is unique alone, holding the address exactly as sent. Limits: subject 200 characters, HTML 100 KiB, text 50 KiB, SMS 1,000 characters, chat 3,500 characters.

`email`, `sms` and `chat` answer a `status`:

- `sent`: the provider took it (`duplicate: true`: under this key before);
- `later`: it has not gone and may go from `at` on. Make the same call then: in a job's step, `return { at: answer.at }`;
- `refused`: it does not go.

`later` and `refused` say why. Treat a reason you do not know by its status.

| `reason` | Means |
| --- | --- |
| `no_consent` | Marketing may not go to this person now. The answer never says why: not subscribed, opted out, without an address and unknown read the same |
| `no_contact` | The customer or order has no address on this channel, or the store has not dealt with them yet (never for marketing) |
| `quiet_hours` | Marketing only: it is night where the customer is |
| `limit` | The person had 10 messages from your app in 24 hours; for marketing, the week's from every app together, or your app sent its messages of the minute (any other message throws `rate_limited`) |
| `provider_failed` | The provider certainly did not take it: `refused` when it never takes this message, `later` when it may, for one once the merchant corrects the store's own sender |
| `unconfirmed` | It may have gone, now or in an earlier send under this key, so it is not repeated |
| `window_closed` | A chat takes free words no more, and there was no template that may go instead ([In a chat](#in-a-chat)) |
| `nothing_to_pay`, `not_payable`, `links_off`, `not_their_order` | There is no link to send for the order of `payLink` ([A pay link](#a-pay-link)) |

- One person gets at most 10 emails, SMS and chat messages that are not marketing from your app in 24 hours, counted by their address: a customer, their orders and an address of theirs are one person, their mailbox and their phone two. The next one answers `later`. A message that surely did not go does not count, nor does one to staff, a push, or a reply in a conversation. Whoever must hear of more than ten things a day, such as a seller with many orders, gets one digest of them.
- The store sets the quiet hours and the weekly limit (Settings, Customer accounts, Marketing) for all apps, so do not build your own. Quiet hours follow the clock of the customer's country, else the store's.
- An event can reach your app late, after more has happened. When your words say how an order stands ("we are packing it"), read the order first. The store does this for its own messages, also those your provider carries; it does not know what yours say.
- A marketing message needs an `idempotencyKey` made from what it is about (`cart_${id}:reminder_1`). It goes at most once under that key: a run that died while sending loses the message, and never doubles it.
- In a test, `createPluginTestHarness(app, { refuseMessage })` answers these refusals, `chats: { [customerOrOrderId]: { channel, wroteAt } }` says when a buyer last wrote, and `harness.sent.chats` holds each chat message with what went (`went: { channel, as }`).

## Order timeline and risk

Order risk is an event, not a function: handle `order.created` and call `ctx.orders`.

- `ctx.timeline.add({ orderId, kind, message, fields?, idempotencyKey? })`: the one way an app writes on an order timeline, a line with your app's name (needs `write_orders` and a kind declared in `admin.timeline`). Staff notes (`orders.comment_add`) are the dashboard's, not part of the app API. `message` is plain text (500 characters), `fields` at most 10. The same `idempotencyKey` adds it once.
- `ctx.orders`: actions on a placed order, for event handlers. `riskHistory(orderId)` (needs `read_orders`) counts the buyer's other orders (same customer record or account, newest 100; this one, unpaid online checkouts and deleted orders left out) as `{ orders, delivered, cancelled, returnedToSender, open }`: `delivered` is delivered or completed now (kept in part counts; sent back whole or fully refunded does not), `returnedToSender` is unpaid cash parcels that came back whole (never a return after delivery), `open` is not finished yet. `assessRisk({ orderId, level, reasons })` (needs `write_orders`) records your advice on the order's customer card (`low | medium | high`, up to five reasons of 200 characters). `hold({ orderId, reason })` (needs `write_orders`) holds the order for staff review: it is not shipped, handed over or moved on until staff release it; cancelling stays possible and nothing is cancelled automatically. Gift cards and downloads of an order paid at checkout wait for the `order.created` delivery of every active app granted `write_orders` (at most 10 minutes after the order was placed), so hold from that handler. Each is once per order and app, so a redelivered event changes nothing. `ctx.orders.release({ orderId, expectedRevision })` ends a hold of your own, for an approval flow.

## Customer roles

`ctx.customers.roles` (`read_customers`) keeps your app's own roles on a customer: `grant(customerId, role, { ref? })`, `revoke(customerId, role)` and `list(customerId)`. The signed-in buyer of an order is its `accountCustomerId` (null for a guest), the id checkout functions see as `cart.customer.id`.

- A role is a lower-case letter, then up to 31 letters, digits, `_` or `-`. `ref` is your own id, 1 to 128 printable characters.
- At most 10 roles per app and customer (`customer_roles_limit`). A missing or deleted customer is refused (`customers_not_found`).
- Proxied requests carry them as `request.customer.roles` and checkout functions as `cart.customer.roles`, each app only its own.
- Uninstalling without keeping data deletes them.

## Background jobs

An admin action one run cannot finish is a job. Declare it (`jobs: [{ name, title }]`), start it with `ctx.jobs.start(name, { input, key })` and answer at once. Work that must happen later, such as a reminder, is the same job [with a time](#timed-jobs).

- The platform runs `jobs[name](ctx, job)` one step at a time: right after the response, then every minute until the drain has used its share of database calls and time (21 calls at small capacity, 300 at standard; a step that has begun ends). Jobs of one app may run side by side, the steps of one job never. Each step is a run with the normal run limits.
- A step gets `{ id, name, input, state, step, dueAt }` and answers `{ state?, progress?: { done, total }, message?, done?, at? }`. `state` is at most 64 KiB, `input` 16 KiB, `message` 200 characters (never buyer contact data).
- A step commits with a compare-and-set on the step counter, so a crash repeats at most that step. Derive idempotency keys from `job.id` and `job.step`.
- A failing step is tried three times, a minute apart, then the job fails with `job_step_failed` or `job_invalid_step`.
- A step stopped by a limit a minute (it does not catch a `rate_limited` error from `ctx.messaging` or `ctx.http.fetch`) before it sent anything spends no try: it runs again after a minute, then after longer waits, for about an hour. A step that had already sent something spends one, because it would send that again. So send one message a step, or catch the error and answer your place: `{ state, at }` with the next minute. A marketing message does not throw it: it answers `later` with the time.
- A second start with the same `key` answers the first job (`jobs_key_reused` for another input). Too many running jobs is `jobs_limit`.
- `get`, `list` and `cancel` see only your own jobs: `{ id, name, status: waiting | running | done | failed, progress, message, error, steps, dueAt, createdAt, updatedAt, finishedAt }`. They never appear among the store's bulk runs. Show progress with `ui.progress(...)`; while a live progress is on screen the dashboard re-reads the page every 3 seconds, for at most 10 minutes.

### Timed jobs

```ts fragment
// On order.created: remind in a day, if it is still unpaid then.
await ctx.jobs.start("payment_reminder", {
  input: { orderId },
  key: `payment-reminder:${orderId}`,
  at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
});

// On order.paid: nothing to remind about.
await ctx.jobs.cancel({ name: "payment_reminder", key: `payment-reminder:${orderId}` });
```

- `at` is an ISO 8601 time with its offset. A past time runs at once. A step may answer `{ at }` too, and the next step runs then: "after a day, then after three" is one job.
- **The promise.** A step never runs before its time. It normally runs within a minute or two of it, and later after an outage or behind a backlog. It runs at least once: it may run twice, so give a message or a write an idempotency key made from `job.id` and `job.step`.
- **Check before you act.** Between the start and the step, the order may be paid, changed or cancelled: read it again in the step. `job.dueAt` is the time that was asked for; when the clock is far past it, leave out what no longer makes sense. A marketing message keeps the store's quiet hours by itself: when it answers `later`, answer its `at`. For any other message quiet hours are your rule.
- `ctx.jobs.cancel` takes an id, or the `{ name, key }` the job was started under and answers `null` when there is none. Events may arrive out of order, so a cancel can come before its start: the check in the step is what keeps the reminder from going out.
- **Two bounds.** A time is at most 60 days ahead. A `key` lives as long as its job is kept: while it waits or runs, and at least 90 days after it ends, a cancelled one included. In that time a second start under it answers the first job and does not move its time, so to start again use another key. After that the job may be gone and the same key starts a new one: for "once ever", keep a record of your own.
- While its time has not come and its step has not run, a job is `waiting` (`dueAt` says until when) and does not count as running. An app may have [so many jobs](#limits) waiting and running together; one more is refused with `jobs_limit`, whose message names the limit.
- Several of your jobs may run at the same moment, two reminders of one buyer included: a step must not assume it is the only one.
- While the app is off, stopped or failed, its timed jobs wait; those whose time has passed run when it is back. When it is on but the store cannot run it, they wait too, staff are told, and they run within minutes of it working again. Uninstalling it ends them.
- **Not one job for every order.** A waiting job counts against the [limit](#limits) until its time comes: 300 orders a day, each with a job two weeks ahead, are 4,200 waiting, and small capacity holds 1,000. A job of its own suits what few orders need (an unpaid invoice, a parcel that came back). For something every order gets ("ask for a review after two weeks"), keep a record with its due day and an index on it, and let a cron job work through those that are due, many a step.

## Cron

A schedule has five fields and runs in the store's time zone. The platform checks schedules every 15 minutes at standard capacity and about every 20 minutes at small capacity. A slot runs once and never overlaps the job's previous run. After downtime only the latest missed slot runs, within 24 hours. Use `scheduledAt`, not the clock, for time windows. A scheduled run has the limits of any run, so start a job for work that grows with the store, one record a step: ``ctx.jobs.start("settle_sellers", { key: `settle:${run.scheduledAt}` })``.

## Events

SQL triggers write event facts in the same transaction as the change, so a committed change is never lost. A store writes no event rows for topics nobody subscribes to.

- An event is `{ id, topic, apiVersion, occurredAt, resource: { type, id }, facts }`. Facts carry ids, states and quantities, never contact data, credentials or money. Read the resource with `ctx.api`.
- The catalogue (`EVENT_TOPICS` in `@scalius/plugin-sdk/manifest`; every topic's facts in [the event reference](events.md)) is versioned and grows only by addition. It covers orders, returns, products and publications, variant inventory, purchase orders, transfers, customers and consent, fulfillments, refunds, shipments, payments, abandoned checkouts, discounts and redemptions, reviews, gift cards and their transactions, object records, buyer messages in the inbox (`conversation.message_received`) and payouts (`payout.created`, `payout.updated`, delivered only to the app that sent the payout). Every topic has an emitter: the catalogue names nothing the platform does not send.
- A handler hears of every topic the merchant approved, without the scope that reads the record: it gets ids and states only. `object.*` events tell you of records you may read: your own types (declared with `events: true`), and the merchant's (`custom.*`) while you hold `read_objects`. Of another app's records your handler hears when you name the type in `readAppObjects` and the merchant agreed ([Another app's records](#another-apps-records)).
- Fulfilment and refund events list the order lines they cover (see [Line facts and refunds](commerce-hooks.md#5-line-facts-and-refunds)).
- `customer.erased` (`{ customerId }`) means staff erased the customer's personal data: erase your own copies of that customer (keep only what your books need) and expect no further event for it; their orders stay with the contact scrubbed. The event cannot tell you their phone or email, so mark a field of your records that holds one ([contacts in your records](#contacts-in-your-records)).
- What a rule usually starts from: `order.delivered` (the buyer has it), `order.tags_changed` and `customer.tags_changed` (one event a tag: `event.facts.added.includes("vip")`), `variant.sellable_changed`. An app marks an order for staff and other apps with `ctx.api.call("orders.bulk_tag", { body: { orderIds: [orderId], add: ["gift"] } })`: the tags it has stay, and `orders.list?tag=gift` finds it.
- **What can still be sold** is `sellable` of `variants.get`, the units a buyer could order now, or null when nothing limits it. Never work it out from `onHand`: units promised to orders are in there. Keep a marketplace in step with one handler: `"variant.sellable_changed": (event, ctx) => push(ctx, event.facts.variantId, event.facts.sellable)`. However many orders moved a SKU in a minute, it comes once, with the last number. It is no promise: two buyers of the last unit still meet at the order.
- `order.created` fires when an order is placed, before it is paid (cash on delivery, an invoice, a payment still under way): an app that delivers on it delivers before payment. Deliver a key, a download or anything else sent once paid on `order.paid`.

### An order after it is placed

An order is read as it stands now, never as it was bought. Build for these from the start:

- **It can change, and a paid order can owe again.** Lines, totals and `balanceDueMinor` may change after the order is placed and after `order.paid`. `lines[].quantity` is the units on the line now (units returned or refunded still count; read them with `returns.list` and `refunds.list`). A line kept through a change keeps its `id`, a line taken off is gone, and a line added has a new one.
- **`order.paid` can come again for one order**, with another `event.id`: an order that owes again is paid again. What may happen once per order or line (send a key, write a warranty, earn points) is keyed by the order's or the line's id, never by `event.id`. A line without its key is one still to deliver.
- **Only a placed order is an order.** Drafts and quotes are not: `orders.get` and `orders.list` never return one, and no `order.*` event is sent for one (`orders.quote` answers a price and keeps nothing). A checkout still waiting for its online payment is an order at `status: "incomplete"`: the reads return it, and `order.created` is sent when it leaves that stage (never for one cancelled there).
- **A location belongs to a fulfilment.** The units of one order may leave from several places, in several parcels: read `locationId` and `lines` on each of `fulfillments.list`, or on the `fulfillment.created` event. The order names no location of its own; an in-person sale names its counter in `pointOfSale`.
- **`totalMinor` is what the order costs.** Read it, and never work it out from the subtotal, delivery, tax and discounts: apps add charges to it (a fee for cash on delivery, a gift box; `charges` lists them), and a later version may put more between them. What is still owed is `balanceDueMinor`.
- **`paymentTerms.dueAt` is the final date**, when everything still owed is due. Part of it may be due earlier; what is owed is `balanceDueMinor`.

### Abandoned checkouts

`checkout.abandoned` fires once when a buyer's checkout has been idle an hour. Read it with `abandoned_checkouts.get` (`read_orders`), or page through `abandoned_checkouts.list` (`status`, `updatedSince`, `cursor`).

- A checkout carries its lines (product, variant, title, options, quantity, unit price and line total), subtotal, discount, shipping and total in minor units of its `currency`, the market `presence` and `language` the buyer shopped in, `customerId` (the store's customer for the typed phone, or for the typed email when only that one may be emailed, or null) with that customer's `marketingConsents`, and `recoveryUrl`: a signed link, valid for a week after the buyer's last change, that opens the store with the cart filled again. Name, email and phone need the [contact data](#contact-data) scopes. Prices are what the buyer last saw; the cart prices them again.
- A checkout that became an order is gone: `get` answers 404. Read it again right before you send anything.
- Remind with `ctx.messaging.email({ to: { customer: customerId }, marketing: true, idempotencyKey })` (`read_customers`, `write_marketing`): it goes out only while that customer is subscribed, with the store's unsubscribe footer. The [`cart-recovery` example](../examples/cart-recovery) files a reminder on the event, sends it from a cron after a delay, and never twice; its test shows a buyer who is not subscribed (`createPluginTestHarness(app, { subscribed: { email: [] } })`).

**Delivery to app handlers.**

- At least once. `event.id` is stable across attempts: use it as your idempotency key.
- A handler that throws or times out is retried after 1 min, 5 min, 30 min, 1 h, 3 h, 6 h and 12 h. After 8 attempts the delivery is exhausted; the merchant can retry it from the app's page.
- An app gets only events after its first activation, including those its own writes cause. Write only when something changes, so the handler converges.
- While the app is not running (off, stopped, failed, waiting for approval), its events wait and are delivered oldest first when it runs again, up to the store's bound (7 days and 2,000 events at small capacity, 30 days and 50,000 at standard capacity). Past it the oldest are dropped. To catch up after a longer gap, read with `updatedSince`.

### Your own webhook endpoints

With the Sensitive `write_webhooks` scope, an app keeps up to 5 webhook endpoints of its own (`webhook_subscriptions.*`). Each stays on the app's approved hosts, topics and customer data. The signing secret is returned once.

- An endpoint gets a whole record, so only what you may read through the API: `order.*` needs `read_orders`, as `orders.get` does (the event reference names each topic's read), and `*` needs every one. A subscription to anything else is refused with 403 `app_scope_required`. `object.*` needs no scope: it brings your own records, and the merchant's while you hold `read_objects`. `customer.erased` needs any one scope that shows you customers or their contact data.
- Deliveries are the store's own: the body is `{ id, topic, apiVersion, occurredAt, resource: { type, id }, facts, data }`, where `data` is the resource's sealed representation, projected through the endpoint's customer data.
- Headers: `Scalius-Event-Id` (your idempotency key), `Scalius-Topic`, `Scalius-Api-Version` and `Scalius-Signature: t=<unix seconds>,v1=<hex>`, where the hex is HMAC-SHA256 keyed by the whole secret (`whsec_…`) over `<t>.<raw body>`. Reject signatures older than 5 minutes. `signWebhookPayload` and `verifyWebhookSignature` in `@scalius/plugin-sdk/manifest` compute and check it.
- 10 s timeout, https only, no redirects followed. 8 attempts over about 23 hours. An endpoint with 8 or more failures over a day is disabled and staff are told.
- A body above 512 KiB carries `data: { truncated: true, id, fetch: { appOperation, method: "GET", path } }`: a stable read whose answer carries the same representation, the resource itself (`gift_cards.get` answers `giftCard`) or the list it is in, by `id` (`refunds.list`, a card's `transactions`, `discounts.list?ids=<id>`). `data: null` only means the resource no longer exists.
- The app's live access is checked for each event and again when it is sent. A right taken away can take 15 seconds to stop new deliveries: a round already going out keeps what it read when it began. From then on nothing of that topic is queued for the endpoint, and what waited is cancelled. An app that is off, or whose approver no longer works at the store, sends nothing. `webhook_subscriptions.list` names the topics an endpoint lists and does not get, each with why (`silentTopics`). Uninstalling deletes the endpoints. When the right is back, new events are heard again without a new subscription; those in between do not come later, so catch up with a list's `updatedSince`.

## Failure behaviour

| What fails | What happens |
| --- | --- |
| Event handler throws or times out | Retried on the schedule above; then exhausted and retryable by the merchant |
| App not running | Events wait (bounded); routes do not answer; jobs fail with `app_inactive` |
| Checkout function throws, times out, answers invalidly or exceeds its reads | Left out (`onError: "skip"`), or checkout stops with the store's buyer-safe text (`onError: "block"`, four points only) |
| An admin route answers something the dashboard cannot read | Staff are told: for a button or form also that it may have been done. The reason is in the app's log |
| Buyer UI extension fails | Omitted; it never blocks checkout |
| Storefront component or skin fails or is late | Core draws its own unit (or nothing for a section); the page is not cached |
| An app's page (`/apps/<id>/…`) has a mistake in its `{ page }` or `{ redirect }`, or its route fails | The buyer sees the store's own error page, never JSON |
| Provider operation fails | Follows the `ProviderError` category: `declined`, `retryable` (with `uncertain`), `misconfigured`. Anything else counts as retryable and uncertain. |
| Provider settings incomplete or unreadable | That provider is not ready; its siblings keep working |
| Data update fails | The previous version is restored (bundled: `failed`) |
| Runs per minute exceeded | The run is refused; it never counts toward stopping the app |
| Wall time exceeded outside a function | The run is ended and logged and staff hear that a service is slow; it never counts toward stopping the app |
| Any other limit exceeded | The run fails; five breaches, each within an hour of the last, stop the app |
| Storage over quota | Adding writes fail with `quota_storage`; deletes work |
| Theme names parts of an app that is off, or that its update dropped | Buyers see the store's own design or nothing there; the merchant's words stay, and the dashboard lists the parts |

A refusal of a `ctx.*` call throws an error with a stable `code` from `APP_ERROR_CODES` (`object_conflict`, `http_not_allowed`, `rate_limited`). A refused `ctx.api.call` answers `{ ok: false, status, data: null, error: { code, message, details? } }`. `details` is there only for a code that declares it (`APP_ERROR_CODES[code].details`, a JSON Schema: `payout_outcome_unknown` carries `payoutId`, `validation_error` the first 20 `issues` as `path` and `message`), with exactly the declared fields; every other code carries none.

## Testing

`@scalius/plugin-sdk/testing` runs your handlers in the platform's own runtime over an in-memory bridge, with typed inputs from `fixtures`. It enforces the manifest: declared object types, indexed queries, unique indexes, revisions, allowed hosts.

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

- The harness also runs data updates (`runMigration(version)`, `runMigrations()`) and whole events (`deliver`); `@scalius/plugin-sdk/fixtures` builds typed events, checkout inputs, storefront extension inputs (`fixtures.storefrontExtensionInput(target, overrides?)`, for `harness.extension`), read records and admin requests. Like the host, the harness hands a function or extension only your own app's `cart.attributes`.
- `harness.fn(point, input)` is as strict as checkout: it is typed by point, parses the input with the point's schema (a mismatch throws) and checks the answer the way the host does. An invalid answer returns `ok: false` with `function_invalid_output`, which production skips (or, with `onError: "block"`, stops checkout on). Pass `reads` as the host would resolve them. `ctx.messaging` and `ctx.orders` refuse without the scopes the host requires.
- `harness.records` holds each record as `ctx.objects` reads it: money as `{ amountMinor, currency }`, never bare minor units. Set a record directly (`harness.records.get("slots")!.set(id, data)`) in that same shape.
- `harness.fn(point, input)` reads the function's declared reads from the harness's own records and custom fields, as checkout does, unless the input passes `reads` itself. `harness.commit(result)` then places that order: the answer's holds (`commit`) are written at the revision the function read, all or nothing, or the order is refused with `app_offer_changed`. Two checkouts racing for the last place: run `fn` twice on the same records, commit both, and the second loses (the [`delivery-slots` example](../examples/delivery-slots)).
- `createScreenTestHarness(app, id, screen, { root?, person?, rights?, locale? })` runs a full screen as the dashboard does, its calls through your routes (`offline()`, `online()`, `queued()`, `prints`, `scan(code)`); see [Full screens](#full-screens).
- `createDeviceTestHarness(app)` is the store as your own phone app or card reader speaks to it: `fetch` answers the sign-in calls and your `external` routes (`allow(code)`, `refuse(code)`, `endSignIns()`, `offline()`, `online()`, `calls`); see [Devices outside the dashboard](#devices-outside-the-dashboard).
- `createPixelTestHarness(app, pixel, { settings?, consent?, visitorId? })` runs a pixel as the store's frame does (`emit(fixtures.buyerEvent(name, data?))`, `requests`, `running`); see [Pixels](storefront.md#pixels).

The harness keeps the store's limits as the platform does, small capacity unless you pass `capacity: "standard"`. Every `ctx` call that reaches the platform counts (records, key/value, custom fields, messages, jobs, `ctx.api.call`, `ctx.http.fetch`): the 51st in one run is refused with `quota_subrequests` and recorded in `breaches`, as production records a breach (five stop the app). `ctx.api.call` past the app's calls a minute ([Limits](#limits)) answers `rate_limited` with `details.retryAfterSeconds`, `ctx.http.fetch` past as many throws it, and a fourth running job is refused. Pass `clock: () => now` and move `now` to let a minute pass between runs. A test of bulk work asserts `expect(harness.breaches).toEqual([])`; work larger than one run continues in a background job (`ctx.jobs`), each step inside the budget.

## Versioning

- `apiVersion` names the contract version an app was built for. `SUPPORTED_PLUGIN_API_VERSIONS` lists the versions a store runs.
- Within one version, changes are additive only: new optional manifest fields, new `ctx` methods, new events, new function points, provider operations and stable operations.
- A break needs a new contract version, at most once a year, with a host adapter for the old one; the old version keeps working for at least 24 months after its successor ships. [What we promise](promise.md) has the whole policy and what it does not cover.

See [The contract seal](commerce-hooks.md#8-the-contract-seal) for exactly what is sealed.
