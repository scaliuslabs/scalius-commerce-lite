#!/usr/bin/env node
// The API Worker must stay inside the Workers script size limit. Bundled
// plugins compile into this Worker (apps/api/src/plugins/bundled.gen.ts), so
// every deploy measures the built Worker and fails with a 10% margin to spare.
// `pnpm check:api-bundle` builds into a temporary directory; the deploy passes
// `--dist apps/api/dist` (just built).
//
// The limit (developers.cloudflare.com/workers/platform/limits, checked
// 2026-10-03): 64 MiB of UNCOMPRESSED script on small and standard capacity
// alike, with no compressed-size limit. The old 3 MiB (small capacity) / 10 MiB (standard capacity)
// compressed limits are gone, so the gate budgets the uncompressed size the
// platform counts and only reports gzip. The Worker's global scope must also
// run within one second at startup (every capacity): the size is a coarse proxy
// for it, and the dynamic imports in apps/api/src/worker.ts keep route graphs
// out of that scope.
//
// workerd compiles a JavaScript module when something first imports it, and the
// bundle is chunks (scripts/split-api-bundle.mjs), so what every isolate pays
// for is the entry and the chunks it imports statically. The gate budgets that
// share: a static import that pulls a route family into the entry fails here.
// Large data ships as Text modules (generated *.txt, the places dataset),
// which are strings and never compiled.

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { splitApiBundle } from "./split-api-bundle.mjs";

const root = resolve(import.meta.dirname, "..");

export const WORKER_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;
/** The superseded small capacity limit on the compressed size: reported when exceeded, never a failure. */
export const LEGACY_COMPRESSED_LIMIT_BYTES = 3 * 1024 * 1024;
export const API_BUNDLE_MARGIN = 0.1;
export const API_BUNDLE_BUDGET_BYTES = Math.floor(WORKER_SIZE_LIMIT_BYTES * (1 - API_BUNDLE_MARGIN));
/**
 * Modules one upload may carry. Cloudflare documents no number; uploads were
 * measured to fail above 4,999 (nitrojs/nitro issue 5149, with code 10021).
 */
export const API_MODULE_BUDGET = 4_000;
/** JavaScript the entry imports statically, compiled at every isolate start; load the rest with `import()`. */
export const API_START_SCRIPT_BUDGET_BYTES = 1.25 * 1024 * 1024;

/**
 * Every uploaded module of a Wrangler `--outdir` build (source maps, notes and
 * the esbuild metafile are not uploaded); `script` is its JavaScript alone.
 */
export function measureWorkerOutput(directory) {
  const files = readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath ?? entry.path, entry.name))
    .filter((path) => /\.(?:m?js|cjs|wasm|bin|txt|json)$/.test(path) && !/\.map$/.test(path) && !/(?:^|[\\/])bundle-meta\.json$/.test(path));
  let raw = 0;
  let gzip = 0;
  let script = 0;
  for (const path of files) {
    const bytes = readFileSync(path);
    raw += bytes.byteLength;
    gzip += gzipSync(bytes, { level: 9 }).byteLength;
    if (/\.(?:m?js|cjs)$/.test(path)) script += bytes.byteLength;
  }
  return { files: files.map((path) => relative(directory, path)), raw, gzip, script };
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * Per generated line, the [column, source index] segments of a source map
 * (version 3): which source file wrote each stretch of the output.
 */
function decodeSourceSegments(mappings) {
  const digit = new Map([...BASE64].map((char, index) => [char, index]));
  const lines = [];
  let source = 0;
  for (const line of mappings.split(";")) {
    const segments = [];
    let column = 0;
    for (const segment of line ? line.split(",") : []) {
      const fields = [];
      let value = 0;
      let shift = 0;
      for (const char of segment) {
        const bits = digit.get(char) ?? 0;
        value += (bits & 31) << shift;
        if (bits & 32) {
          shift += 5;
        } else {
          fields.push(value & 1 ? -(value >>> 1) : value >>> 1);
          value = 0;
          shift = 0;
        }
      }
      column += fields[0];
      if (fields.length > 1) source += fields[1];
      segments.push([column, fields.length > 1 ? source : -1]);
    }
    lines.push(segments);
  }
  return lines;
}

/**
 * The bundle's JavaScript by source module, from its source map: `bytes` in
 * all, and `literalBytes` inside string and template literals, the share a
 * Text module could carry instead. Sorted by `literalBytes`, largest first.
 * `script` is a bundled module (worker.js) with its `.map` beside it.
 */
export function literalDataByModule(script) {
  const code = readFileSync(script, "utf8");
  const map = JSON.parse(readFileSync(`${script}.map`, "utf8"));
  const segments = decodeSourceSegments(map.mappings);
  const lineStarts = [0];
  for (let index = code.indexOf("\n"); index !== -1; index = code.indexOf("\n", index + 1)) lineStarts.push(index + 1);
  const sourceAt = (offset) => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (lineStarts[middle] <= offset) low = middle;
      else high = middle - 1;
    }
    const column = offset - lineStarts[low];
    let found = -1;
    for (const [start, source] of segments[low] ?? []) {
      if (start > column) break;
      found = source;
    }
    return found;
  };
  const totals = new Map();
  const add = (source, key, bytes) => {
    const name = source < 0 ? "(no source)" : map.sources[source].replace(/^(?:\.\.\/)+/, "").replace(`${root.slice(1)}/`, "").replace(/^node_modules\/\.pnpm\/[^/]+\/node_modules\//, "");
    const entry = totals.get(name) ?? { module: name, bytes: 0, literalBytes: 0 };
    entry[key] += bytes;
    totals.set(name, entry);
  };
  // Every byte goes to the module the map names at its segment.
  segments.forEach((line, lineIndex) => {
    const lineEnd = (lineStarts[lineIndex + 1] ?? code.length + 1) - 1;
    line.forEach(([column, source], index) => {
      const end = index + 1 < line.length ? lineStarts[lineIndex] + line[index + 1][0] : lineEnd;
      add(source, "bytes", Math.max(0, end - (lineStarts[lineIndex] + column)));
    });
  });
  const ts = createRequire(join(root, "package.json"))("typescript");
  const file = ts.createSourceFile("worker.js", code, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const stack = [file];
  while (stack.length > 0) {
    const node = stack.pop();
    switch (node.kind) {
      case ts.SyntaxKind.StringLiteral:
      case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
      case ts.SyntaxKind.TemplateHead:
      case ts.SyntaxKind.TemplateMiddle:
      case ts.SyntaxKind.TemplateTail: {
        const start = node.getStart(file);
        add(sourceAt(start), "literalBytes", node.end - start);
        break;
      }
      default:
        ts.forEachChild(node, (child) => {
          stack.push(child);
        });
        if (node.kind === ts.SyntaxKind.TemplateExpression) stack.push(node.head);
    }
  }
  return [...totals.values()].sort((left, right) => right.literalBytes - left.literalBytes || right.bytes - left.bytes);
}

/** The import specifier apps/api/wrangler.jsonc aliases to an empty module: zod's every-locale namespace. */
export const ZOD_LOCALES_SPECIFIER = "../locales/index.js";

/**
 * Problems with the zod locale alias in a bundle, from its source map: a module
 * outside zod importing the aliased specifier (the alias would empty it too),
 * or a zod locale other than the English default in the bundle (the alias no
 * longer removes them, for instance after zod moved its locales).
 */
export function zodLocaleAliasProblems(map) {
  const problems = [];
  const importsAliased = new RegExp(`(?:from\\s*|import\\s*\\(\\s*|import\\s*)["']${ZOD_LOCALES_SPECIFIER.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}["']`);
  map.sources.forEach((source, index) => {
    const path = source.replaceAll("\\", "/");
    const locale = /\/zod\/(?:.*\/)?locales\/([^/]+)\.[cm]?js$/.exec(path);
    if (locale && locale[1] !== "en") {
      problems.push(`zod locale ${path.replace(/^(?:\.\.\/)+/, "")} is in the bundle: the "${ZOD_LOCALES_SPECIFIER}" alias in apps/api/wrangler.jsonc no longer removes zod's locales; point it at where zod now imports them.`);
    }
    const content = map.sourcesContent?.[index];
    if (content && importsAliased.test(content) && !/\/node_modules\/zod\/v4\//.test(path)) {
      problems.push(`${path.replace(/^(?:\.\.\/)+/, "")} imports "${ZOD_LOCALES_SPECIFIER}", which apps/api/wrangler.jsonc aliases to an empty module for zod: give zod's alias a narrower route before bundling this module.`);
    }
  });
  if (!map.sourcesContent) problems.push("The bundle's source map carries no sources content, so the zod locale alias cannot be checked.");
  return problems;
}

/** Judges the uncompressed size, the number the platform limit counts. */
export function judgeApiBundle(raw, budget = API_BUNDLE_BUDGET_BYTES) {
  return { ok: raw <= budget, headroom: budget - raw };
}

function kib(bytes) {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function mib(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
}

/**
 * The scripts an isolate compiles before its first request, from esbuild's
 * metafile (bundle-meta.json): the entry and every chunk it imports
 * statically, directly or through another. A script reached only by `import()`
 * is compiled when a request first needs it.
 */
export function startScripts(metafile, entry = "worker.js") {
  const outputs = new Map(Object.entries(metafile.outputs).map(([path, output]) => [basename(path), output]));
  const reached = new Set();
  const pending = [entry];
  while (pending.length > 0) {
    const name = pending.pop();
    if (reached.has(name) || !outputs.has(name)) continue;
    reached.add(name);
    for (const { path, kind } of outputs.get(name).imports) if (kind === "import-statement") pending.push(basename(path));
  }
  return [...reached];
}

/** The npm packages every isolate may compile at its start: routing, validation and the database drivers. */
const START_PACKAGES = new Set([
  "@asteasolutions/zod-to-openapi", "@cloudflare/unenv-preset", "@hono/zod-openapi", "@hono/zod-validator", "@neondatabase/serverless",
  "@tursodatabase/serverless", "drizzle-orm", "hono", "pg", "pg-cloudflare", "pg-connection-string", "pg-int8", "pg-pool", "pg-protocol",
  "pg-types", "pgpass", "postgres-array", "postgres-bytea", "postgres-date", "postgres-interval", "split2", "unenv", "wrangler", "xtend", "zod",
]);

/** Our own code that belongs to a route family, not the start: routers, and every core module but the platform settings the entry reads. */
const FAMILY_SOURCE = /(?:^|\/)src\/(?:routes\/|runtime\/[\w-]+-app\.ts$(?<!fetch-runtime-app\.ts)|modules\/(?!platform\/))/;

/**
 * The modules in the start scripts that only some requests need, nearest to
 * the entry first, each with the static imports that brought it there. The byte budget
 * alone lets a module smaller than its headroom in, and names no culprit.
 */
export function startIntruders(metafile, entry = "worker.js") {
  const outputs = new Map(Object.entries(metafile.outputs).map(([path, output]) => [basename(path), output]));
  const importer = new Map([[outputs.get(entry)?.entryPoint, null]]);
  for (const path of importer.keys()) {
    for (const next of metafile.inputs[path]?.imports ?? []) {
      if (next.kind !== "dynamic-import" && !importer.has(next.path)) importer.set(next.path, path);
    }
  }
  const chain = (path) => (path ? [...chain(importer.get(path)), path.replace(/^(?:\.\.\/)+/, "")] : []);
  return startScripts(metafile, entry)
    .flatMap((name) => Object.entries(outputs.get(name).inputs))
    .filter(([path, { bytesInOutput }]) => {
      const packaged = path.split("node_modules/").at(-1).match(/^(?:@[^/]+\/)?[^/]+/)[0];
      return bytesInOutput > 0 && (path.includes("node_modules/") ? !START_PACKAGES.has(packaged) : FAMILY_SOURCE.test(path));
    })
    .map(([module, { bytesInOutput }]) => ({ module, bytes: bytesInOutput, chain: chain(module) }))
    .sort((left, right) => left.chain.length - right.chain.length || right.bytes - left.bytes);
}

/** Names the start scripts' modules, largest first, with their string literals: what to load later or move into a Text module. */
function explainStartScripts(directory, scripts, print) {
  const modules = scripts.flatMap((name) => literalDataByModule(join(directory, name)));
  print("  Largest modules compiled at isolate start (JavaScript, of it string literals):");
  for (const entry of modules.sort((left, right) => right.bytes - left.bytes).slice(0, 20)) {
    print(`    ${kib(entry.bytes).padStart(10)} ${kib(entry.literalBytes).padStart(10)}  ${entry.module}`);
  }
}

function main(args) {
  const distIndex = args.indexOf("--dist");
  let directory = distIndex === -1 ? null : resolve(root, args[distIndex + 1] ?? "");
  let temporary = null;
  if (!directory) {
    temporary = mkdtempSync(join(tmpdir(), "scalius-api-bundle-"));
    directory = temporary;
    splitApiBundle({ outdir: directory });
  } else if (!statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    console.error(`✗ ${relative(root, directory)} does not exist; build the API first.`);
    process.exit(1);
  }
  try {
    const { files, raw, gzip } = measureWorkerOutput(directory);
    if (files.length === 0) {
      console.error("✗ The API build produced no Worker modules.");
      process.exit(1);
    }
    const verdict = judgeApiBundle(raw);
    const summary = `API Worker: ${mib(raw)} uncompressed (${mib(gzip)} gzip), budget ${mib(API_BUNDLE_BUDGET_BYTES)} = the ${mib(WORKER_SIZE_LIMIT_BYTES)} limit of every capacity less ${API_BUNDLE_MARGIN * 100}%`;
    if (!verdict.ok) {
      console.error(`✗ ${summary}: ${mib(-verdict.headroom)} over. Remove a bundled plugin (pnpm plugin remove) or sandbox it.`);
      process.exit(1);
    }
    if (files.length > API_MODULE_BUDGET) {
      console.error(`✗ API Worker: ${files.length} modules, budget ${API_MODULE_BUDGET}; Cloudflare refuses an upload of 5,000. Import more of them statically, so esbuild makes fewer chunks.`);
      process.exit(1);
    }
    console.log(`✓ ${summary}: ${mib(verdict.headroom)} headroom, ${files.length} modules of ${API_MODULE_BUDGET}.`);
    const scripts = files.filter((name) => name.endsWith(".js"));
    const metafile = JSON.parse(readFileSync(join(directory, "bundle-meta.json"), "utf8"));
    const started = startScripts(metafile);
    const startBytes = started.reduce((sum, name) => sum + statSync(join(directory, name)).size, 0);
    const scriptSummary = `API JavaScript compiled at isolate start: ${kib(startBytes)} in ${started.length} of ${scripts.length} scripts, budget ${kib(API_START_SCRIPT_BUDGET_BYTES)}`;
    const intruders = startIntruders(metafile);
    if (intruders.length > 0) {
      console.error(`✗ Every isolate start compiles ${intruders.length} modules only some requests need. Load them with import(), or add a package every request needs to START_PACKAGES. The nearest to the entry:`);
      for (const { module, bytes, chain } of intruders.slice(0, 10)) console.error(`  ${kib(bytes)}  ${module}\n    ${chain.join(" -> ")}`);
    }
    if (startBytes > API_START_SCRIPT_BUDGET_BYTES) {
      console.error(`✗ ${scriptSummary}. Load what only some requests need with import(), and ship large data as a Text module (a generated *.txt import).`);
      explainStartScripts(directory, started, console.error);
      process.exit(1);
    }
    if (intruders.length > 0) process.exit(1);
    console.log(`✓ ${scriptSummary}.`);
    const aliasProblems = readdirSync(directory)
      .filter((name) => /\.m?js$/.test(name) && existsSync(join(directory, `${name}.map`)))
      .flatMap((name) => zodLocaleAliasProblems(JSON.parse(readFileSync(join(directory, `${name}.map`), "utf8"))));
    if (aliasProblems.length > 0) {
      for (const problem of aliasProblems) console.error(`✗ ${problem}`);
      process.exit(1);
    }
    console.log("✓ zod ships only its English locale, and only zod imports the aliased locale catalogue.");
    if (args.includes("--explain")) explainStartScripts(directory, started, console.log);
    if (gzip > LEGACY_COMPRESSED_LIMIT_BYTES) {
      console.warn(`! ${mib(gzip)} gzip is above the 3 MiB compressed limit small capacity used to have; the current limits page has no compressed limit, so this is only a note.`);
    }
  } finally {
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
