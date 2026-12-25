// Build steps of the plugin platform (packages/plugin-sdk/docs/apps.md), shared by
// `pnpm plugin` (scripts/plugins.mjs) and the tests that prove generated
// files are fresh:
//
// - packPlugin: bundles one plugin into `dist/plugin.js` (the sandbox bundle;
//   its SHA-256 is the plugin version's fingerprint in both loaders),
//   validates its manifest and checks its handlers against it, and checks
//   and carries its listing images (icon, screenshots);
// - buildSandboxRuntime: compiles the wrapper module every sandboxed plugin
//   isolate runs (apps/api/src/plugins/runtime/sandbox-entry.ts);
// - render*: the generated TypeScript the API Worker compiles: the bundled
//   plugins, their listing images and the catalog of first-party plugins
//   this deployment does not bundle.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { CHECKOUT, loadEsbuild, loadPluginContract, SDK_DIR } from "./plugin-host.mjs";
import { changedInstalledFile, installedOrigin, requirePackage } from "./plugin-package.mjs";
import { jsStringLiteral } from "./text-escape.mjs";

export { loadEsbuild, loadPluginContract, SDK_DIR };

/** The Scalius checkout (scripts/plugin-host.mjs); in the SDK's own CLI, where it runs. */
export const root = CHECKOUT ?? process.cwd();
export const LOCKFILE = join(root, "scalius.plugins.json");
export const BUNDLED_GEN = join(root, "apps/api/src/plugins/bundled.gen.ts");
export const SANDBOX_RUNTIME_GEN = join(root, "apps/api/src/plugins/sandbox-runtime.gen.ts");
/** The wrapper's code itself: a Text module (a string workerd does not compile at isolate start). */
export const SANDBOX_RUNTIME_GEN_TEXT = join(root, "apps/api/src/plugins/sandbox-runtime.gen.txt");
export const ASSETS_GEN = join(root, "apps/api/src/plugins/assets.gen.ts");
/** The listing images as JSON: a Text module, parsed when the asset route first serves one. */
export const ASSETS_GEN_TEXT = join(root, "apps/api/src/plugins/assets.gen.txt");
export const CATALOG_GEN = join(root, "apps/api/src/plugins/catalog.gen.ts");
/** First-party plugins: one package per directory. */
export const FIRST_PARTY_DIR = join(root, "plugins");
/**
 * Where `pnpm plugin add` keeps a packed app from outside this repository
 * (`<vendor>-<name>/`): compiled code with a manifest, committed with the
 * store. Beside `plugins/`, not in it: that folder holds sources, which the
 * workspace, the source policies, the type checker, lint and dead code read
 * as ours. A packed app is judged by the package checks
 * (scripts/plugin-package.mjs) when it is added and at every build.
 */
export const INSTALLED_DIR = join(root, "installed-apps");
export const SANDBOX_ENTRY = join(root, "apps/api/src/plugins/runtime/sandbox-entry.ts");
/** The storefront's generated registry of bundled apps' storefront parts, and their compiled files. */
export const STOREFRONT_BUNDLED_GEN = join(root, "apps/storefront/src/extensions/bundled.gen.ts");
export const STOREFRONT_BUNDLED_DIR = join(root, "apps/storefront/src/extensions/bundled");
const API_PLUGINS_DIR = join(root, "apps/api/src/plugins");

/**
 * Smoke and preview jobs for every component at each of its slots (default
 * values, fixture data). A page component draws what its own route answers,
 * so it has no fixture: test it with `renderComponent(module, type, "page", {}, { props })`.
 */
export function componentJobs(contract, components, instanceId) {
  return components.flatMap((component) => component.targets.filter((target) => target !== "page").map((target) => ({
    id: `component:${component.type}@${target}`, kind: "component", type: component.type, target,
    settings: smokeSettings(contract, component.settings),
    ...(target.startsWith("product.") ? { instanceId, data: contract.fixtureProductPage() } : {}),
    // A card slot draws over the card it sits on.
    ...(target.startsWith("product_card.") ? { data: contract.fixtureSkinData("product_card") } : {}),
  })));
}

export function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

// ── Lockfile ─────────────────────────────────────────────────────────────

export function readLockfile(path = LOCKFILE) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed?.version !== 1 || !Array.isArray(parsed.plugins)) throw new Error("Unsupported lockfile version.");
    if ("sandbox" in parsed) throw new Error('scalius.plugins.json: "sandbox" is gone; replace it with "liveInstalls": true, or false to add apps only by a deploy.');
    return { version: 1, liveInstalls: parsed.liveInstalls !== false, plugins: parsed.plugins, trustedKeys: readTrustedKeys(parsed.trustedKeys) };
  } catch (error) {
    if (error?.code === "ENOENT") return { version: 1, liveInstalls: true, plugins: [], trustedKeys: [] };
    throw error;
  }
}

/** Developer keys the operator trusts for `pnpm plugin add --registry` (`{ id, name, publicKey }`); malformed entries are dropped. */
function readTrustedKeys(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((key) => key && typeof key.id === "string" && typeof key.name === "string" && typeof key.publicKey === "string")
    .map(({ id, name, publicKey }) => ({ id, name, publicKey }));
}

export function renderLockfile(lockfile) {
  const plugins = [...lockfile.plugins]
    .map(({ id, version, source, sha256: digest, draws }) => ({ id, version, source, sha256: digest, ...(draws && Object.keys(draws).length > 0 ? { draws } : {}) }))
    .sort((left, right) => left.id.localeCompare(right.id));
  const trustedKeys = readTrustedKeys(lockfile.trustedKeys).sort((left, right) => left.id.localeCompare(right.id));
  return `${JSON.stringify({
    $comment: "The store's built-in apps, compiled into its Workers. Maintained by `pnpm plugin`; deploy after changing it. `liveInstalls: false` turns off adding apps while the store runs.",
    version: 1,
    liveInstalls: lockfile.liveInstalls !== false,
    plugins,
    ...(trustedKeys.length > 0 ? { trustedKeys } : {}),
  }, null, 2)}\n`;
}

// ── Sources ──────────────────────────────────────────────────────────────

/** Whether a lockfile source is a path in this repository (else an installed package name). */
export function isPathSource(source) {
  return source.startsWith("./") || source.startsWith("../") || source.startsWith("plugins/") || isAbsolute(source);
}

/** The plugin's package directory: the path itself, or the installed package's root. */
export function pluginPackageDir(source) {
  if (isPathSource(source)) return resolve(root, source);
  return dirname(createRequire(join(root, "apps/api/package.json")).resolve(`${source}/package.json`));
}

/** `plugins/<dir>` of every first-party plugin package, sorted (a packed app an older `plugin add` left there is not one). */
export function firstPartyPluginSources() {
  return readdirSync(FIRST_PARTY_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(FIRST_PARTY_DIR, entry.name, "package.json")) && !installedOrigin(join(FIRST_PARTY_DIR, entry.name)))
    .map((entry) => `plugins/${entry.name}`)
    .sort();
}

/** The plugin's entry module: `exports["."]`, `main`, or `src/index.ts` of a path source; a resolved package otherwise. */
export function resolvePluginEntry(source) {
  if (!isPathSource(source)) {
    return createRequire(join(root, "apps/api/package.json")).resolve(source);
  }
  const directory = resolve(root, source);
  let entry = "src/index.ts";
  try {
    const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
    const exported = typeof manifest.exports === "string" ? manifest.exports : manifest.exports?.["."];
    entry = typeof exported === "string" ? exported : typeof manifest.main === "string" ? manifest.main : entry;
  } catch {
    // A directory without package.json uses the conventional entry.
  }
  return join(directory, entry);
}

// ── Packing ──────────────────────────────────────────────────────────────

const SDK_SPECIFIER = /^@scalius\/plugin-sdk(?:\/.*)?$/;

/**
 * Where an app's `@scalius/plugin-sdk` imports come from: the SDK the app
 * installed (its own node_modules: the published package, or this
 * workspace's when the app is a workspace package), else the host's SDK (this
 * checkout's, or the package `scalius-plugin` ships in). So `validate`, `pack`
 * and `preview` work on an app anywhere, also before its `npm install`.
 */
export function sdkResolution() {
  let exportsMap = null;
  return {
    name: "scalius-plugin-sdk",
    setup(build) {
      build.onResolve({ filter: SDK_SPECIFIER }, async (args) => {
        if (args.pluginData?.scaliusSdk) return undefined;
        const own = await build.resolve(args.path, { kind: args.kind, importer: args.importer, resolveDir: args.resolveDir, pluginData: { scaliusSdk: true } });
        if (own.errors.length === 0) return own;
        exportsMap ??= JSON.parse(readFileSync(join(SDK_DIR, "package.json"), "utf8")).exports;
        const subpath = `.${args.path.slice("@scalius/plugin-sdk".length)}`;
        // Source paths in a checkout; `{ import, types }` in a packed SDK.
        const target = typeof exportsMap[subpath] === "string" ? exportsMap[subpath] : exportsMap[subpath]?.import;
        if (typeof target !== "string") return { errors: [{ text: `@scalius/plugin-sdk has no export "${subpath}".` }] };
        return { path: join(SDK_DIR, target) };
      });
    },
  };
}

/** An installed SDK build's stamp (`dist/build.json`), or null for a build from before stamps or the workspace source. */
export function sdkBuildStamp(sdkPath) {
  try {
    return JSON.parse(readFileSync(join(sdkPath, "dist/build.json"), "utf8"));
  } catch {
    return null;
  }
}

/** The SDK an app at `directory` installed (`{ version, path }`), or null when it would use the host's. */
export function installedSdk(directory) {
  for (let current = resolve(directory); ; current = dirname(current)) {
    const candidate = join(current, "node_modules/@scalius/plugin-sdk/package.json");
    if (existsSync(candidate)) {
      try {
        return { version: JSON.parse(readFileSync(candidate, "utf8")).version, path: dirname(candidate) };
      } catch {
        return null;
      }
    }
    if (dirname(current) === current) return null;
  }
}

/**
 * The folder an app's builds run in: its package root (the nearest
 * package.json above `path`). esbuild names each bundled module by its path
 * from there in the output, so the same app packs to the same bytes (and the
 * same fingerprint) wherever it and the tools live.
 */
export function packageRootOf(path) {
  for (let current = dirname(resolve(path)); ; current = dirname(current)) {
    if (existsSync(join(current, "package.json"))) return current;
    if (dirname(current) === current) return dirname(resolve(path));
  }
}

/**
 * Bundles a plugin entry into one self-contained ES module (no imports, no
 * Worker APIs). `sdk` resolves `@scalius/plugin-sdk`; the SDK's size check
 * (scripts/plugin-sdk-size.mjs) passes its packed build instead.
 */
export async function bundlePlugin(entry, sdk = sdkResolution()) {
  const esbuild = await loadEsbuild();
  const result = await esbuild.build({
    entryPoints: [entry],
    plugins: [sdk],
    absWorkingDir: packageRootOf(entry),
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd", "worker", "import"],
    target: "es2022",
    legalComments: "none",
    charset: "utf8",
    logLevel: "silent",
  });
  return result.outputFiles[0].text;
}

/**
 * The manifest's listing images (its icon, screenshots and each provider's
 * own icon), read from the plugin package and checked (type, size, safe SVG). Their digests end the packed bundle as a comment,
 * so the bundle's SHA-256 (the version's fingerprint in both loaders) also
 * changes when only an image does.
 */
function readListingAssets(contract, manifest, source) {
  const directory = pluginPackageDir(source);
  return contract.pluginAssetFiles(manifest).filter((file) => !isScreenFile(file)).map(({ path, role }) => {
    let bytes;
    try {
      bytes = readFileSync(join(directory, path));
    } catch {
      throw new Error(`${source}: ${path} is declared in the manifest but missing.`);
    }
    const problem = contract.checkPluginAsset(path, new Uint8Array(bytes), role);
    if (problem) throw new Error(`${source}: ${problem}`);
    return { path, role, contentType: contract.pluginAssetContentType(path), sha256: createHash("sha256").update(bytes).digest("hex"), bytes };
  });
}

/** What is wrong with the marks the app's payment providers show buyers. */
export async function paymentMarkProblems(contract, manifest, images) {
  const marks = [...new Set(manifest.providers.flatMap((provider) => (provider.kind === "payment" && provider.icon ? [provider.icon] : [])))];
  const checked = await Promise.all(marks.map((path) => {
    const image = images.find((file) => file.path === path);
    return image ? contract.checkPaymentMark(path, new Uint8Array(image.bytes)) : null;
  }));
  return checked.filter((problem) => problem !== null);
}

/** A full screen's script or stylesheet, not a listing image (`pluginAssetFiles` names both). */
export const isScreenFile = ({ role }) => role === "screen-script" || role === "screen-style";

const BROWSER_TARGETS = ["es2022", "chrome111", "safari16.4", "firefox115"];

/** A pixel or a screen as one minified classic script, its module in `globalName`: its sealed frame inlines it. */
async function bundleFrameScript(entry, directory, globalName, fail, defaultExport) {
  const esbuild = await loadEsbuild();
  const build = (format) => esbuild.build({
    entryPoints: [entry],
    plugins: [sdkResolution()],
    absWorkingDir: directory,
    bundle: true,
    write: false,
    format,
    ...(format === "iife" ? { globalName } : {}),
    platform: "browser",
    target: BROWSER_TARGETS,
    minify: true,
    metafile: true,
    legalComments: "none",
    charset: "utf8",
    logLevel: "silent",
  });
  const checked = await build("esm");
  if (!Object.values(checked.metafile.outputs)[0]?.exports?.includes("default")) fail(`${relative(directory, entry)} has no default export (export default ${defaultExport}).`);
  return Buffer.from((await build("iife")).outputFiles[0].text);
}

/**
 * The files of an app's full screens (screens.ts): `src/screens/<id>.(ts|tsx|js|jsx)`
 * → `screens/<id>.js`, one minified script whose default export is
 * `defineScreen()`, and `src/screens/<id>.css` → `screens/<id>.css` (empty
 * without one; pictures and fonts it names are inlined, a screen has no
 * network). Helpers go in folders below `src/screens`. A package installed
 * from a registry holds the compiled files instead of sources: they are used as they are.
 */
export async function packScreens(contract, manifest, source) {
  const directory = pluginPackageDir(source);
  const sources = join(directory, "src", "screens");
  const fail = (message) => {
    throw new Error(`${source}: ${message}`);
  };
  const declared = new Set(manifest.admin.screens.map((screen) => screen.id));
  for (const path of listFiles(sources).filter((file) => !file.includes("/") && !/\.test\.[jt]sx?$/.test(file))) {
    if (!declared.has(path.replace(/\.[^.]+$/, ""))) fail(`src/screens/${path} is not declared in admin.screens (helpers go in a folder below it).`);
  }
  const esbuild = await loadEsbuild();
  const built = new Map();
  for (const id of declared) {
    const entry = firstExisting(sources, id);
    if (!entry) continue;
    built.set(contract.screenScriptFile(id), await bundleFrameScript(entry, directory, "__scaliusScreen", fail, "defineScreen(…)"));
    const css = join(sources, `${id}.css`);
    built.set(contract.screenStyleFile(id), !existsSync(css) ? Buffer.alloc(0) : Buffer.from((await esbuild.build({
      entryPoints: [css],
      absWorkingDir: directory,
      bundle: true,
      write: false,
      minify: true,
      loader: { ".svg": "dataurl", ".png": "dataurl", ".webp": "dataurl", ".jpg": "dataurl", ".woff2": "dataurl", ".woff": "dataurl" },
      target: BROWSER_TARGETS.slice(1),
      logLevel: "silent",
    })).outputFiles[0].text));
  }
  return contract.pluginAssetFiles(manifest).filter(isScreenFile).map(({ path, role }) => {
    const packed = join(directory, path);
    const bytes = built.get(path) ?? (existsSync(packed) ? readFileSync(packed) : null);
    if (!bytes) return fail(`the manifest declares a screen but src/${path.replace(/\.(?:js|css)$/, ".ts")} is missing (export default defineScreen(…)).`);
    const problem = contract.checkPluginAsset(path, new Uint8Array(bytes), role);
    if (problem) fail(problem);
    return { path, role, contentType: role === "screen-script" ? "text/javascript" : "text/css", sha256: createHash("sha256").update(bytes).digest("hex"), bytes };
  });
}

/** The packed bundle: the plugin's code, then the digests of its images and screens (only when it has some). */
export function sealBundle(code, assets) {
  if (assets.length === 0) return code;
  return `${code}//# scalius-assets ${JSON.stringify(Object.fromEntries(assets.map((asset) => [asset.path, asset.sha256])))}\n`;
}

// ── Storefront components ────────────────────────────────────────────────

const STOREFRONT_SOURCE_EXTENSIONS = ["tsx", "ts", "jsx", "js"];

export function firstExisting(directory, base) {
  for (const extension of STOREFRONT_SOURCE_EXTENSIONS) {
    const candidate = join(directory, `${base}.${extension}`);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function listFiles(directory, prefix = "") {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return listFiles(join(directory, entry.name), path);
    return entry.isFile() ? [path] : [];
  }).sort();
}

function storefrontFile(contract, path, bytes) {
  return { path, bytes, sha256: createHash("sha256").update(bytes).digest("hex"), contentType: contract.storefrontFileContentType(path) };
}

/**
 * Settings for a smoke render at pack time: each field's default (or, for a
 * required field, a fixture value), images and products from the SDK's fixtures
 * (`store`: one of its fixture stores, `fixtureStore(name)`; default the sample).
 */
export function smokeSettings(contract, declared, store = null) {
  const schema = contract.storefrontSettingsIn(declared, store ? [store.context().store.language] : []);
  const stored = {};
  const item = (fields) => Object.fromEntries(fields.map((field) => [field.key, fixtureValue(field)]));
  function fixtureValue(field) {
    switch (field.type) {
      case "image": return "media_fixture";
      case "products": return "newest";
      case "product": return "prod_fixture";
      case "link": return "/";
      case "url": return "https://example.com/";
      case "color": return "#112233";
      case "number": return field.min ?? 1;
      case "boolean": return true;
      case "select": return field.options[0].value;
      case "multiselect": return [field.options[0].value];
      case "list": return [item(field.fields), item(field.fields)].slice(0, Math.max(field.min, 2));
      case "email": return "hello@example.com";
      default: return "Sample text";
    }
  }
  for (const field of schema) {
    if (field.type === "secret") continue;
    if (field.required || field.type === "list") stored[field.key] = fixtureValue(field);
  }
  return contract.resolveStorefrontSettings(schema, stored, store
    ? { image: () => store.image(), products: () => store.productCards() }
    : {
      image: () => contract.fixtureProductCard().image,
      products: () => [contract.fixtureProductCard(), contract.fixtureProductCard({ id: "prod_2", quickAdd: false, compareAt: null })],
    });
}

/** An app's storefront module (`src/storefront.tsx`) as `storefront/storefront.js`: one minified ES module. `sdk` as in bundlePlugin. */
export async function bundleStorefrontModule(entry, directory, sdk = sdkResolution()) {
  const esbuild = await loadEsbuild();
  const result = await esbuild.build({
    entryPoints: [entry],
    plugins: [sdk],
    absWorkingDir: directory,
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd", "worker", "import"],
    target: "es2022",
    jsx: "automatic",
    jsxImportSource: "@scalius/plugin-sdk/storefront",
    minify: true,
    legalComments: "none",
    charset: "utf8",
    logLevel: "silent",
  });
  return result.outputFiles[0].text;
}

/** An app's island (`src/islands/<name>.ts`) as the module a buyer's browser loads: esbuild's result with its metafile. `sdk` as in bundlePlugin. */
export async function bundleIsland(entry, directory, sdk = sdkResolution()) {
  const esbuild = await loadEsbuild();
  return esbuild.build({
    entryPoints: [entry],
    plugins: [sdk],
    absWorkingDir: directory,
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: ["es2022", "chrome111", "safari16.4", "firefox115"],
    minify: true,
    metafile: true,
    legalComments: "none",
    charset: "utf8",
    logLevel: "silent",
  });
}

/**
 * Compiles an app's storefront part (storefront-components.ts) and checks it
 * against the manifest and the budgets:
 *
 * - `src/storefront.(tsx|ts|jsx|js)` → `storefront/storefront.js`: one
 *   self-contained, minified module whose default export is
 *   `defineStorefront()`, with a component for every component section,
 *   component product block and skin (and no other), each rendering its
 *   defaults without throwing and every skin keeping its target's embed rule;
 * - `src/islands/<name>.(ts|tsx|js|jsx)` → `storefront/islands/<name>.js`, one
 *   per declared island, minified for browsers;
 * - `src/pixel.(ts|js)` → `storefront/pixel.js` when the manifest declares a
 *   pixel: one minified script whose default export is `definePixel()`
 *   (built as an IIFE into `__scaliusPixel`, which its frame starts);
 * - `src/storefront.css` → `storefront/styles.css` when the manifest declares
 *   a stylesheet (`url(../public/…)` points at the app's public files);
 * - `public/**` → `storefront/public/**`: fonts and images, checked like
 *   listing images.
 */
export async function packStorefront(contract, manifest, source) {
  const directory = pluginPackageDir(source);
  const storefront = manifest.storefront;
  const limits = contract.STOREFRONT_COMPONENT_LIMITS;
  const esbuild = await loadEsbuild();
  const files = [];
  const fail = (message) => {
    throw new Error(`${source}: ${message}`);
  };
  const prebuilt = prebuiltStorefront(contract, directory, manifest, fail);
  if (prebuilt) return prebuilt;

  // The module.
  const moduleEntry = firstExisting(join(directory, "src"), "storefront");
  const needsModule = contract.pluginHasStorefrontModule(storefront);
  if (needsModule && !moduleEntry) fail("the manifest declares component sections, product blocks or skins: write them in src/storefront.tsx (defineStorefront).");
  if (!needsModule && moduleEntry) fail("src/storefront exists but the manifest declares no component section or product block (one without a route) or skin.");
  if (moduleEntry) {
    const code = await bundleStorefrontModule(moduleEntry, directory);
    const bytes = Buffer.byteLength(code);
    if (bytes > limits.moduleBytes) fail(`storefront.js is ${bytes} bytes; the limit is ${limits.moduleBytes}. Keep server code and data out of it.`);
    const loaded = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
    const definition = contract.storefrontDefinitionOf(loaded.default);
    if (!definition) fail("src/storefront has no default export from defineStorefront().");
    const { sections } = storefront;
    const { components } = storefront;
    const expected = [
      ...sections.map((section) => ({ kind: "section", key: section.type, components: definition.sections ?? {} })),
      ...components.map((component) => ({ kind: "component", key: component.type, components: definition.components ?? {} })),
      ...storefront.skins.map((skin) => ({ kind: "skin", key: skin.id, components: definition.skins ?? {} })),
    ];
    for (const { kind, key, components } of expected) {
      if (typeof components[key] !== "function") fail(`the ${kind} ${key} has no component in defineStorefront({ ${kind}s }).`);
    }
    for (const key of Object.keys(definition.sections ?? {})) {
      if (!sections.some((section) => section.type === key)) fail(`defineStorefront has a section ${key} the manifest does not declare as a component section.`);
    }
    for (const key of Object.keys(definition.components ?? {})) {
      if (!components.some((component) => component.type === key)) fail(`defineStorefront has a component ${key} the manifest does not declare in storefront.components.`);
    }
    for (const key of Object.keys(definition.skins ?? {})) {
      if (!storefront.skins.some((skin) => skin.id === key)) fail(`defineStorefront has a skin ${key} the manifest does not declare.`);
    }
    // Smoke render: every component draws its defaults over the fixture data.
    const jobs = [
      ...sections.map((section) => ({ id: `section:${section.type}`, kind: "section", type: section.type, instanceId: "smoke", settings: smokeSettings(contract, section.settings) })),
      ...componentJobs(contract, components, "smoke"),
      ...storefront.skins.map((skin) => ({
        id: `skin:${skin.id}`, kind: "skin", target: skin.target, component: skin.id, settings: smokeSettings(contract, skin.settings),
        data: contract.fixtureSkinData(skin.target),
        ...(skin.target.startsWith("section:") ? { instanceId: "smoke" } : {}),
      })),
    ];
    const reply = loaded.default.render({ abi: contract.STOREFRONT_COMPONENT_ABI, context: contract.fixtureContext(), jobs });
    for (const result of reply.results) {
      if ("error" in result) fail(`${result.id} fails to render its defaults: ${result.error}`);
      if (Buffer.byteLength(result.html) > limits.htmlBytes) fail(`${result.id} renders ${Buffer.byteLength(result.html)} bytes of HTML; the limit is ${limits.htmlBytes}.`);
      const job = jobs.find((each) => each.id === result.id);
      // An island whose props are over their bound mounts with none on a store: say which, here.
      let oversized = [];
      try {
        oversized = contract.storefrontShown(result.html, manifest.id).oversizedProps ?? [];
      } catch {
        // Markup the storefront would show nothing of is not this check's to name.
      }
      if (oversized.length > 0) fail(`${result.id} gives the island(s) ${oversized.join(", ")} props over ${limits.islandPropsBytes} bytes (islandPropsBytes): the storefront leaves them out and the island mounts with none. Pass less, or load the rest with context.fetchApp.`);
      if (job?.kind === "component") {
        // A component embeds nothing: the storefront drops what it places.
        const dropped = contract.splitStorefrontEmbeds(result.html, contract.storefrontEmbedRule("component")).dropped;
        if (dropped > 0) fail(`${result.id} places ${dropped} embed(s); a component renders none (slots belong to skins).`);
      }
      if (job?.kind !== "skin") continue;
      // The storefront would draw the core unit instead of a skin that breaks its target's embed rule.
      const issues = contract.checkSkinHtml(job.target, result.html);
      if (job.target === "header") issues.push(...contract.checkStorefrontHeaderHtml(result.html, { islands: storefront.islands.map((island) => island.name) }));
      if (issues.length > 0) fail(`${result.id} (${job.target}): ${issues.join(" ")}`);
    }
    files.push(storefrontFile(contract, contract.STOREFRONT_MODULE_FILE, Buffer.from(code)));
  }

  // Islands.
  const islandsDir = join(directory, "src", "islands");
  const islandSources = listFiles(islandsDir).filter((path) => !path.includes("/") && !/\.test\.[jt]sx?$/.test(path));
  const declaredIslands = new Set(storefront.islands.map((island) => island.name));
  for (const path of islandSources) {
    const name = path.replace(/\.[^.]+$/, "");
    if (!declaredIslands.has(name)) fail(`src/islands/${path} is not declared in storefront.islands.`);
  }
  let islandBytes = 0;
  for (const island of storefront.islands) {
    const entry = firstExisting(islandsDir, island.name);
    if (!entry) fail(`the island ${island.name} has no src/islands/${island.name}.ts.`);
    const result = await bundleIsland(entry, directory);
    const code = result.outputFiles[0].text;
    const output = Object.values(result.metafile.outputs)[0];
    if (!output?.exports?.includes("default")) fail(`src/islands/${island.name} has no default export (export default defineIsland(…)).`);
    const bytes = Buffer.byteLength(code);
    if (bytes > limits.islandBytes) fail(`the island ${island.name} is ${bytes} bytes; one island is at most ${limits.islandBytes}.`);
    islandBytes += bytes;
    files.push(storefrontFile(contract, contract.storefrontIslandFile(island.name), Buffer.from(code)));
  }
  if (islandBytes > limits.islandsBytes) fail(`the islands are ${islandBytes} bytes together; the limit is ${limits.islandsBytes}.`);

  // The pixel (buyer-events.ts): a classic script its sandboxed frame inlines, never a module of the store's origin.
  const pixelEntry = firstExisting(join(directory, "src"), "pixel");
  if (storefront.pixel && !pixelEntry) fail("the manifest declares storefront.pixel: write src/pixel.ts (export default definePixel(…)).");
  if (!storefront.pixel && pixelEntry) fail("src/pixel exists: declare storefront.pixel in the manifest.");
  if (pixelEntry) {
    const code = await bundleFrameScript(pixelEntry, directory, "__scaliusPixel", fail, "definePixel(…)");
    if (code.length > limits.pixelBytes) fail(`pixel.js is ${code.length} bytes; the limit is ${limits.pixelBytes}.`);
    files.push(storefrontFile(contract, contract.STOREFRONT_PIXEL_FILE, code));
  }

  // The stylesheet.
  const cssEntry = join(directory, "src", "storefront.css");
  if (storefront.stylesheet && !existsSync(cssEntry)) fail("the manifest declares a stylesheet: write src/storefront.css.");
  if (!storefront.stylesheet && existsSync(cssEntry)) fail("src/storefront.css exists: declare storefront.stylesheet: true.");
  if (storefront.stylesheet) {
    const result = await esbuild.build({
      entryPoints: [cssEntry],
      absWorkingDir: directory,
      bundle: true,
      write: false,
      minify: true,
      // Public files stay references; they are served beside the stylesheet.
      external: ["../public/*"],
      target: ["chrome111", "safari16.4", "firefox115"],
      logLevel: "silent",
    });
    const css = result.outputFiles[0].text.replace(/url\(\s*(["']?)\.\.\/public\//g, "url($1public/");
    const derived = checkBuyerChromeCss(contract, manifest, Buffer.from(css), fail);
    const bytes = Buffer.byteLength(css);
    if (bytes > limits.stylesheetBytes) fail(`styles.css is ${bytes} bytes; the limit is ${limits.stylesheetBytes}.`);
    files.push(storefrontFile(contract, contract.STOREFRONT_STYLESHEET_FILE, Buffer.from(css)));
    if (derived !== null) files.push(storefrontFile(contract, contract.STOREFRONT_BUYER_CHROME_FILE, Buffer.from(derived)));
  }

  // Public files.
  const publicFiles = listFiles(join(directory, "public"));
  if (publicFiles.length > limits.publicFiles) fail(`public/ holds ${publicFiles.length} files; the limit is ${limits.publicFiles}.`);
  let publicBytes = 0;
  for (const path of publicFiles) {
    const bytes = new Uint8Array(readFileSync(join(directory, "public", path)));
    const problem = contract.checkStorefrontPublicFile(path, bytes);
    if (problem) fail(problem);
    publicBytes += bytes.byteLength;
    files.push(storefrontFile(contract, contract.storefrontPublicFile(path), bytes));
  }
  if (publicBytes > limits.publicBytes) fail(`public/ is ${publicBytes} bytes; the limit is ${limits.publicBytes}.`);
  if (publicFiles.length > 0 && !needsModule && storefront.islands.length === 0 && !storefront.stylesheet) {
    fail("public/ files are served only with storefront components: declare a component section or product block, a skin, an island or a stylesheet.");
  }
  return files;
}

/**
 * A package installed from a registry holds the developer's compiled
 * storefront files (`storefront/`, checked against the release's sealed
 * digests when it was installed) instead of sources: they are used as they
 * are, within the same budgets.
 */
function prebuiltStorefront(contract, directory, manifest, fail) {
  const prebuiltDir = join(directory, "storefront");
  const hasSources = firstExisting(join(directory, "src"), "storefront") || firstExisting(join(directory, "src"), "pixel") || existsSync(join(directory, "src", "storefront.css")) || existsSync(join(directory, "src", "islands"));
  if (!existsSync(prebuiltDir) || hasSources) return null;
  const files = listFiles(prebuiltDir).map((path) => {
    if (!contract.STOREFRONT_FILE_PATH.test(path)) fail(`storefront/${path} is not a storefront file.`);
    return storefrontFile(contract, path, new Uint8Array(readFileSync(join(prebuiltDir, path))));
  });
  const has = (path) => files.some((file) => file.path === path);
  if (contract.pluginHasStorefrontModule(manifest.storefront) !== has(contract.STOREFRONT_MODULE_FILE)) fail("storefront/storefront.js does not match the manifest's component sections, product blocks and skins.");
  if (manifest.storefront.stylesheet !== has(contract.STOREFRONT_STYLESHEET_FILE)) fail("storefront/styles.css does not match the manifest's stylesheet.");
  for (const island of manifest.storefront.islands) if (!has(contract.storefrontIslandFile(island.name))) fail(`storefront/islands/${island.name}.js is missing.`);
  if (Boolean(manifest.storefront.pixel) !== has(contract.STOREFRONT_PIXEL_FILE)) fail("storefront/pixel.js does not match the manifest's pixel.");
  const sheet = files.find((file) => file.path === contract.STOREFRONT_STYLESHEET_FILE);
  const derived = sheet ? checkBuyerChromeCss(contract, manifest, sheet.bytes, fail) : null;
  const shipped = files.find((file) => file.path === contract.STOREFRONT_BUYER_CHROME_FILE);
  if ((derived === null) !== (shipped === undefined) || (shipped && Buffer.from(shipped.bytes).toString("utf8") !== derived)) {
    fail(`storefront/${contract.STOREFRONT_BUYER_CHROME_FILE} must be the store's reading of styles.css for a theme whose skins draw on buyer pages (pack from source to write it).`);
  }
  for (const file of files) {
    if (file.path.startsWith("public/")) {
      const problem = contract.checkStorefrontPublicFile(file.path.slice("public/".length), file.bytes);
      if (problem) fail(problem);
    }
  }
  return files;
}

/**
 * Every stylesheet is UTF-8 (one decoder reads it), and a header or footer
 * skin that draws on buyer pages (`buyerPages`) is styled there by the store's
 * own reading of it (`checkedBuyerChromeSheet`), which the pack writes beside
 * it as `buyer-chrome.css` (the upload checks it is exactly that): the pack
 * refuses a sheet the store would not use there. Returns the written text, or
 * null for a theme that does not ask.
 */
function checkBuyerChromeCss(contract, manifest, bytes, fail) {
  const encoding = contract.buyerChromeSheetBytesProblem(bytes);
  if (encoding && /UTF-8|UTF-16/.test(encoding)) fail(`storefront/styles.css: ${encoding}.`);
  if (!manifest.storefront.skins.some((skin) => skin.buyerPages === true)) return null;
  const checked = contract.checkedBuyerChromeSheet(bytes);
  if (!checked.ok) fail(`a skin draws on buyer pages (buyerPages), and ${checked.problem}: remove it from the stylesheet (fonts come from the store's theme; packages/plugin-sdk/docs/private-pages.md).`);
  return checked.text;
}

/** The packed bundle with its storefront files' digests (only when it has some). */
export function sealStorefront(code, files) {
  if (files.length === 0) return code;
  return `${code}//# scalius-storefront ${JSON.stringify(Object.fromEntries(files.map((file) => [file.path, file.sha256])))}\n`;
}

/**
 * Packs one plugin: bundle, manifest validation, handler check, listing
 * images, full screens. Writes `dist/plugin.js`, `dist/manifest.json` and `dist/assets/*`
 * (what a sandbox install stores in R2) next to a path source.
 *
 * A package `plugin add` installed is compiled code nobody edits here: one
 * that no longer holds the bytes it was added with is refused.
 */
export async function packPlugin(source) {
  const origin = installedOrigin(pluginPackageDir(source));
  const changed = origin && changedInstalledFile(pluginPackageDir(source), origin);
  if (changed) throw new Error(`${source}: ${changed}. Add the app again (pnpm plugin add <its folder or ZIP>); its code is changed in the app's own project, not here.`);
  const entry = resolvePluginEntry(source);
  const bundled = await bundlePlugin(entry);
  const contract = await loadPluginContract();
  const loaded = await import(`data:text/javascript;base64,${Buffer.from(bundled).toString("base64")}`);
  const definition = contract.pluginDefinitionOf(loaded);
  if (!definition) throw new Error(`${source}: the module has no default export from definePlugin().`);
  const parsed = contract.parsePluginManifest(definition.manifest);
  if (!parsed.ok) {
    throw new Error(`${source}: invalid manifest: ${parsed.issues.map((issue) => `${issue.path} ${issue.message}`).join("; ")}`);
  }
  // An app added from its package is built already: what left the platform since does not stop the store's build.
  const patternIssues = [...contract.pluginManifestPolicyIssues(parsed.manifest), ...(origin ? [] : contract.pluginManifestGoneIssues(parsed.manifest))];
  if (patternIssues.length > 0) throw new Error(`${source}: invalid manifest: ${patternIssues.map((issue) => `${issue.path} ${issue.message}`).join("; ")}`);
  const issues = contract.checkPluginHandlers(contract.pluginHandlerInventory(parsed.manifest), loaded);
  if (issues.length > 0) throw new Error(`${source}: ${issues.join(" ")}`);
  const images = readListingAssets(contract, parsed.manifest, source);
  for (const problem of await paymentMarkProblems(contract, parsed.manifest, images)) throw new Error(`${source}: ${problem}`);
  const assets = [...images, ...await packScreens(contract, parsed.manifest, source)];
  const storefront = await packStorefront(contract, parsed.manifest, source);
  const draws = await writeDrawnWords(contract, parsed.manifest, storefront);
  const code = sealStorefront(sealBundle(bundled, assets), storefront);
  const notes = requirePackage([["plugin.js", code], ...storefront.map((file) => [`storefront/${file.path}`, file.bytes])], source);
  if (isPathSource(source)) {
    const dist = join(resolve(root, source), "dist");
    rmSync(join(dist, "assets"), { recursive: true, force: true });
    rmSync(join(dist, "storefront"), { recursive: true, force: true });
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, "plugin.js"), code);
    writeFileSync(join(dist, "manifest.json"), `${JSON.stringify(parsed.manifest, null, 2)}\n`);
    for (const asset of assets) {
      mkdirSync(dirname(join(dist, "assets", asset.path)), { recursive: true });
      writeFileSync(join(dist, "assets", asset.path), asset.bytes);
    }
    for (const file of storefront) {
      mkdirSync(dirname(join(dist, "storefront", file.path)), { recursive: true });
      writeFileSync(join(dist, "storefront", file.path), file.bytes);
    }
  }
  return { id: parsed.manifest.id, version: parsed.manifest.version, sha256: sha256(code), manifest: parsed.manifest, draws, code, entry, assets, storefront, notes };
}

/** Writes what each section design draws of the store's words into the manifest (plugin-words.mjs); also returns it, for the list of bundled apps. */
async function writeDrawnWords(contract, manifest, files) {
  const file = files.find((each) => each.path === contract.STOREFRONT_MODULE_FILE);
  if (!file || !manifest.storefront.skins.some((skin) => skin.target.startsWith("section:"))) return {};
  const { drawnWords } = await import("./plugin-words.mjs");
  const { default: module } = await import(`data:text/javascript;base64,${Buffer.from(file.bytes).toString("base64")}`);
  const draws = drawnWords(contract, manifest, module);
  for (const skin of manifest.storefront.skins) {
    if (draws[skin.id]) skin.draws = draws[skin.id];
    else delete skin.draws;
  }
  return Object.fromEntries(Object.entries(draws).filter(([, words]) => words.length > 0));
}

// ── Generated modules ────────────────────────────────────────────────────

/** The import specifier of a plugin entry, as seen from apps/api/src/plugins. */
export function bundledImportSpecifier(source, entry = resolvePluginEntry(source)) {
  if (!isPathSource(source)) return source;
  const path = relative(API_PLUGINS_DIR, entry).split("\\").join("/").replace(/\.(?:ts|mts|js|mjs)$/, "");
  return path.startsWith(".") ? path : `./${path}`;
}

export function renderBundledGen(lockfile, specifierOf = (plugin) => bundledImportSpecifier(plugin.source)) {
  const entries = [...lockfile.plugins]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((plugin) => `  ${jsStringLiteral(plugin.id)}: {\n    version: ${jsStringLiteral(plugin.version)},\n    sha256: ${jsStringLiteral(plugin.sha256)},\n${Object.keys(plugin.draws ?? {}).length > 0 ? `    draws: ${JSON.stringify(plugin.draws)},\n` : ""}    load: () => import(${jsStringLiteral(specifierOf(plugin))}),\n  },`);
  return [
    "// Generated by `pnpm plugin` from scalius.plugins.json. Do not edit by hand.",
    "// Each plugin is a lazy import: it costs nothing at Worker startup and loads",
    "// only when one of its handlers runs (loaders/bundled.ts).",
    "",
    'import type { BundledPluginEntry } from "./loaders/bundled";',
    "",
    "export const BUNDLED_PLUGINS: Readonly<Record<string, BundledPluginEntry>> = {",
    ...entries,
    "};",
    "",
  ].join("\n");
}

/**
 * The listing images of the bundled and catalogued plugins, by plugin id and
 * manifest path, as base64. The API imports the module lazily, only to serve
 * one; the data is a Text module (`text`, one JSON line per plugin), so the
 * API Worker never compiles it at isolate start.
 */
export function renderAssetsGen(packedPlugins) {
  const entries = [...packedPlugins]
    .filter((packed) => packed.assets.length > 0)
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((packed) => `${JSON.stringify(packed.id)}:${JSON.stringify(Object.fromEntries(packed.assets.map((asset) => [
      asset.path,
      { type: asset.contentType, sha256: asset.sha256, data: Buffer.from(asset.bytes).toString("base64") },
    ])))}`);
  const module = [
    "// Generated by `pnpm plugin` from the bundled and catalogued plugins' listing",
    "// images (checked by @scalius/shared/plugins/assets). Do not edit by hand.",
    "// Imported lazily by the asset route only.",
    "",
    'import type { CompiledPluginAsset } from "./listing";',
    "// A Text module: a string, not compiled at isolate start.",
    'import assets from "./assets.gen.txt";',
    "",
    "export const PLUGIN_ASSETS: Readonly<Record<string, Readonly<Record<string, CompiledPluginAsset>>>> = JSON.parse(assets);",
    "",
  ].join("\n");
  return { module, text: `{\n${entries.join(",\n")}\n}\n` };
}

/** The manifest fields the Apps page lists a plugin by (`apps/api/src/plugins/listing.ts`). */
export const LISTING_FIELDS = [
  "name", "version", "description", "author", "homepage", "icon", "tagline", "categories", "screenshots", "support",
  "privacyPolicyUrl", "documentationUrl", "changelogUrl", "countries", "minPlatformVersion",
];

/**
 * First-party plugins this deployment does not bundle: the Apps page lists
 * them as available, with the `pnpm plugin add` command that installs one.
 */
export function renderCatalogGen(packedPlugins) {
  const entries = [...packedPlugins]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((packed) => {
      const listing = Object.fromEntries(LISTING_FIELDS.filter((key) => packed.manifest[key] !== undefined).map((key) => [key, packed.manifest[key]]));
      const translated = Object.entries(packed.manifest.translations ?? {}).map(([locale, text]) => [
        locale,
        Object.fromEntries(["name", "tagline", "description"].filter((key) => text[key] !== undefined).map((key) => [key, text[key]])),
      ]);
      if (translated.length > 0) listing.translations = Object.fromEntries(translated);
      return `  ${JSON.stringify({ id: packed.id, source: packed.source, sha256: packed.sha256, listing })},`;
    });
  return [
    "// Generated by `pnpm plugin` from plugins/*: the first-party plugins this",
    "// deployment does not bundle (scalius.plugins.json). Do not edit by hand.",
    "",
    'import type { PluginCatalogEntry } from "./listing";',
    "",
    "export const PLUGIN_CATALOG: readonly PluginCatalogEntry[] = [",
    ...entries,
    "];",
    "",
  ].join("\n");
}

/**
 * Packs every bundled plugin and every first-party plugin the lockfile does
 * not list: what the generated asset and catalog modules are made from.
 */
export async function packForGenerated(lockfile) {
  const bundled = [];
  for (const plugin of lockfile.plugins) bundled.push({ ...(await packPlugin(plugin.source)), source: plugin.source });
  const bundledSources = new Set(lockfile.plugins.map((plugin) => plugin.source));
  const bundledIds = new Set(bundled.map((packed) => packed.id));
  const catalog = [];
  for (const source of firstPartyPluginSources()) {
    if (bundledSources.has(source)) continue;
    const packed = await packPlugin(source);
    // The catalog shows an app that does not run here: its images, never its screens.
    if (!bundledIds.has(packed.id)) catalog.push({ ...packed, source, assets: packed.assets.filter((file) => !isScreenFile(file)) });
  }
  return { bundled, catalog };
}

/** The wrapper module of every sandboxed plugin isolate. */
export async function buildSandboxRuntime() {
  const esbuild = await loadEsbuild();
  const result = await esbuild.build({
    entryPoints: [SANDBOX_ENTRY],
    absWorkingDir: root,
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    external: ["cloudflare:workers", "./plugin.js"],
    minify: true,
    legalComments: "none",
    charset: "utf8",
    logLevel: "silent",
  });
  return result.outputFiles[0].text;
}

/** The wrapper's module and its code, which ships as a Text module (`text`, the code verbatim). */
export function renderSandboxRuntimeGen(code) {
  const module = [
    "// Generated by `pnpm plugin build` from runtime/sandbox-entry.ts and the",
    "// SDK runtime (@scalius/plugin-sdk/runtime). Do not edit by hand. The main module of every",
    "// sandboxed plugin's Dynamic Worker; it imports the plugin as ./plugin.js.",
    "",
    "// A Text module: a string, not compiled at isolate start.",
    'import runtime from "./sandbox-runtime.gen.txt";',
    "",
    `export const SANDBOX_RUNTIME_SHA256 = ${JSON.stringify(sha256(code))};`,
    "",
    "export const SANDBOX_RUNTIME_MODULE: string = runtime;",
    "",
  ].join("\n");
  return { module, text: code };
}

/** The folder of one bundled app's compiled storefront part (`<vendor>-<name>`). */
function storefrontBundledFolder(id) {
  return id.replace(/\./g, "-");
}

/**
 * The storefront's generated files for the bundled apps with storefront
 * parts: the registry (`bundled.gen.ts`), and per app its compiled module
 * (`storefront.gen.js` with its declaration) and its other files
 * (`files.gen.ts`, text and base64). The release each is compiled from is
 * the lockfile's SHA-256, the bundled installation's `bundleSha256`.
 * Returns the paths written; folders of apps no longer bundled are removed.
 */
export function writeStorefrontGenerated(lockfile, packedBundled) {
  const written = [];
  const byId = new Map(packedBundled.map((packed) => [packed.id, packed]));
  const entries = [];
  const keep = new Set();
  for (const plugin of [...lockfile.plugins].sort((left, right) => left.id.localeCompare(right.id))) {
    const packed = byId.get(plugin.id);
    if (!packed || packed.storefront.length === 0) continue;
    const folder = storefrontBundledFolder(plugin.id);
    keep.add(folder);
    const dir = join(STOREFRONT_BUNDLED_DIR, folder);
    const module = packed.storefront.find((file) => file.path === "storefront.js");
    const files = packed.storefront.filter((file) => file.path !== "storefront.js");
    const header = `// Generated by \`pnpm plugin\` from ${plugin.source} (${plugin.id}@${plugin.version}). Do not edit by hand.\n`;
    if (module) {
      // Compiled and minified by the packer: not for the type checker or the linters.
      const compiled = `${header}// @ts-nocheck\n/* eslint-disable */\n/* oxlint-disable */\n${Buffer.from(module.bytes).toString("utf8")}`;
      if (writeIfChanged(join(dir, "storefront.gen.js"), compiled)) written.push(join(dir, "storefront.gen.js"));
      const declaration = `${header}import type { StorefrontModule } from "@scalius/shared/plugins/storefront-protocol";\ndeclare const storefront: StorefrontModule;\nexport default storefront;\n`;
      if (writeIfChanged(join(dir, "storefront.gen.d.ts"), declaration)) written.push(join(dir, "storefront.gen.d.ts"));
    }
    const fileEntries = files.map((file) => {
      const text = /^(?:islands\/.*\.js|pixel\.js|styles\.css)$/.test(file.path);
      const body = text ? `text: ${JSON.stringify(Buffer.from(file.bytes).toString("utf8"))}` : `base64: ${JSON.stringify(Buffer.from(file.bytes).toString("base64"))}`;
      return `  ${jsStringLiteral(file.path)}: { type: ${jsStringLiteral(file.contentType)}, ${body} },`;
    });
    const filesModule = [header.trimEnd(), "", "export const FILES: Readonly<Record<string, { type: string; text?: string; base64?: string }>> = {", ...fileEntries, "};", ""].join("\n");
    if (writeIfChanged(join(dir, "files.gen.ts"), filesModule)) written.push(join(dir, "files.gen.ts"));
    entries.push([
      `  ${jsStringLiteral(plugin.id)}: {`,
      `    release: ${jsStringLiteral(plugin.sha256)},`,
      module
        ? `    module: () => import(${jsStringLiteral(`./bundled/${folder}/storefront.gen.js`)}),`
        : "    module: async () => { throw new Error(\"This app has no storefront module.\"); },",
      `    files: () => import(${jsStringLiteral(`./bundled/${folder}/files.gen`)}),`,
      "  },",
    ].join("\n"));
  }
  if (existsSync(STOREFRONT_BUNDLED_DIR)) {
    for (const entry of readdirSync(STOREFRONT_BUNDLED_DIR, { withFileTypes: true })) {
      if (entry.isDirectory() && !keep.has(entry.name)) {
        rmSync(join(STOREFRONT_BUNDLED_DIR, entry.name), { recursive: true, force: true });
        written.push(join(STOREFRONT_BUNDLED_DIR, entry.name));
      }
    }
  }
  const registry = [
    "// Generated by `pnpm plugin` from scalius.plugins.json: the storefront parts",
    "// of bundled apps (their compiled storefront module and files). Do not edit",
    "// by hand. Each is a lazy import: it costs nothing at Worker startup and",
    "// loads only when a page draws one of its components or serves one of its files.",
    "",
    'import type { BundledStorefrontExtension } from "../lib/extensions/loaders";',
    "",
    entries.length > 0
      ? `export const BUNDLED_STOREFRONT_EXTENSIONS: Readonly<Record<string, BundledStorefrontExtension>> = {\n${entries.join("\n")}\n};`
      : "export const BUNDLED_STOREFRONT_EXTENSIONS: Readonly<Record<string, BundledStorefrontExtension>> = {};",
    "",
  ].join("\n");
  if (writeIfChanged(STOREFRONT_BUNDLED_GEN, registry)) written.push(STOREFRONT_BUNDLED_GEN);
  return written;
}

export function writeIfChanged(path, text) {
  let current = null;
  try {
    current = readFileSync(path, "utf8");
  } catch {
    // Missing: write it.
  }
  if (current === text) return false;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return true;
}
