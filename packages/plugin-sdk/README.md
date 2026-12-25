# @scalius/plugin-sdk

Build apps and themes for Scalius stores. An app declares what it may do (the manifest) and writes the handlers the platform calls; a theme is an app that draws the storefront. One app runs in many merchants' stores, so it must work in one you have never seen.

## Quick start

An app is an ordinary npm package in a repository of its own. How it reaches a store depends on the store:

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

The scaffold's npm scripts (`validate`, `build`, `preview`, `dev`, `pack`, `verify`) run `scalius-plugin` on the app; `npx scalius-plugin keygen ~/.scalius-keys` makes the Ed25519 signing key `--key` takes (once). An app made with the SDK's own CLI (`npx scalius-plugin create acme.other --dir ../acme-other`) vendors the same SDK build that CLI runs from. The checkout's `pnpm --dir ~/scalius plugin validate ~/code/acme-tally` gives the same answers, and packs an app to the same bytes.

### A block on the product page

```sh
pnpm plugin create acme.fit-tips --product-block --dir ~/code/acme-fit-tips
```

A whole small app: the merchant writes a tip for a size or a colour, the product page shows the product's tips, and the one the buyer chose is marked. Change it from there:

| File | What it is |
| --- | --- |
| `src/index.ts` | The manifest: one record type, the component that reads it, the island. Staff write the records in the dashboard under Content, Objects. |
| `src/storefront.tsx` | The block, drawn on the server from the product and its records |
| `src/islands/tips.ts` | Its browser part: follows the buy form |
| `src/storefront.css` | Its look, on the store's own colours |
| `src/storefront.test.ts` | Both halves together: `renderComponent` with `fixtureObjects`, then `mountIsland` on that markup |
| `preview.json` | The records the preview draws with |

An island follows the buyer's choice and cannot make it: to offer one, link to it, `` `${product.url}?variant=${variant.id}` ``.

`npm run dev` draws it again in `dist/preview.html` after each save (the server's part; `npm test` runs the island). In a store, once the app is active and a record is published, place the block: Online store, Customize, the Products page, Product information, Added by apps, then Publish.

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

## What `create` writes

The scaffold writes `package.json` (no workspace protocol), its own `tsconfig.json`, `src/index.ts` (manifest and handlers: an event, an object, an admin page and a data update), `src/index.test.ts`, with `--storefront` also `src/storefront.tsx` (a section) and its test, an `AGENTS.md` for AI coding agents (with a `CLAUDE.md` pointing to it) and a `.gitignore` that keeps `*.pem` out of version control. `--product-block` writes the block above instead, and `--theme` the theme starter: a template, a section, header, footer and card skins, an island, a stylesheet, placeholder art and tests on three fixture stores ([Build a theme](docs/themes.md)). Inside this repository, `--dir plugins/<name>` (the default) makes a workspace package instead.

## Read on

| You want to | Read |
| --- | --- |
| Know what an app can declare, store, show staff and do in the background | [Apps](docs/apps.md) |
| Draw on the storefront: blocks, sections, islands, pixels | [Storefront](docs/storefront.md) |
| Build a theme that works in every store | [Build a theme](docs/themes.md) |
| Change prices, discounts, delivery or payment methods at checkout, or show something in the cart | [Commerce hooks](docs/commerce-hooks.md) |
| Connect a payment service, courier, SMS gateway or another service | [Providers](docs/providers.md) |
| Read and write the store's data | [Every operation](docs/operations.md), [every event](docs/events.md) |
| Install an app in a store, sign it, upgrade the SDK | [Commands, installing and upgrading](docs/cli.md) |
| Copy from a complete app | [Examples](examples/README.md) |
| Know what stays the same for years | [What we promise](docs/promise.md) |

AI coding tools can read [docs/llms.txt](docs/llms.txt); every scaffolded app carries an `AGENTS.md`.

## License

AGPL-3.0-only with the [Scalius Plugin Exception](PLUGIN-EXCEPTION): an app, theme or client that uses this package only through its exported entry points may be licensed and distributed on any terms, including bundled into a store. The SDK itself, and changes to it, stay under the AGPL.
