# Commands, installing and upgrading

The SDK carries its own CLI, `scalius-plugin`: an app runs it from the SDK it installed (`npx scalius-plugin <command>`, or the app's npm scripts). In a Scalius checkout `pnpm plugin <command>` runs the same commands with the same answers, and has a few more for the store it operates.

## Commands

For an app, with either CLI. `[app]` is the app's folder; left out, the one you are in.

| Command | What it does |
| --- | --- |
| `create <vendor.name> [--storefront \| --product-block \| --theme] [--dir <folder>]` | Scaffolds an app ([Quick start](../README.md#quick-start)). In a checkout it goes to `plugins/<name>` as a workspace package by default; anywhere else it is a standalone app with the SDK packed into its `vendor/` folder |
| `validate [app] [--previous <release.zip>]` | Checks an app the way a store loads it, one line for each check: manifest, compatibility, handlers, permissions, images, storefront parts (compiled and drawn once), theme templates and page presets (each saved as a merchant would), the packed code (no code from another website, no private or live key, no name a deploy takes for a leaked secret) and bundle size. It warns about HTML an island writes into the page. `--previous` also says what the release takes from stores that have the one before, and what it does to their template updates. What passes here, a store's build passes |
| `build [app]` | Packs the app into its `dist/` |
| `preview [app] [--store sample\|empty\|other] [--out <html>] [--fixture <json>]` | Draws the storefront parts into one HTML file ([Preview](storefront.md#preview)). It checks markup and styles, not checkout actions or islands |
| `dev [app]` | `preview` again after each save |
| `keygen <folder>` | Makes an Ed25519 signing key, `signing-key.pem`. Keep it out of every repository |
| `pack [app] [--key <pem \| folder>] [--developer <name>]` | Writes `dist/` and, with a key, `signature.json` and the upload ZIP |
| `verify [zip \| dist \| app]` | Checks a packed app as a store checks an upload: its manifest, sealed images and storefront files, and its signature |
| `index <dist>... --out <folder> --name <name> [--base-url <url>]` | Builds or extends a static registry |
| `add [app] --scalius <checkout>` | `scalius-plugin` only: runs the checkout's `pnpm plugin add` |

For the store, in a checkout only (`pnpm plugin`):

| Command | What it does |
| --- | --- |
| `add <path \| zip>` | Builds an app into the store ([below](#install-an-app-in-a-store)) |
| `add <vendor.name> --registry <index URL> [--version <v>]` | Installs a signed release from a registry |
| `trust <name> <public key>` | Trusts a developer's key for registry installs |
| `list` | Each bundled app, and whether it is current |
| `build [plugin id ...]` | Packs the bundled apps again (all by default) and regenerates the files below |
| `check` | Judges the packed apps in `installed-apps/` again, as every build and deploy does |
| `remove <plugin id>` | Stops bundling an app and deletes its folder in `installed-apps/`. Uninstall it in the dashboard first |
| `live-installs <on\|off>` | Whether deploys let the store add apps while it runs. On by default, wherever the host supports it |
| `wrangler-config [--local] [--capacity standard]` | Prints the path of the API's Wrangler config (small capacity uses the committed one) |

`pnpm plugin` keeps the checkout's `scalius.plugins.json` and the Workers' generated files in step. Do not edit them by hand.

## Install an app in a store

**A store with live installs:** upload the ZIP on the Apps page, then go on from step 3. An unsigned upload, or one signed by a developer the store does not trust yet, installs only after a Super Admin says so ([Signing and trust](apps.md#signing-and-trust)).

**Any other store, and one you run with `pnpm dev`** (once per checkout: `pnpm install` and `pnpm dev:setup`, which makes the database and an admin to sign in with):

1. `pnpm --dir ~/scalius plugin validate <app>` passes.
2. `pnpm --dir ~/scalius plugin add <app>`, from anywhere. `<app>` is the app's folder, wherever it lives, or what `pack` wrote: the upload ZIP or the `dist` folder. An app outside the checkout is packed, checked as `verify` checks it, and installed as compiled code in `installed-apps/<vendor>-<name>/`; one already under `plugins/` is used where it is. A running `pnpm dev` reloads both Workers by itself in a few seconds. On a deployed store, commit everything `add` changed, `installed-apps/` included, then `pnpm run deploy`, which refuses a checkout with uncommitted files.
3. Open the dashboard: Apps. The app is listed as installed, not active: nothing of it runs yet.
4. As a Super Admin, open the app and fill its required settings (activation refuses with `installation_settings_incomplete` until they are filled).
5. Review the access it asks for and activate it. Its storefront sections, components and skins are then offered in the theme editor.

After a code change run `add` again (or `pnpm plugin build <plugin id>` for an app under `plugins/`). Never edit a file in `installed-apps/`: each build and deploy compares them with what was added and stops on a changed one. What an update may do before it is approved, and moving an app to another developer: [Lifecycle](apps.md#lifecycle).

A first-party app in `plugins/` that is not in `scalius.plugins.json` shows under "Available to install" with its `pnpm plugin add` command.

## Upgrade the SDK

The SDK is versioned with the platform: Scalius 2.0.0-rc.5 ships `scalius-plugin-sdk-2.0.0-rc.5.tgz`. To move an app to a newer SDK:

1. Pack the new SDK into the app's vendor folder (from a checkout of the release; its `dist/` is built first):

   ```sh
   pnpm --dir ~/scalius/packages/plugin-sdk pack --pack-destination ~/code/acme-tally/vendor
   ```

2. Point `package.json` at the new file (`"@scalius/plugin-sdk": "file:vendor/scalius-plugin-sdk-<new version>.tgz"`), delete the old tarball, and run `npm install`. Commit the new tarball, `package.json` and `package-lock.json` together.
3. Run `npm test`, `npm run typecheck` and `npm run validate`. `validate` warns when the installed SDK is not the one `package.json` names (npm install was skipped), and when it was built from other sources than the tools expect.
