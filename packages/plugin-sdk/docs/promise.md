# What we promise

What stays the same across releases, what does not, how a break is made, and how fresh the data your app reads is. If another page disagrees with this one about the policy, this page holds; if any page disagrees with the code, the code holds.

## Where this stands

- **The contract is provisional until `2.0.0`.** Release candidates may still break it. Every break is listed in the release notes' Breaking table and in the contract's break ledgers in the public repository (`abi.breaks.json`, `stable-operations.breaks.json`, `events.representations.breaks.json`, `contract.breaks.json`). From `2.0.0` the promise below holds without exception.
- There is one contract version today: `2026-10` (`PLUGIN_API_VERSION`, equal to `EVENTS_API_VERSION`).

**"Only adds"** means a new optional field, operation, event, function point, slot, token, error code or list value. It ships in any release. Removing, renaming or retyping something, making an output nullable, adding a required input, changing a default, or refusing at save, install or run something that passes today is a **break**.

## What is covered

Within a supported contract version a release only adds to these. Each is sealed: a committed snapshot refuses anything but growth.

| Surface | What holds |
| --- | --- |
| **The app manifest** | Every field `defineManifest` and `parsePluginManifest` accept ([Apps](apps.md#the-manifest)) |
| **The SDK** | The exported entry points and types: `definePlugin`, `ctx`, the providers, the test harness and fixtures |
| **Functions** | Each point, its input and output, and the failure policies ([Commerce hooks](commerce-hooks.md#2-the-checkout-function-interface)) |
| **Events** | Topics, facts, webhook representations, delivery headers and signing ([Event reference](events.md)) |
| **Devices** | How an app's device signs in and calls your routes ([Devices outside the dashboard](apps.md#devices-outside-the-dashboard)) |
| **Dashboard and Buyer UI** | Documents, surfaces, extensions and their slots |
| **The stable operations** | Names, scopes, parameters, bodies, responses, success statuses and schema names ([reference](operations.md)); the error codes (`APP_ERROR_CODES`) with their meaning, details and HTTP status |
| **Stable provider ports** | Their required operations and schemas |
| **Theme documents** | A stored theme, template or page preset of any `themeVersion` from 10 on is read and upgraded, never reset ([Storefront](storefront.md#stored-themes-and-versioning)). The handles a landing page may not take never grow. |
| **Skins** | What a skin reads: when the store changes a section, your input stays the same ([Skins](storefront.md#skins)) |
| **The component protocol** | The component ABI, slots, targets, embeds, data shapes and the pack format; its limits only loosen |
| **Your header and footer on buyer pages** | What the store accepts of their stylesheet and markup, the host behaviours, the panels and the size caps ([Private pages](private-pages.md#your-header-and-footer-on-the-buyers-own-pages)) |
| **Tokens and hooks** | The CSS variables in [Build a theme](themes.md#7-every-language-and-logical-css) (`STOREFRONT_HOST_CSS_VARIABLES`) and the hooks on the store's public markup (`STOREFRONT_HOST_HOOKS`): [the buy form](storefront.md#styling-the-buy-form), [placed offers and kits](storefront.md#placed-offers-and-kits), related products, the filters wrapper, the sticky buy column and [the phone bar](storefront.md#styling-the-stores-phone-bar). The names hold; their nesting and the classes inside do not. |
| **App markup** | The HTML a skin may hold and the functions a `style` attribute may call ([Storefront security](storefront.md#security)). Inline style is a permanent part. |
| **Limits** | The per-app quotas of both capacities, the function wall time and checkout budget, reads, UI, object, job, message, upload and template sizes, package sizes, and the topics one webhook may name. A maximum only rises. |
| **What the store refuses** | Its action and amount words and where each applies, and the reasons a theme save, a template, a manifest, Buyer UI, a function answer, storefront markup or a pack is refused for. Only the security exception adds one. |
| **Private pages** | Page keys and their routes, part and target names, variants, style targets, tokens, label keys and refusal reasons ([Private pages](private-pages.md)) |
| **Released apps and themes** | Bundles frozen at each release are replayed against the current store: each installs, its templates apply and save, each skin and section draws without falling back, and a buyer's cart and quote answer as they did |

Three more promises:

- A product handed to a skin, a section or a component always has a `price`. Should a store show prices only after sign-in, it draws those products itself and hands them to no app.
- Leaving out a field, a new one included, never means the largest effect: that is always said in words (`lines: "all"`, `amountMinor: "balance"`).
- Every list you read is open: handle a value you do not know as that list says ([commerce hooks](commerce-hooks.md#value-lists-you-read-are-open), [storefront](storefront.md#value-lists-you-read)). That includes the topics and facts your handlers get and a provider port's input. One exception: a new input value of a port that moves money (payment and refund) is sent only to an app whose manifest declares that it handles the value; for any other app the store does not offer that path. No manifest field declares this yet; it comes with the first such value. A list you send is closed.

**When a part of the store is a release behind.** The API deploys before the storefront, and either may be rolled back alone. A build that meets a key it does not know leaves it out and draws the rest, and a list member it does not know reads as that list's default. So a new key always means the old behaviour when it is ignored. A change that hides or restricts something is never a new key: it is a new list member or a raised document version. A theme section shown only in one market or until a date, for example, is stored inside a new section type, so an older build leaves the whole section out instead of drawing it where it should not be.

## What is not covered

- **The database schema.** Apps and themes never see a table, and it may change in any release.
- **Every operation that is not a stable one**: beta and internal operations, the dashboard's and the storefront's REST API (`/api/v1/...`), and agent or CLI commands built on them. An agent's saved script is covered only where it calls stable operations.
- **Anything marked beta**, beta provider ports included.
- **Undocumented DOM and CSS**: core markup, class names, nesting, script order, bundle internals, and any CSS variable `STOREFRONT_HOST_CSS_VARIABLES` does not list (`--mobile-tabs-reserve`, `--theme-ink`, the `--theme-text-*` steps). `--header-height` and `--scalius-z-header` are read by the store's CSS with a fallback but never written: set them yourself if you read them. The listed variables are proven on public pages, not inside the private pages' compiled look.
- **Which error code an operation answers in a given case.** Branch on `code`, and treat one you do not know by its HTTP status.
- **Timing and order** beyond [Consistency](#consistency-of-what-your-app-reads).
- **What the store does with a failure** beyond the declared policy: when a slow or failing app is left out, and how its circuit counts.
- **Event handlers, cron, jobs, routes and provider operations in the replay.** It only checks that they load.
- **Limits not in the sealed table**: an app's outbound HTTP sizes, redirects and timeout, route body sizes, a Buyer UI run's CPU, the offer run's 300 ms, and Cloudflare's own plan limits.
- **A check that refuses more without a new reason or a changed list, limit or pattern.** The seals cannot see it. The private pages' CSS allow-list may shrink for security at any time.
- **The exact markup and data a skin or section is handed.** The shape is sealed and released bundles must still draw, but the bytes are not frozen.

## The security exception

A check may be tightened only to close a security hole. Each one gets a dated note in the release notes that names the check, what it now refuses and what an affected app or theme must change.

- **A stored theme is never dropped.** A value the tighter check refuses is left out (a link reads as no link, a tab or a card is left out) and the rest keeps its design. A private page it refuses falls back to the store's own look on its own, and the merchant's theme page says which page or part and why until a save fixes it ([Private pages](private-pages.md#what-you-set) says when).
- **For an app**, an answer the tighter check refuses is treated like any invalid answer at that point ([Failure policy and limits](commerce-hooks.md#failure-policy-and-limits)).

## How it is enforced

- `node scripts/contract-lock.mjs judge` compares every sealed snapshot with the one of the last release (the newest `v*` tag), in every merge and release check. Growth passes. Anything else, a changed pattern included, needs a ledger entry written since that release that names the exact change: `break`, with what you must change; `security`, backed by a published advisory in the SDK's `advisories` folder; or `wording`, for a clarified meaning of an error code.
- The entries of a release never change, nor do the files it froze.
- `node scripts/contract-lock.mjs breaking` prints the release notes' Breaking table from the ledgers, and a release is refused when its notes leave a row out.
- The public repository carries the snapshots, the ledgers, the rules and the judge, but not the tests.
- Until `2.0.0` this guards against a break nobody noticed, not against a maintainer who edits the rules or a release tag.

**Reading the SDK's types.** A shape you may build grows only by optional members and by values of an open list. An answer's type gains keys: read it, and build one in a test with `sample`. Type a handler's parameter with the SDK's type, not with a narrower union of the values you handle, or a new value is a compile error.

## Versions

- One dated contract version covers everything above. An app declares it as `apiVersion`. A webhook endpoint keeps the version it was created with and sends it as `Scalius-Api-Version`. Install, activation and update refuse a version not in `SUPPORTED_PLUGIN_API_VERSIONS`, with a plain reason.
- From `2.0.0`, a break means a new contract version: at most one a year, each with a host adapter that keeps the old version's shapes for apps that declare it. Themes keep working through the document's upgrade chain.
- A version keeps working for at least 24 months after its successor ships, and what is deprecated in it too. At most two are live at once.
- The adapter does not exist yet: it is built with the first new version, before that version ships. The same goes for the storefront component ABI, of which the store accepts only `1`.

## Consistency of what your app reads

**Stable reads are authoritative.** Each `ctx.api.call` reads the store's database, never a cache. Within a run, reads never go back in time and see every write the run made. A write that another request commits just before or during your run may only show in a later run. Counts and totals in a stable answer are exact when read: a customer's `totalOrders` and `lastOrderAt`, a discount's redemptions and `analytics.get_summary` included. A segment's members are evaluated as you page, so a customer who joins or leaves between pages may be missed or seen once.

**Some things may lag:**

- **Event delivery.** An event is written in the same commit as the change and sent right after it. What does not fit is sent by a run every minute, a few deliveries at small capacity and more at standard. Under a burst events can wait minutes, and no upper bound is promised. While your app is not running, its events wait up to the store's bound ([Events](apps.md#events)).
- **A webhook's `data`** is read when each attempt is sent, so it can be newer than the event's `facts`.
- **States set outside the store.** A shipment's `status` is what its courier last reported (`rawStatus`, `lastCheckedAt`). A payment or refund stays `pending` until its provider settles.
- **Storefront data a theme draws** can be behind a write by about a second, a target and not a promise. Recommendations follow a catalogue write and a daily rotation; popular products are computed nightly from the last 30 days of orders.

**Events are delivered at least once and may arrive out of order.** The events of one commit have no set order between them, and a retried delivery can arrive after a later event. So:

- Key your work by `event.id` (for webhooks, `Scalius-Event-Id`), so a repeat changes nothing. Key what may happen once per order by the order: `order.paid` can come again with another id ([An order after it is placed](apps.md#an-order-after-it-is-placed)).
- Treat an event as a sign that something changed, then read the resource. Compare its `revision` or `updatedAt` with what you stored, and skip anything older.
- Write under `expectedRevision`. A 409 means someone wrote first: read again and decide again.
- After a gap, catch up with [`updatedSince`](commerce-hooks.md#following-a-list) instead of replaying events.
