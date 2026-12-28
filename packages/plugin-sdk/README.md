# @scalius/plugin-sdk

Build apps and themes for Scalius stores. An app declares what it may do (the manifest) and writes the handlers the platform calls; a theme is an app that draws the storefront. One app runs in many merchants' stores, so it must work in one you have never seen.

## Quick start

An app is an ordinary npm package in a repository of its own. You need Node 24.21 or newer. How the app reaches a store depends on the store:

- **With live installs**, a Super Admin uploads the ZIP that `pack` writes on the Apps page, and the app runs isolated.
- **Without them** (every store at small capacity) the Apps page takes no upload: whoever operates the store runs `add` in its checkout and deploys, and the app runs there as trusted code.

Sign every release with the same key from the first one on: an update signed by another key is refused.

The SDK is not on the npm registry yet, so `create` runs in a Scalius checkout and packs the SDK, with its CLI `scalius-plugin`, into the app's `vendor/` folder (`"@scalius/plugin-sdk": "file:vendor/scalius-plugin-sdk-<version>.tgz"`). Keep that file in the app's repository. After that only `add` needs the checkout. `create` prints these steps with your paths (here the checkout is `~/scalius`):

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

`npx scalius-plugin keygen ~/.scalius-keys` makes the Ed25519 signing key `--key` takes (once). An app made with the SDK's own CLI (`npx scalius-plugin create acme.other --dir ../acme-other`) vendors the same SDK build. The checkout's `pnpm --dir ~/scalius plugin validate ~/code/acme-tally` gives the same answers, and packs an app to the same bytes.

`create` writes a small app with tests: an event, an object, an admin page and a data update, and an `AGENTS.md` for AI coding agents. A flag changes what it starts from:

| Flag | You get |
| --- | --- |
| `--storefront` | The same app with a storefront section and its test |
| `--product-block` | [A block on the product page](#a-block-on-the-product-page) |
| `--theme` | The theme starter ([Build a theme](docs/themes.md)) |

### A block on the product page

```sh
pnpm plugin create acme.fit-tips --product-block --dir ~/code/acme-fit-tips
```

The merchant writes a tip for a size or a colour, the product page shows the product's tips, and the one the buyer chose is marked. Change it from there: `src/index.ts` is the manifest, `src/storefront.tsx` the block drawn on the server, `src/islands/tips.ts` its browser part, `src/storefront.css` its look, `src/storefront.test.ts` tests both halves together, and `preview.json` holds the records the preview draws with.

- `npm run dev` draws it again in `dist/preview.html` after each save (the server's part; `npm test` runs the island).
- An island follows the buyer's choice and cannot make it: to offer one, link to it, `` `${product.url}?variant=${variant.id}` ``.
- In a store, once the app is active: staff write the records under Content, Objects and publish them, then place the block: Online store, Customize, the Products page, Product information, Added by apps, then Publish.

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

Test it with the harness, the platform's own runtime in memory:

```ts fragment
import { createPluginTestHarness } from "@scalius/plugin-sdk/testing";
import tally from "./index";

const harness = createPluginTestHarness(tally);
await harness.event("order.paid", { type: "order", id: "ord_1" }, {}, { id: "evt_1" });
harness.records.get("tally")?.get("paid"); // { count: 1 }
```

## Read on

Every app needs [Apps](docs/apps.md); the rest depends on what yours does.

| You want to | Read |
| --- | --- |
| Know what an app can declare, store, show staff and do in the background | [Apps](docs/apps.md) |
| Change prices, discounts, delivery or payment methods at checkout, show something in the cart, or read and write the store's data | [Commerce hooks](docs/commerce-hooks.md) |
| Look up an operation or an event | [Every operation](docs/operations.md), [every event](docs/events.md) (generated from the contract) |
| Connect a payment service, courier, SMS gateway or another service | [Providers](docs/providers.md) |
| Build a theme that works in every store | [Build a theme](docs/themes.md), then [every token and block key of a template](docs/theme-template.md) |
| Draw on the storefront: blocks, sections, islands, pixels | [Storefront](docs/storefront.md) |
| Arrange and style the cart, the payment step, the receipt and the account | [Private pages](docs/private-pages.md) and [its reference](docs/private-pages-reference.md) |
| Install an app in a store, sign it, upgrade the SDK | [Commands, installing and upgrading](docs/cli.md) |
| Copy from a complete app | [Examples](examples/README.md) |
| Know what stays the same for years | [What we promise](docs/promise.md) |

AI coding tools can read [docs/llms.txt](docs/llms.txt). Which package entry point holds what: [Where the contract lives](docs/README.md#where-the-contract-lives).

## License

AGPL-3.0-only with the [Scalius Plugin Exception](PLUGIN-EXCEPTION): an app, theme or client that uses this package only through its exported entry points may be licensed and distributed on any terms, including bundled into a store. The SDK itself, and changes to it, stay under the AGPL.
