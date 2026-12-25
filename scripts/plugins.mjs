#!/usr/bin/env node
// `pnpm plugin <command>`: the operator's tool for bundled plugins
// (packages/plugin-sdk/docs/apps.md). Plugins compiled into the API Worker are listed
// in scalius.plugins.json; this keeps that lockfile, the generated
// apps/api/src/plugins/bundled.gen.ts, the plugins' listing images
// (assets.gen.ts), the catalog of first-party plugins not bundled
// (catalog.gen.ts) and the sandbox wrapper in step.
//
// The app author's commands (create, validate, build, preview, dev, pack,
// verify, keygen, index) are scripts/plugin-authoring.mjs, shared with the
// SDK's own CLI; `pnpm plugin help` lists them. The store's own:
//
//   pnpm plugin add <path | zip | package>                     pack, check and bundle an app: a folder anywhere, the upload ZIP or a dist folder
//   pnpm plugin add <vendor.name> --registry <index url> [--version <v>]   install a signed release from a registry
//   pnpm plugin trust <name> <public key>                      trust a developer's signing key
//   pnpm plugin remove <plugin id>                             stop bundling a plugin, and delete the folder add made
//   pnpm plugin check                                          the packed apps in installed-apps/ are what was added (each build and deploy runs it)
//   pnpm plugin list                                           what is bundled, and whether it is current
//   pnpm plugin build [plugin id ...]                          repack bundled plugins, regenerate the wrapper (app folders: pack each into dist/)
//   pnpm plugin live-installs <on|off>                         add apps while the store runs (on), or only by a deploy (off)
//   pnpm plugin wrangler-config [--local] [--capacity standard]        print the API Wrangler config to use

import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  ASSETS_GEN,
  ASSETS_GEN_TEXT,
  BUNDLED_GEN,
  CATALOG_GEN,
  INSTALLED_DIR,
  LOCKFILE,
  SANDBOX_RUNTIME_GEN,
  SANDBOX_RUNTIME_GEN_TEXT,
  buildSandboxRuntime,
  isPathSource,
  packForGenerated,
  packPlugin,
  readLockfile,
  renderAssetsGen,
  renderBundledGen,
  renderCatalogGen,
  renderLockfile,
  renderSandboxRuntimeGen,
  root,
  writeIfChanged,
  writeStorefrontGenerated,
} from "./plugin-build.mjs";
import { installedOrigin } from "./plugin-package.mjs";
import {
  installFromRegistry,
  installLocalRelease,
  isPackedRelease,
  moveInstalledRelease,
  packageFolderName,
  parseCommandArgs,
  trustedKeysWith,
  shownPath,
  userPath,
} from "./plugin-registry.mjs";
import { scaffoldFiles } from "./plugin-scaffold.mjs";
import { authoringHelp, buildApps, buildsFolders, PLUGIN_ID, printNotes, runAuthoring } from "./plugin-authoring.mjs";
import { stripJsonc } from "./check-worker-env.mjs";
import { isCommittedHost, resolveHost, withHost } from "./capacity.mjs";

export { scaffoldFiles };
export { isWorkspacePackageDir, packFailure, shellPath, sdkVersion } from "./plugin-authoring.mjs";

const HELP = new Set(["help", "--help", "-h"]);
const API_DIR = join(root, "apps/api");

/**
 * The API Wrangler config path for deploy (`local` for `pnpm dev`). The committed config is the small one; any other
 * choice (scripts/capacity.mjs) is generated beside it, so relative paths still resolve.
 */
export function apiWranglerConfig(host, { local = false } = {}) {
  const base = join(API_DIR, local ? "wrangler.local.jsonc" : "wrangler.jsonc");
  if (isCommittedHost(host)) return base;
  const generated = join(API_DIR, local ? "wrangler.local.deploy.gen.json" : "wrangler.deploy.gen.json");
  writeIfChanged(generated, `${JSON.stringify(withHost(JSON.parse(stripJsonc(readFileSync(base, "utf8"))), host), null, 2)}\n`);
  return generated;
}

/** Whether a lockfile source is a packed app `add` installed: in `installed-apps/`, or in `plugins/`, where 2.0.0-rc.2 and older put it. */
function isInstalledRelease(source) {
  return isPathSource(source) && installedOrigin(resolve(root, source)) !== null;
}

/** Every folder `add` made for an app, in both places. */
function installedFolders(id) {
  return [INSTALLED_DIR, join(root, "plugins")]
    .map((parent) => join(parent, packageFolderName(id)))
    .filter((directory) => installedOrigin(directory)?.id === id);
}

/** Moves the listed packed apps an older `add` put among our sources in `plugins/`. */
async function moveOldInstalls(lockfile) {
  for (const plugin of lockfile.plugins) {
    const from = isPathSource(plugin.source) ? resolve(root, plugin.source) : null;
    if (!from || dirname(from) !== join(root, "plugins") || !isInstalledRelease(plugin.source)) continue;
    const moved = await moveInstalledRelease(from, INSTALLED_DIR);
    rmSync(from, { recursive: true, force: true });
    console.log(`Moved ${plugin.id} from ${plugin.source} to ${relative(root, moved)}, where packed apps live now.`);
    plugin.source = normalizeSource(moved);
  }
}

async function regenerate(lockfile) {
  await moveOldInstalls(lockfile);
  writeIfChanged(LOCKFILE, renderLockfile(lockfile));
  const bundled = writeIfChanged(BUNDLED_GEN, renderBundledGen(lockfile));
  const sandboxRuntime = renderSandboxRuntimeGen(await buildSandboxRuntime());
  const runtime = [writeIfChanged(SANDBOX_RUNTIME_GEN_TEXT, sandboxRuntime.text), writeIfChanged(SANDBOX_RUNTIME_GEN, sandboxRuntime.module)].some(Boolean);
  const packed = await packForGenerated(lockfile);
  const listingImages = renderAssetsGen([...packed.bundled, ...packed.catalog]);
  const assets = [writeIfChanged(ASSETS_GEN_TEXT, listingImages.text), writeIfChanged(ASSETS_GEN, listingImages.module)].some(Boolean);
  const catalog = writeIfChanged(CATALOG_GEN, renderCatalogGen(packed.catalog));
  for (const path of writeStorefrontGenerated(lockfile, packed.bundled)) console.log(`Updated ${relative(root, path)}`);
  if (bundled) console.log(`Updated ${relative(root, BUNDLED_GEN)}`);
  if (runtime) console.log(`Updated ${relative(root, SANDBOX_RUNTIME_GEN)}`);
  if (assets) console.log(`Updated ${relative(root, ASSETS_GEN)}`);
  if (catalog) console.log(`Updated ${relative(root, CATALOG_GEN)}`);
}

/** A path source as the lockfile keeps it: `plugins/<dir>`, or `./<path>` for another folder of this repository. */
function normalizeSource(source) {
  if (!isPathSource(source)) return source;
  const path = relative(root, resolve(root, source)).split("\\").join("/");
  return path.startsWith("plugins/") ? path : `./${path}`;
}

/**
 * A path `add` installs as a packed release first: anything outside this
 * repository (an app folder, packed here, or what `pnpm plugin pack` wrote)
 * and an upload ZIP anywhere. It becomes `installed-apps/<vendor>-<name>/`.
 */
function installsAsRelease(path) {
  return relative(root, path).startsWith("..") || isPackedRelease(path) && statSync(path).isFile();
}

async function add(source) {
  if (!source) throw new Error("Usage: pnpm plugin add <path | zip | package>");
  // A path as typed where the command ran, else as the repository has it (`plugins/<dir>`).
  const path = [userPath(source), resolve(root, source)].find((candidate) => existsSync(candidate));
  if (path) {
    if (installsAsRelease(path)) {
      const installed = await installLocalRelease({ source: path, pluginsDir: INSTALLED_DIR });
      console.log(`Installed ${installed.id}@${installed.version} from ${shownPath(path)} as ${relative(root, installed.directory)}${installed.signer ? ` (signed by "${installed.signer.name}", key ${installed.signer.fingerprint})` : " (unsigned)"}.`);
      return bundle(installed.directory);
    }
    return bundle(path);
  }
  return bundle(source);
}

async function bundle(source) {
  const normalized = normalizeSource(source);
  const packed = await packPlugin(normalized);
  const lockfile = readLockfile();
  const entry = { id: packed.id, version: packed.version, source: normalized, sha256: packed.sha256, draws: packed.draws };
  lockfile.plugins = [...lockfile.plugins.filter((plugin) => plugin.id !== packed.id), entry];
  await regenerate(lockfile);
  // An app that is now built from somewhere else leaves no second copy behind.
  for (const directory of installedFolders(packed.id)) if (directory !== resolve(root, entry.source)) removeInstalled(directory);
  printNotes(packed.notes);
  if (isInstalledRelease(entry.source)) console.log(`Commit ${relative(root, resolve(root, entry.source))} with scalius.plugins.json and the generated files: a deploy ships what is committed.`);
  console.log(`Bundled ${packed.id}@${packed.version} (${packed.sha256.slice(0, 12)}).
A running pnpm dev reloads both Workers by itself: open Apps in the dashboard, then activate it. On a deployed store: pnpm run deploy.`);
}

/** Deletes a folder `add` made (nothing of the author's is in it), and `installed-apps/` with the last one. */
function removeInstalled(directory) {
  rmSync(directory, { recursive: true, force: true });
  if (existsSync(INSTALLED_DIR) && readdirSync(INSTALLED_DIR).length === 0) rmSync(INSTALLED_DIR, { recursive: true });
}

/**
 * The packed apps this store builds in, judged again before each build and
 * deploy (plugin-package.mjs): each is there, holds the files it was added
 * with, and passes the checks it passed then.
 */
async function check() {
  let checked = 0;
  for (const { id, version, source } of readLockfile().plugins) {
    if (!isPathSource(source)) continue;
    if (!existsSync(resolve(root, source))) throw new Error(`${id} is listed in scalius.plugins.json, but ${source} is not here. Commit that folder where the app was added, or run pnpm plugin remove ${id}.`);
    if (!isInstalledRelease(source)) continue;
    if (dirname(resolve(root, source)) !== INSTALLED_DIR) throw new Error(`${id} is a packed app in ${source}, which now holds only sources. Run pnpm plugin build: it moves the app to installed-apps/. Then commit.`);
    const packed = await packPlugin(source);
    if (packed.id !== id || packed.version !== version) throw new Error(`${source} holds ${packed.id}@${packed.version}, but scalius.plugins.json lists ${id}@${version}. Run pnpm plugin build.`);
    checked += 1;
  }
  console.log(`Packed apps: ${checked === 0 ? "none" : `${checked} checked`}.`);
}

async function remove(id) {
  if (!id) throw new Error("Usage: pnpm plugin remove <plugin id>");
  const lockfile = readLockfile();
  const removed = lockfile.plugins.find((plugin) => plugin.id === id);
  // An older remove left the folder: it goes too.
  if (!removed && installedFolders(id).length === 0) throw new Error(`${id} is not bundled.`);
  await regenerate({ ...lockfile, plugins: lockfile.plugins.filter((plugin) => plugin !== removed) });
  for (const directory of installedFolders(id)) removeInstalled(directory);
  console.log(`Removed ${id}. Deploy to drop its code; uninstall it in the dashboard first.`);
}

async function build(ids) {
  const lockfile = readLockfile();
  const selected = ids.length > 0 ? lockfile.plugins.filter((plugin) => ids.includes(plugin.id)) : lockfile.plugins;
  if (ids.length > 0 && selected.length !== ids.length) throw new Error(`Not bundled: ${ids.filter((id) => !selected.some((plugin) => plugin.id === id)).join(", ")}`);
  const packedById = new Map();
  for (const plugin of selected) {
    const packed = await packPlugin(plugin.source);
    if (packed.id !== plugin.id) throw new Error(`${plugin.source} is now ${packed.id}, not ${plugin.id}; remove and add it.`);
    packedById.set(plugin.id, packed);
    console.log(`Packed ${packed.id}@${packed.version} (${packed.sha256.slice(0, 12)})`);
  }
  lockfile.plugins = lockfile.plugins.map((plugin) => {
    const packed = packedById.get(plugin.id);
    return packed ? { ...plugin, version: packed.version, sha256: packed.sha256, draws: packed.draws } : plugin;
  });
  await regenerate(lockfile);
}

async function list() {
  const lockfile = readLockfile();
  console.log(`Live installs: ${lockfile.liveInstalls ? "on, wherever the host supports them" : "off"}`);
  if (lockfile.plugins.length === 0) {
    console.log("No bundled plugins.");
    return;
  }
  for (const plugin of lockfile.plugins) {
    let state = "current";
    try {
      const packed = await packPlugin(plugin.source);
      if (packed.sha256 !== plugin.sha256 || packed.version !== plugin.version) state = `changed (now ${packed.version}, run pnpm plugin build)`;
    } catch (error) {
      state = `broken: ${error.message}`;
    }
    console.log(`${plugin.id}@${plugin.version}  ${plugin.source}  ${plugin.sha256.slice(0, 12)}  ${state}`);
  }
}

function setLiveInstalls(value) {
  if (value !== "on" && value !== "off") throw new Error("Usage: pnpm plugin live-installs <on|off>");
  writeIfChanged(LOCKFILE, renderLockfile({ ...readLockfile(), liveInstalls: value === "on" }));
  console.log(value === "on"
    ? "Live installs on: from the next deploy, apps are added from the dashboard wherever the host supports it."
    : "Live installs off: from the next deploy, only built-in apps run.");
}

async function addFromRegistry(id, flags) {
  const indexUrl = flags.get("--registry");
  if (!id || typeof indexUrl !== "string") throw new Error("Usage: pnpm plugin add <vendor.name> --registry <index url> [--version <v>]");
  if (!PLUGIN_ID.test(id)) throw new Error(`${id} is not a plugin id (vendor.name, lowercase).`);
  const installed = await installFromRegistry({
    id,
    indexUrl,
    version: typeof flags.get("--version") === "string" ? flags.get("--version") : null,
    pluginsDir: INSTALLED_DIR,
    lockfilePath: LOCKFILE,
  });
  console.log(`Downloaded ${installed.id}@${installed.version} from "${installed.registryName}"; signature by ${installed.signer.name} (key ${installed.signer.id}) verified.`);
  await bundle(relative(root, installed.directory));
}

async function trust(name, publicKey) {
  if (!name || !publicKey) throw new Error("Usage: pnpm plugin trust <name> <base64 public key>");
  const lockfile = readLockfile();
  const { key, trustedKeys } = await trustedKeysWith(lockfile, name, publicKey);
  writeIfChanged(LOCKFILE, renderLockfile({ ...lockfile, trustedKeys }));
  console.log(`Trusting ${key.name} (key ${key.id}) for \`pnpm plugin add --registry\`. Apps they sign can now be installed.`);
}

async function main(argv) {
  // `create --help` asks for the help too.
  const [command, ...rest] = argv.some((arg) => arg === "--help" || arg === "-h") ? ["help"] : argv;
  const positional = rest.filter((value) => !value.startsWith("--"));
  switch (command) {
    case "trust": {
      const parsed = parseCommandArgs(rest);
      return trust(parsed.positional[0], parsed.positional[1]);
    }
    case "add": {
      const parsed = parseCommandArgs(rest);
      return parsed.flags.has("--registry") ? addFromRegistry(parsed.positional[0], parsed.flags) : add(parsed.positional[0]);
    }
    case "check":
      return check();
    case "remove":
      return remove(positional[0]);
    case "list":
      return list();
    case "build":
      return buildsFolders(positional) ? buildApps(positional) : build(positional);
    case "live-installs":
      return setLiveInstalls(positional[0]);
    case "sandbox":
      throw new Error("`pnpm plugin sandbox` is gone; use `pnpm plugin live-installs on|off`.");
    case "wrangler-config": {
      const path = apiWranglerConfig(resolveHost({ args: rest, lockfile: readLockfile() }), { local: rest.includes("--local") });
      console.log(relative(API_DIR, path));
      return undefined;
    }
    default:
      if (await runAuthoring(command, rest)) return undefined;
      console.log([...authoringHelp(), ...readFileSync(new URL(import.meta.url), "utf8").split("\n").filter((line) => line.startsWith("//   pnpm plugin")).map((line) => line.slice(5))].join("\n"));
      if (command && !HELP.has(command)) {
        console.error(`✗ Unknown command: ${command}`);
        process.exitCode = 1;
      }
      return undefined;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`✗ ${error.message}`);
    process.exit(1);
  });
}
