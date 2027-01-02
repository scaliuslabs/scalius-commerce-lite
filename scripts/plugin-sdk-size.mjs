#!/usr/bin/env node
// The app SDK's size budgets (`pnpm check:sdk-budgets`; plugin-sdk-size.test.mjs
// runs the same check in the suite). An app's server code runs in a size- and
// CPU-limited sandbox and its storefront parts reach the buyer's browser, and
// each carries whatever the SDK entries it imports reach: on rc.1's way one
// value import (the courier statuses, from the courier port's schema module)
// put all of zod in every app's bundle, five times its size, with no change
// on the app's side.
//
// The check builds the SDK's published entries the way `pnpm pack` does
// (`sdkBundleOptions`, which scripts/build-plugin-sdk.mjs builds with) into a
// temporary folder, and fails when:
//
// - a runtime entry (`SDK_ENTRY_TIERS`) reaches a module on RUNTIME_DENIED
//   (zod, the HTML parser, the theme document and its compiler, the manifest
//   parser, the testing harness) or one module over RUNTIME_MODULE_MAX_KIB;
//   the problem names the import chain from the entry;
// - an entry, or an app bundled against the packed SDK (the scaffold of
//   `pnpm plugin create`, its storefront and theme variants, and the SDK's
//   examples), grows past its budget in SDK_SIZE_BUDGETS_KIB.
//
// Budgets are ceilings with a little headroom over what was measured: make
// the output fit (a constant or a small helper goes in a zod-free leaf module;
// a schema stays on the host and in `./manifest` / `./testing`) rather than
// raising one. Sizes are the built JavaScript, unminified for the sandbox
// bundle (as `pnpm plugin pack` writes `plugin.js`), minified for the
// storefront module.
//
//   node scripts/plugin-sdk-size.mjs           print the sizes
//   node scripts/plugin-sdk-size.mjs --check   and exit 1 on a broken budget

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bundleIsland, bundlePlugin, bundleStorefrontModule, SANDBOX_RUNTIME_GEN_TEXT } from "./plugin-build.mjs";
import { CHECKOUT, loadEsbuild } from "./plugin-host.mjs";
import { scaffoldFiles } from "./plugin-scaffold.mjs";

const SDK = join(CHECKOUT, "packages/plugin-sdk");

/** The esbuild options the SDK's published entries are built with (`entries`: absolute source paths). */
export function sdkBundleOptions(entries, outdir) {
  return {
    entryPoints: entries,
    outbase: join(SDK, "src"),
    outdir,
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd", "worker", "import"],
    target: "es2022",
    legalComments: "eof",
    logLevel: "warning",
  };
}

/**
 * Each published entry's tier. `runtime`: an app's code runs with it (the
 * sandbox bundle, the storefront module, an island or pixel in the buyer's
 * browser, the sandbox wrapper). `tooling`: tests, fixtures and the manifest
 * parser, which run in Node and may carry schemas. A new export needs a tier.
 */
export const SDK_ENTRY_TIERS = {
  ".": "runtime",
  "./runtime": "runtime",
  "./storefront": "runtime",
  "./storefront/jsx-runtime": "runtime",
  "./storefront/jsx-dev-runtime": "runtime",
  "./island": "runtime",
  "./pixel": "runtime",
  "./screen": "runtime",
  "./fixtures": "tooling",
  "./manifest": "tooling",
  "./testing": "tooling",
  "./storefront/testing": "tooling",
};

/** What a runtime entry never reaches (module paths as esbuild names them from the checkout). */
export const RUNTIME_DENIED = [
  { pattern: /(^|\/)node_modules\/zod\//, what: "zod (schemas stay on the host and in ./manifest and ./testing)" },
  { pattern: /(^|\/)node_modules\/(htmlparser2|entities|domhandler|domutils|dom-serializer)\//, what: "the HTML parser" },
  { pattern: /(^|\/)node_modules\/(esbuild|typescript)\//, what: "a build tool" },
  { pattern: /packages\/shared\/src\/storefront-theme\//, what: "the theme document and its compiler" },
  { pattern: /packages\/shared\/src\/plugins\/manifest\.ts$/, what: "the manifest parser" },
  { pattern: /packages\/plugin-sdk\/src\/(testing|fixtures|pixel-testing|screen-testing|device-testing|storefront\/testing)/, what: "the testing harness" },
];

/**
 * The largest single module a runtime entry may carry. The largest today is
 * the sealed error-code table (app-errors.ts, 22 KiB, which the root entry and
 * the sandbox wrapper both need); a schema library or a parser is larger.
 */
export const RUNTIME_MODULE_MAX_KIB = 32;

/**
 * Ceilings in KiB (1024 bytes), each about 2 KiB (5% for the large tooling
 * entries) over its measurement on 2026-12-13, after the scope and error
 * tables left the app path: the runtime reads the error codes' names alone
 * (`app-error-code-names.ts`), and the scope table holds no spread, so an app
 * that never reads it drops it. On 2026-12-25 money lost its rounding library (currency.js, about 7 KiB in
 * every app). The 2026-11-27 measurement in brackets.
 */
export const SDK_SIZE_BUDGETS_KIB = {
  // The published entry with every chunk it imports, unminified.
  entries: {
    // The root re-exports the sealed scope and error tables whole: they grew with the stable API wave's
    // scopes and codes (+5.2), the dashboard UI builders (+1.9) and the code names the runtime reads (+4.4).
    // An app route open to devices, and full screens in the manifest's types and rules (+2).
    // The codes, scopes and words of rights, totals, ranges, files, floats and order margins (+1.4): an app bundles none it does not name.
    // The words of a chat's photos and of a changed conversation (+0.4).
    // A deposit and an app's changed answer: their point, operation and codes (+0.9).
    // Why an order's items can't change, and an edit that comes to more than its quote (+0.6).
    ".": 101, // 99.9; 99.3; 98.4; 97.3 with the part of the day Bangla times say; 95.6 (94.9)
    // Nobody loads this entry by itself: its size is the generated wrapper's, minified, which every sandbox loads.
    "./runtime": 22, // 21.1
    // Image's phone density cap (@scalius/shared/responsive-sizes, +3.1 unminified, about 1 minified in a theme)
    // keeps a DPR 3 phone from fetching 3x photo bytes from every theme.
    // What a buyer is told when a form's file was not kept, in two languages (+4.6 escaped; a theme that says none of it carries none).
    "./storefront": 50, // 48.3; 43.6 (42.9)
    "./storefront/jsx-runtime": 7, // 5.9
    "./storefront/jsx-dev-runtime": 7, // 5.9
    "./island": 12.5, // 11.1 (11.1)
    "./pixel": 3.5, // 2.5
    "./screen": 2, // 1.0
    // Tooling: they run in Node; the ceiling only stops a runaway.
    "./fixtures": 16.5, // 15.0 (15.0)
    // What three parts of the app platform declare: an order slot's fields and a route's proof, the link that saves
    // a file with its two limits, a chat's words and pay link, and the styles of a theme's looks.
    // A chat's photos both ways and conversations as a dashboard target.
    // Files a form on an app's page takes (+9).
    "./manifest": 1543, // 1540 with icons and a picture's fit; 1533.8 with a photo's focus point; 1529.4; 1519.7; 1513.6 with customs facts, typed hosts, line answers and what rules start from; 1507.9 (1460.2)
    // The harness answers every stable operation as the sealed contract does (+105, the wave's operations) and
    // checks and sends an admin screen as the dashboard does (+21, the newer blocks and the form logic).
    // It also runs a full screen and an app's own device outside the dashboard as the store does.
    // Its records are found, ordered and added up by the store's own planner (+9.9).
    // An app's files and chat messages in the test kit, checked as the store checks them, and the contract that grew with them.
    // It reads another app's records and sends to an address the merchant types as the store does, and knows two more theme operations (+17).
    // Conversations an app assigns, and photos in a chat (+8); a past order's day (+0.4).
    // Deposits, kept cards and changed answers in the sealed contract (+4.3).
    // Files a page is given, kept and refused as the store does, and media.import_file (+14).
    // An order's items edited: its quote and its write in the sealed contract (+18).
    "./testing": 2505, // 2504.2 with an email's replyTo (2504 before); 2501.2 with icons and a picture's fit; 2494; 2466.5; 2452.2; 2447.9; 2439.9 (2352.9), a developer's own tests: the sealed contract is most of it
    "./storefront/testing": 1034, // 1032.1 with the icons' outlines; 981.8 (980.8)
  },
  // Apps bundled against the packed SDK: `plugin.js` (unminified) and `storefront.js` (minified).
  apps: {
    "scaffold plugin.js": 22, // 20.0 (38.1)
    "scaffold --storefront plugin.js": 22.5, // 20.3 (38.5)
    "scaffold --storefront storefront.js": 7.5, // 5.4
    "scaffold --theme plugin.js": 14.5, // 12.3 (32.5)
    // `t` writes a sentence's numbers and amounts too, so a theme that says a word carries the currency table (+1.9).
    "scaffold --theme storefront.js": 18.5, // 17.6
    "root helper storefront.js": 11.5, // 9.5 (16.6)
    // What the SDK adds to every island a phone loads: a table that cannot be dropped shows here first.
    "empty island": 0.2, // 0.1 (1.5 until 2026-12-25)
    "example cart-recovery plugin.js": 15, // 12.7 (32.8)
    "example cash-fee plugin.js": 21, // 19.3
    "example chat plugin.js": 45.5, // 43.6 with the dashboard's blocks for its card, action and page; 27.2 (13.7): it sells in the chat now, with money written for the reader
    "example chat storefront.js": 12.5, // 10.8
    "example country plugin.js": 20, // 17.9
    "example delivery-slots plugin.js": 25, // 23.0 (41.3)
    "example marketplace plugin.js": 36, // 33.8 (52.9)
    "example pay-discount plugin.js": 21, // 19.4
    "example pixel plugin.js": 12, // 9.9 (30.1)
    "example rentals plugin.js": 22.5, // 21.0; 15.1 before it took a deposit and moved a booking on a placed order (a job of its own)
    "example pos plugin.js": 16.5, // 14.4 (33.8)
    "example returns plugin.js": 37.5, // 35.5 with its photo page; 31.2
    "example returns storefront.js": 14.5, // 12.8
    "example reviews plugin.js": 24, // 21.8 (40.1)
    "example seller-portal plugin.js": 27.5, // 25.5
    "example seller-portal storefront.js": 14.5, // 12.7
    "example search plugin.js": 30.5, // 28.8: a job, a page of the dashboard and the runtime they need
  },
};

const kib = (bytes) => Math.round((bytes / 1024) * 10) / 10;

/** The import chain from `from` to `to` in a metafile's inputs, or [to] when there is none. */
function importChain(inputs, from, to) {
  const previous = new Map([[from, null]]);
  const queue = [from];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === to) break;
    for (const edge of inputs[current]?.imports ?? []) {
      if (edge.kind !== "import-statement" || !edge.path || previous.has(edge.path)) continue;
      previous.set(edge.path, current);
      queue.push(edge.path);
    }
  }
  if (!previous.has(to)) return [to];
  const chain = [];
  for (let at = to; at !== null; at = previous.get(at)) chain.unshift(at);
  return chain;
}

/** Bundles an app against the packed SDK at `dist` (a resolver for `@scalius/plugin-sdk/*`). */
function packedSdk(dist, publishExports) {
  return {
    name: "packed-plugin-sdk",
    setup(build) {
      build.onResolve({ filter: /^@scalius\/plugin-sdk(\/.*)?$/ }, (args) => {
        const subpath = `.${args.path.slice("@scalius/plugin-sdk".length)}`;
        const target = publishExports[subpath]?.import;
        if (!target) return { errors: [{ text: `@scalius/plugin-sdk has no export "${subpath}".` }] };
        return { path: join(dist, relative("dist", target)) };
      });
    },
  };
}

/**
 * The apps the budgets measure: a directory with `src/index.ts` (unless `storefrontOnly`) and maybe `src/storefront.tsx`.
 * @returns {{ label: string, directory: string, storefrontOnly?: boolean }[]}
 */
function appsToMeasure(scratch) {
  const apps = [];
  for (const [label, options] of [["scaffold", {}], ["scaffold --storefront", { storefront: true }], ["scaffold --theme", { theme: true }]]) {
    const directory = join(scratch, "apps", label.replaceAll(/\W+/g, "-"));
    for (const [path, text] of Object.entries(scaffoldFiles("acme.size-probe", "size-probe", { standalone: true, sdkVersion: "0.0.0", ...options }))) {
      mkdirSync(dirname(join(directory, path)), { recursive: true });
      writeFileSync(join(directory, path), text);
    }
    apps.push({ label, directory });
  }
  // A storefront module that imports one helper from the root entry, as a
  // theme's header does: before rc.1 that put the root's zod (packed) or its
  // error table (source) in the module the storefront Worker runs.
  const probe = join(scratch, "apps", "root-helper");
  mkdirSync(join(probe, "src"), { recursive: true });
  writeFileSync(join(probe, "package.json"), "{\"type\":\"module\"}\n");
  writeFileSync(join(probe, "src/storefront.tsx"), [
    "import { trimTrailingCharacter } from \"@scalius/plugin-sdk\";",
    "import { defineStorefront } from \"@scalius/plugin-sdk/storefront\";",
    "export default defineStorefront({ sections: { title: ({ settings }: { settings: { title: string } }) => <h2>{trimTrailingCharacter(settings.title, \".\")}</h2> } });",
    "",
  ].join("\n"));
  apps.push({ label: "root helper", directory: probe, storefrontOnly: true });
  const examples = join(SDK, "examples");
  for (const name of readdirSync(examples).sort()) {
    if (existsSync(join(examples, name, "src/index.ts"))) apps.push({ label: `example ${name}`, directory: join(examples, name) });
  }
  return apps;
}

/**
 * Builds the SDK's entries and the apps against them, and measures both:
 * `{ entries: { [subpath]: { tier, bytes, modules: { [path]: bytes }, source } }, inputs, apps: { [name]: bytes } }`.
 */
export async function measureSdk() {
  const esbuild = await loadEsbuild();
  const metadata = JSON.parse(readFileSync(join(SDK, "package.json"), "utf8"));
  const scratch = mkdtempSync(join(tmpdir(), "scalius-sdk-size-"));
  try {
    const dist = join(scratch, "dist");
    const subpaths = Object.keys(metadata.exports);
    const sources = subpaths.map((subpath) => resolve(SDK, metadata.exports[subpath]));
    const result = await esbuild.build({ ...sdkBundleOptions(sources, dist), absWorkingDir: CHECKOUT, metafile: true, logLevel: "silent" });
    const outputs = result.metafile.outputs;
    const closure = (path, seen = new Set()) => {
      if (seen.has(path)) return seen;
      seen.add(path);
      for (const edge of outputs[path].imports) if (edge.kind === "import-statement" && outputs[edge.path]) closure(edge.path, seen);
      return seen;
    };
    const entries = {};
    for (const [index, subpath] of subpaths.entries()) {
      const source = relative(CHECKOUT, sources[index]);
      const output = Object.keys(outputs).find((path) => outputs[path].entryPoint === source);
      if (!output) throw new Error(`esbuild wrote no output for ${subpath} (${source}).`);
      let bytes = 0;
      const modules = {};
      for (const file of closure(output)) {
        bytes += outputs[file].bytes;
        for (const [path, input] of Object.entries(outputs[file].inputs)) if (input.bytesInOutput > 0) modules[path] = (modules[path] ?? 0) + input.bytesInOutput;
      }
      entries[subpath] = { tier: SDK_ENTRY_TIERS[subpath], bytes, modules, source };
    }
    entries["./runtime"].bytes = statSync(SANDBOX_RUNTIME_GEN_TEXT).size;
    const sdk = packedSdk(dist, metadata.publishConfig.exports);
    const apps = {};
    for (const { label, directory, storefrontOnly } of appsToMeasure(scratch)) {
      if (!storefrontOnly) apps[`${label} plugin.js`] = Buffer.byteLength(await bundlePlugin(join(directory, "src/index.ts"), sdk));
      const storefront = join(directory, "src/storefront.tsx");
      if (existsSync(storefront)) apps[`${label} storefront.js`] = Buffer.byteLength(await bundleStorefrontModule(storefront, directory, sdk));
    }
    const island = join(scratch, "apps", "island.ts");
    writeFileSync(island, "import { defineIsland } from \"@scalius/plugin-sdk/island\";\nexport default defineIsland(() => {});\n");
    apps["empty island"] = Buffer.byteLength((await bundleIsland(island, dirname(island), sdk)).outputFiles[0].text);
    return { entries, inputs: result.metafile.inputs, apps };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** What breaks the budgets (strings, empty when none). */
export function sdkSizeProblems(report, budgets = SDK_SIZE_BUDGETS_KIB) {
  const problems = [];
  for (const subpath of Object.keys(report.entries)) {
    if (!SDK_ENTRY_TIERS[subpath]) problems.push(`the SDK export "${subpath}" has no tier in SDK_ENTRY_TIERS (runtime or tooling)`);
  }
  for (const subpath of Object.keys(SDK_ENTRY_TIERS)) {
    if (!report.entries[subpath]) problems.push(`SDK_ENTRY_TIERS names "${subpath}", which the SDK no longer exports`);
  }
  for (const [subpath, entry] of Object.entries(report.entries)) {
    if (entry.tier === "runtime") {
      const chain = (path) => importChain(report.inputs ?? {}, entry.source, path).join(" -> ");
      for (const { pattern, what } of RUNTIME_DENIED) {
        const reached = Object.keys(entry.modules).filter((path) => pattern.test(path));
        if (reached.length === 0) continue;
        // The shortest way in names the import to cut.
        const length = (way) => (way.startsWith(entry.source) ? way.split(" -> ").length : Number.MAX_SAFE_INTEGER);
        const shortest = reached.map(chain).sort((a, b) => length(a) - length(b))[0];
        const bytes = reached.reduce((sum, path) => sum + entry.modules[path], 0);
        problems.push(`the runtime entry "${subpath}" reaches ${what}, ${reached.length} module(s) and ${kib(bytes)} KiB, by ${shortest}`);
      }
      for (const [path, bytes] of Object.entries(entry.modules)) {
        if (RUNTIME_DENIED.some(({ pattern }) => pattern.test(path))) continue;
        if (kib(bytes) > RUNTIME_MODULE_MAX_KIB) problems.push(`the runtime entry "${subpath}" carries ${path} at ${kib(bytes)} KiB, over the ${RUNTIME_MODULE_MAX_KIB} KiB a runtime module may be: ${chain(path)}`);
      }
    }
    const budget = budgets.entries[subpath];
    if (budget === undefined) problems.push(`the SDK export "${subpath}" has no budget in SDK_SIZE_BUDGETS_KIB.entries (it measures ${kib(entry.bytes)} KiB)`);
    else if (kib(entry.bytes) > budget) problems.push(`the SDK entry "${subpath}" is ${kib(entry.bytes)} KiB, over its ${budget} KiB budget`);
  }
  for (const [name, bytes] of Object.entries(report.apps)) {
    const budget = budgets.apps[name];
    if (budget === undefined) problems.push(`the app bundle "${name}" has no budget in SDK_SIZE_BUDGETS_KIB.apps (it measures ${kib(bytes)} KiB)`);
    else if (kib(bytes) > budget) problems.push(`the app bundle "${name}" is ${kib(bytes)} KiB against the packed SDK, over its ${budget} KiB budget`);
  }
  for (const name of Object.keys(budgets.apps)) if (report.apps[name] === undefined) problems.push(`the budgeted app bundle "${name}" was not measured`);
  for (const subpath of Object.keys(budgets.entries)) if (!report.entries[subpath]) problems.push(`the budgeted SDK entry "${subpath}" is not exported`);
  return problems;
}

/** The sizes as lines, each with its budget. */
export function formatSdkSizeReport(report, budgets = SDK_SIZE_BUDGETS_KIB) {
  const lines = ["SDK entries (with the chunks each imports; unminified):"];
  for (const [subpath, entry] of Object.entries(report.entries)) {
    lines.push(`  ${subpath.padEnd(28)} ${entry.tier.padEnd(8)} ${String(kib(entry.bytes)).padStart(8)} KiB (budget ${budgets.entries[subpath] ?? "none"})`);
  }
  lines.push("Apps against the packed SDK:");
  for (const [name, bytes] of Object.entries(report.apps)) {
    lines.push(`  ${name.padEnd(40)} ${String(kib(bytes)).padStart(8)} KiB (budget ${budgets.apps[name] ?? "none"})`);
  }
  return lines.join("\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes("--check");
  const report = await measureSdk();
  console.log(formatSdkSizeReport(report));
  const problems = sdkSizeProblems(report);
  if (problems.length > 0) {
    console.error(`\n✗ The app SDK breaks ${problems.length} size rule${problems.length === 1 ? "" : "s"}:`);
    for (const problem of problems) console.error(`  - ${problem}`);
    if (check) process.exit(1);
  } else {
    console.log("\n✓ The app SDK within its size budgets (no runtime entry reaches zod, the HTML parser, the theme compiler or the testing harness)");
  }
}
