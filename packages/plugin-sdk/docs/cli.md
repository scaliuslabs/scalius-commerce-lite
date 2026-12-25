# Commands, installing and upgrading

The SDK carries its own CLI, `scalius-plugin`: an app runs it from the SDK it installed (`npx scalius-plugin <command>`, or the app's npm scripts). In a Scalius checkout `pnpm plugin <command>` runs the same commands and gives the same answers, and has a few more, for the store it operates.

## Commands

- `create <vendor.name> [--storefront | --product-block | --theme] [--dir <folder>]` scaffolds an app with an event, an object, an admin page, a data update and a test, and nothing that runs at checkout (`--storefront` adds a storefront section and its test; `--product-block` makes a block on the product page instead; `--theme` writes the theme starter): a workspace package under `plugins/`, or, anywhere else, a standalone app on the published SDK ([Quick start](../README.md#quick-start)).
- `validate [path]` checks the manifest, compatibility, handlers, permissions, images, the storefront part (compiled and smoke-rendered with its defaults, exactly as `pack` does: a skin that breaks its target's embed rule fails here), every theme template and page preset (each applied to the default theme and run through the store's own save check: readable text in every colour set it shows, private pages, sections; the store's words, path and reason for each refusal), the packed code (no code from another website, no private or live key, no name a deploy takes for a leaked secret; it warns about HTML an island writes into the page) and bundle size, one line each. What it passes, a store's build passes.
- `keygen <dir>` makes an Ed25519 signing key, `<dir>/signing-key.pem` (keep it out of every repository). `pack <path> [--key <pem | dir>] [--developer <name>]` writes `dist/` and, with a key (the PEM, or the folder `keygen` wrote), `signature.json` and the upload ZIP. `verify [zip | dist | app]` checks a packed app as a store checks an upload: its manifest, sealed images and storefront files, and its signature. `index <dist>... --out <dir> --name <name>` builds or extends a static registry. `add <vendor.name> --registry <index URL>` installs a signed release into the fork; `trust <name> <public key>` adds a developer key to the lockfile's `trustedKeys`.
- `build [plugin id ...]` packs the listed bundled apps (all by default) again; given app folders, it packs each into its `dist/` as `scalius-plugin build` does. `list` shows each bundled app and whether it is current. `remove <plugin id>` stops bundling one and deletes its folder in `installed-apps/`. `check` judges the packed apps in `installed-apps/` again, as every build and deploy does. A packed app that 2.0.0-rc.4 or older put into `plugins/` is moved by the next `build`, `add` or `remove`.
- `live-installs <on|off>` records whether deploys let the store add apps while it runs. On is the default, wherever the host supports it.
- `preview <path>` draws the storefront parts into one HTML file, with the values and records of the app's `preview.json`; `dev <path>` draws it again after each save ([Preview](storefront.md#preview)). It checks markup and styles, not checkout actions or islands: test an island with `mountIsland`.
- `wrangler-config [--local] [--capacity standard]` prints the API Wrangler config path. A generated config is `wrangler.deploy.gen.json` (`wrangler.local.deploy.gen.json` with `--local`); small capacity uses the committed config.

`pnpm plugin` keeps the checkout's `scalius.plugins.json` and the Workers' generated files in step (the bundled apps, the sandbox wrapper, the listing images and the catalog of first-party apps the lockfile does not list). Do not edit them by hand.

## Install an app in a store

How a new app reaches a store you run with `pnpm dev` (once per checkout: `pnpm install` and `pnpm dev:setup`, which makes the database and an admin to sign in with; on a deployed small capacity store the same steps work, with `pnpm run deploy` after step 2):

1. `pnpm --dir ~/scalius plugin validate <app>` passes.
2. `pnpm --dir ~/scalius plugin add <app>`, from anywhere. `<app>` is the app's folder, wherever it lives, or what `pnpm plugin pack` wrote: the upload ZIP or the `dist` folder. An app outside the checkout is packed, checked as `verify` checks it, and installed as compiled code in `installed-apps/<vendor>-<name>/`, the way a registry release is; an app already under `plugins/` is used where it is. Either way `add` records it in the checkout's `scalius.plugins.json` and regenerates the Workers' generated app registries. Commit all of it, `installed-apps/` included: `pnpm run deploy` refuses a checkout with uncommitted files.
3. A running `pnpm dev` picks the generated files up by itself: both Workers reload in a few seconds, with no restart.
4. Open the dashboard: Apps. The app is listed as installed, not active: nothing of it runs yet. The Apps page and the scheduled tick sync bundled apps into the database.
5. As a Super Admin, open the app and fill its required settings (activation refuses with `installation_settings_incomplete` until they are filled; optional ones can wait).
6. Review the access it asks for (scopes, hosts, storefront parts) and activate it. Its data updates run, then `lifecycle.activate`. Its storefront sections, components and skins are then offered in the theme editor.
7. After a code change: `pnpm plugin add <app>` again (or `pnpm plugin build <plugin id>` for an app under `plugins/`). Never edit a file in `installed-apps/`: each build and deploy compares them with what was added (`pnpm plugin check`) and stops on a changed one. A new version runs at once with the access already approved; what it newly asks for stays off until a Super Admin approves it.

On a store with live installs, upload the ZIP instead of steps 2 and 3. An unsigned upload, or one signed by a developer the store does not trust yet, installs only after a Super Admin chooses to trust the developer or to install the unsigned app.

The developer key an app was installed with stays its signer: a registry or uploaded update signed by another key is refused (an app installed unsigned has no developer yet: its first signed update waits until a Super Admin accepts the developer who signed it). To move an app to another developer, uninstall it keeping its data and install the new release. App ids under `scalius.*` are reserved for apps bundled with Scalius; a registry or upload install of one is refused.

After the deploy, the app shows on the Apps page as not active. A Super Admin reviews its requests and activates it. A first-party app in `plugins/` that is not in `scalius.plugins.json` shows under "Available to install" with its `pnpm plugin add` command.

## Upgrade the SDK

The SDK is versioned with the platform: Scalius 2.0.0-rc.4 ships `scalius-plugin-sdk-2.0.0-rc.4.tgz`, and each release a new file name, so npm installs it afresh instead of keeping the old build from its lockfile. To move an app to a newer SDK:

1. Pack the new SDK into the app's vendor folder (from a checkout of the release; its `dist/` is built first):

   ```sh
   pnpm --dir ~/scalius/packages/plugin-sdk pack --pack-destination ~/code/acme-tally/vendor
   ```

2. Point `package.json` at the new file (`"@scalius/plugin-sdk": "file:vendor/scalius-plugin-sdk-<new version>.tgz"`), delete the old tarball, and run `npm install`. Commit the new tarball, `package.json` and `package-lock.json` together.
3. Run `npm test`, `npm run typecheck` and `npm run validate`. `validate` warns when the installed SDK is not the one `package.json` names (npm install was skipped), and when it was built from other sources than the tools expect: the checkout's sources for `pnpm plugin`, or the SDK build `scalius-plugin` came with.
