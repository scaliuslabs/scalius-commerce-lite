#!/usr/bin/env node
// Dashboard performance gate.
//
// Default: takes the chunk graph of the dashboard build that is already in
// apps/admin-v2/dist (the build writes it beside its cache: scripts/admin-chunk-graph.mjs,
// valid only while dist holds the bytes it describes), or else builds the
// dashboard into a temporary directory. The dashboard is one build per language
// (scripts/admin-locale-build.mjs); each is measured on its own. The shell (the
// entry and everything it imports statically) is budgeted once; each route by
// the JavaScript its first render needs beyond the shell (the lazy component and
// loader chunks of the route and its layouts, plus everything those import
// statically). Ceilings live in scripts/admin-perf-baseline.json, written by
// `--update` (which only lowers them) and `--raise <route>`. A failure names the
// modules that grew since the baseline. It also fails when a heavy library
// (rich-text editor, QR scanner, PDF; phone metadata or drag and drop on the
// everyday screens) becomes part of a route's first download.
//
// --runtime: times first load and route transitions against a running local
// stack in headless Chrome (see scripts/admin-perf-runtime.mjs).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { brotliCompressSync, constants as zlibConstants } from "node:zlib";

import { chunkGraphPath, readBuiltChunkGraph, sha256 } from "./admin-chunk-graph.mjs";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const defaultRootDir = resolve(scriptDirectory, "..");
const ADMIN_DIR = "apps/admin-v2";

/** The generated ceilings (`--update`, `--raise`): per language, the shell, the stylesheet, every route. */
export const BASELINE_FILE = "scripts/admin-perf-baseline.json";

/**
 * A ceiling is the measured size plus this much, rounded up to 0.1 KiB, set
 * when `--update` or `--raise` writes it. Routes keep room for the chunks they
 * share with other routes (icon and API operation groups regroup when another
 * screen changes); the shell is exact but for compression noise.
 */
export const ROUTE_HEADROOM_KIB = 1;
export const SHELL_HEADROOM_KIB = 0.3;

/**
 * One Tailwind file compresses as a whole, so its Brotli size swings by tens of
 * bytes when any one rule changes: swapping `left-(--tip-x)` for
 * `inset-s-(--tip-x)` alone added 67 bytes. Real growth past the slack (a
 * library's styles, a stray utility family) still fails.
 */
export const STYLESHEET_HEADROOM_KIB = 1;

/** Modules at least this large (rendered bytes) are recorded in the baseline, so a failure can name the one that grew. */
export const RECORDED_MODULE_BYTES = 4096;

/** The screens merchants live in: they must never pay for another screen's tools. */
const HOT_ROUTES = [
  "admin/index.tsx",
  "admin/orders/_list/index.tsx",
  "admin/orders/$orderId/index.tsx",
  "admin/products/index.tsx",
  "admin/products/$productId/edit.tsx",
  "admin/inventory/index.tsx",
  "admin/customers/index.tsx",
];

/**
 * Libraries that load on demand, never as part of a route's first render
 * (module path patterns). `allow`: routes whose own job needs it first
 * (the scanner's QR engine). `only`: forbidden on these routes alone (phone
 * metadata belongs to phone forms; drag and drop to reordering screens).
 */
export const LAZY_ONLY_MODULES = [
  { name: "Tiptap / ProseMirror", pattern: /node_modules\/(?:@tiptap|prosemirror-)/ },
  { name: "html5-qrcode", pattern: /node_modules\/html5-qrcode\//, allow: ["scanner.tsx"] },
  { name: "html2pdf", pattern: /node_modules\/html2pdf/ },
  { name: "@dnd-kit", pattern: /node_modules\/@dnd-kit\//, only: HOT_ROUTES },
  { name: "libphonenumber-js metadata", pattern: /node_modules\/libphonenumber-js\/.*metadata/, only: [...HOT_ROUTES, "admin/settings/store.tsx"] },
  { name: "store settings editing copy", pattern: /\/i18n\/settings-store-fields\.ts$/, only: ["admin/settings/store.tsx"] },
  { name: "invoice printing copy", pattern: /\/i18n\/order-invoice\.ts$/, only: HOT_ROUTES },
  { name: "order address editing copy", pattern: /\/i18n\/order-address-edit\.ts$/, only: ["admin/orders/$orderId/index.tsx"] },
  { name: "shell dialog copy", pattern: /\/i18n\/shell-dialogs\.ts$/ },
  { name: "product attribute picker copy", pattern: /\/i18n\/product-attributes\.ts$/, only: ["admin/products/new.tsx", "admin/products/$productId/edit.tsx"] },
  { name: "extra product sections copy", pattern: /\/i18n\/product-sections\.ts$/, only: ["admin/products/new.tsx", "admin/products/$productId/edit.tsx"] },
  { name: "custom data editor", pattern: /\/custom-fields\/CustomFieldsCard\.tsx$/ },
  { name: "gift card product editor copy", pattern: /\/i18n\/gift-card-product\.ts$/, only: ["admin/products/new.tsx", "admin/products/$productId/edit.tsx"] },
  { name: "gift card order dialogs", pattern: /\/i18n\/gift-card-orders\.ts$|\/orderview\/GiftCardLinesCard\.tsx$/, only: ["admin/orders/$orderId/index.tsx"] },
  // Form validation: the everyday screens that read and act render without zod
  // (a shared module that mixes a schema into plain values brings it back).
  { name: "zod", pattern: /node_modules\/zod\//, only: [...HOT_ROUTES.filter((route) => route !== "admin/products/$productId/edit.tsx"), "admin/settings/store.tsx", "auth/login.tsx"] },
  // Words for every operation an agent may ask to run: the approval screen's alone.
  { name: "agent approval vocabulary", pattern: /\/packages\/shared\/src\/agent-approval(?:-[a-z]+)?\.ts$|\/agent-access\/approval-describe\.ts$/, allow: ["admin/settings/agent-access.approve.$approvalId.tsx"] },
  // Handles typed as names download the scripts' spelling tables when a name needs them
  // (~/lib/handle-spelling). Allowed only where the screen turns typed names into keys
  // synchronously: the order form's own sales channel name, the custom data definitions'
  // keys, and the import page's product mapping (the page is the import tool).
  { name: "handle spelling tables", pattern: /\/packages\/shared\/src\/handle\.ts$/, allow: ["admin/orders/new.tsx", "admin/orders/$orderId/edit.tsx", "admin/settings/custom-data.tsx", "admin/settings/import-export.tsx"] },
  { name: "search fold data", pattern: /\/packages\/shared\/src\/search-fold-data\.ts$/ },
  { name: "pasted HTML conversion", pattern: /\/packages\/shared\/src\/pasted-html\.ts$/ },
  // Menus load after the order page behind a stand-in button (components/ui/lazy-menu.tsx).
  { name: "Radix menu", pattern: /node_modules\/@radix-ui\/react-menu\//, only: ["admin/orders/$orderId/index.tsx"] },
  // An order's disputes and failed or waiting payment updates load only for an order that has one.
  { name: "order payment notices", pattern: /\/orderview\/(?:DisputesSection|RecordDisputeDialog|PaymentIssues)\.tsx$|\/i18n\/order-(?:disputes|payment-issues)\.ts$/ },
];

// ── Route tree ─────────────────────────────────────────────────────────────

/** Route file (relative to src/routes, with .tsx) → its parent's route file, or null at the root. */
export function parseRouteTree(source) {
  const fileByImport = new Map();
  for (const match of source.matchAll(/import \{ Route as (\w+)Import \} from '\.\/routes\/([^']+)'/g)) {
    fileByImport.set(match[1], `${match[2]}.tsx`);
  }
  const parentByFile = new Map();
  for (const file of fileByImport.values()) parentByFile.set(file, null);
  for (const match of source.matchAll(/const (\w+) =\s*(\w+)Import\.update\(\{[\s\S]*?getParentRoute: \(\) => (\w+),/g)) {
    const file = fileByImport.get(match[2]);
    const parentFile = fileByImport.get(match[3]);
    if (file) parentByFile.set(file, parentFile && parentFile !== "__root.tsx" ? parentFile : null);
  }
  return parentByFile;
}

export function routeAncestry(routeFile, parentByFile) {
  const chain = [];
  for (let file = routeFile; file; file = parentByFile.get(file) ?? null) chain.unshift(file);
  return chain;
}

// ── Bundle graph ───────────────────────────────────────────────────────────

/**
 * `chunks`: [{ fileName, isEntry, imports, moduleIds }]. Returns the chunk
 * file names that carry each route file's lazy page component and loader
 * (both load before the page renders).
 */
export function renderChunksByRoute(chunks, routesDir) {
  const byRoute = new Map();
  const prefix = `${routesDir.split("\\").join("/")}/`;
  for (const chunk of chunks) {
    for (const id of chunk.moduleIds) {
      const normalized = id.split("\\").join("/");
      const split = normalized.match(/\?tsr-split=(?:component|loader)$/);
      if (!split || !normalized.startsWith(prefix)) continue;
      const routeFile = normalized.slice(prefix.length, -split[0].length);
      const list = byRoute.get(routeFile) ?? [];
      list.push(chunk.fileName);
      byRoute.set(routeFile, list);
    }
  }
  return byRoute;
}

/** The chunks plus everything they import statically. */
export function staticClosure(fileNames, chunkByName) {
  const seen = new Set();
  const pending = [...fileNames];
  while (pending.length > 0) {
    const name = pending.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    for (const imported of chunkByName.get(name)?.imports ?? []) pending.push(imported);
  }
  return seen;
}

/** A module id as the baseline records it: relative to the repository, the same on every machine. */
export function moduleKey(id, rootDir) {
  const normalized = id.split("\\").join("/");
  const root = `${rootDir.split("\\").join("/").replace(/\/$/, "")}/`;
  return normalized.startsWith(root) ? normalized.slice(root.length) : normalized;
}

/**
 * One language build's first-render JavaScript: the shell (the entry and its
 * static imports) and, per route, the files beyond the shell (`brotliBytes`)
 * and with it (`totalBrotliBytes`), the lazy-only modules either pulls in, and
 * the rendered bytes of each module (`modules`, keyed by `moduleKey`).
 */
export function measureRoutes({ chunks, parentByFile, routesDir, brotliBytes, rootDir = "/" }) {
  const chunkByName = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
  const shell = staticClosure(chunks.filter((chunk) => chunk.isEntry).map((chunk) => chunk.fileName), chunkByName);
  const renderChunks = renderChunksByRoute(chunks, routesDir);
  const sizeOf = (files) => [...files].reduce((sum, file) => sum + brotliBytes(file), 0);
  const bySize = (files) => [...files].sort((a, b) => brotliBytes(b) - brotliBytes(a));
  const modulesOf = (files) => {
    const sizes = {};
    for (const file of files) {
      const chunk = chunkByName.get(file);
      chunk?.moduleIds.forEach((id, index) => {
        const key = moduleKey(id, rootDir);
        sizes[key] = (sizes[key] ?? 0) + (chunk.moduleSizes?.[index] ?? 0);
      });
    }
    return sizes;
  };
  const lazyOnlyIn = (files, routeFile) => {
    const found = new Set();
    for (const file of files) {
      for (const id of chunkByName.get(file)?.moduleIds ?? []) {
        const normalized = id.split("\\").join("/");
        for (const rule of LAZY_ONLY_MODULES) {
          const applies = rule.only ? rule.only.includes(routeFile) || routeFile === "" : !rule.allow?.includes(routeFile);
          if (applies && rule.pattern.test(normalized)) found.add(rule.name);
        }
      }
    }
    return [...found];
  };

  const shellBytes = sizeOf(shell);
  const routes = [];
  for (const routeFile of [...parentByFile.keys()].sort()) {
    const own = routeAncestry(routeFile, parentByFile).flatMap((file) => renderChunks.get(file) ?? []);
    const beyond = new Set([...staticClosure(own, chunkByName)].filter((file) => !shell.has(file)));
    const brotli = sizeOf(beyond);
    routes.push({
      route: routeFile,
      fileNames: bySize(beyond),
      files: beyond.size,
      brotliBytes: brotli,
      totalBrotliBytes: shellBytes + brotli,
      lazyOnly: lazyOnlyIn(new Set([...shell, ...beyond]), routeFile),
      modules: modulesOf(beyond),
    });
  }
  return {
    shell: { fileNames: bySize(shell), files: shell.size, brotliBytes: shellBytes, lazyOnly: lazyOnlyIn(shell, ""), modules: modulesOf(shell) },
    routes,
  };
}

const kib = (bytes) => bytes / 1024;
/** The ceiling a measured size gets: the size plus headroom, rounded up to 0.1 KiB. */
export const ceilingFor = (bytes, headroomKib) => Math.ceil((kib(bytes) + headroomKib) * 10 - 1e-9) / 10;

/** The recorded modules that grew most (or are new) in `current` against `recorded`: "src/x.ts +1.2 KiB". */
export function grownModules(current, recorded = {}, limit = 5) {
  return Object.entries(current)
    .map(([id, bytes]) => ({ id, bytes, growth: bytes - (recorded[id] ?? 0), isNew: recorded[id] === undefined }))
    .filter((entry) => entry.growth > 0 && (entry.bytes >= RECORDED_MODULE_BYTES || !entry.isNew))
    .sort((a, b) => b.growth - a.growth)
    .slice(0, limit)
    .map((entry) => `${entry.id} +${kib(entry.growth).toFixed(1)} KiB${entry.isNew ? " (not in the baseline)" : ""}`);
}

/**
 * Failures of one language build's report against its baseline: the shell, the
 * stylesheet and each route over its ceiling (naming the modules that grew), a
 * lazy-only library on a first render, and a route the baseline does not match.
 */
export function validateBundleReport(report, baseline, locale = "en") {
  const failures = [];
  const label = `${locale}: `;
  if (!baseline) return [`${label}no baseline; run node scripts/admin-perf-check.mjs --update`];
  const grew = (modules) => {
    const names = grownModules(modules, baseline.modules);
    return names.length > 0 ? `; grew: ${names.join(", ")}` : "";
  };
  if (kib(report.shell.brotliBytes) > baseline.shell) {
    failures.push(`${label}the shell is ${kib(report.shell.brotliBytes).toFixed(1)} KiB Brotli (ceiling ${baseline.shell})${grew(report.shell.modules)}`);
  }
  if (report.shell.lazyOnly.length > 0) failures.push(`${label}the shell loads ${report.shell.lazyOnly.join(", ")}`);
  if (report.css && baseline.css !== undefined && kib(report.css.brotliBytes) > baseline.css) {
    failures.push(`${label}the stylesheet is ${kib(report.css.brotliBytes).toFixed(1)} KiB Brotli (ceiling ${baseline.css})`);
  }
  for (const route of report.routes) {
    const ceiling = baseline.routes[route.route];
    if (ceiling === undefined) failures.push(`${label}${route.route} has no ceiling; run --update`);
    else if (kib(route.brotliBytes) > ceiling) {
      failures.push(`${label}${route.route} needs ${kib(route.brotliBytes).toFixed(1)} KiB Brotli beyond the shell to render (ceiling ${ceiling})${grew(route.modules)}`);
    }
    if (route.lazyOnly.length > 0) failures.push(`${label}${route.route} loads ${route.lazyOnly.join(", ")} before it renders`);
  }
  for (const route of Object.keys(baseline.routes)) {
    if (!report.routes.some((entry) => entry.route === route)) failures.push(`${label}the ceiling of ${route} names no route; run --update`);
  }
  return failures;
}

/**
 * The next baseline of one language build. Every ceiling only falls (to the
 * measured size plus headroom) unless its key is in `raise` ("shell", "css" or a
 * route file); a route without one gets one; a gone route loses its own. The
 * recorded modules are the ones measured now.
 */
export function updateBaseline(previous, report, { raise = [] } = {}) {
  const next = (key, old, bytes, headroom) => {
    const fitted = ceilingFor(bytes, headroom);
    return old === undefined || raise.includes(key) ? fitted : Math.min(old, fitted);
  };
  const modules = {};
  for (const scope of [report.shell, ...report.routes]) {
    for (const [id, bytes] of Object.entries(scope.modules)) if (bytes >= RECORDED_MODULE_BYTES) modules[id] = bytes;
  }
  return {
    shell: next("shell", previous?.shell, report.shell.brotliBytes, SHELL_HEADROOM_KIB),
    ...(report.css ? { css: next("css", previous?.css, report.css.brotliBytes, STYLESHEET_HEADROOM_KIB) } : {}),
    routes: Object.fromEntries(report.routes.map((route) => [route.route, next(route.route, previous?.routes?.[route.route], route.brotliBytes, ROUTE_HEADROOM_KIB)])),
    modules: Object.fromEntries(Object.entries(modules).sort(([a], [b]) => (a < b ? -1 : 1))),
  };
}

// ── Build ──────────────────────────────────────────────────────────────────

/**
 * Builds the dashboard (every language) into `outDir` and returns its chunk graph.
 * The build's own config writes the graph (scripts/admin-locale-build.mjs); this
 * reads it back and drops it.
 */
export async function buildAdminBundle(rootDir, outDir) {
  const adminDir = join(rootDir, ADMIN_DIR);
  const requireFromAdmin = createRequire(join(adminDir, "package.json"));
  const { build } = await import(pathToFileURL(requireFromAdmin.resolve("vite")).href);
  await build({
    root: adminDir,
    configFile: join(adminDir, "vite.config.ts"),
    logLevel: "silent",
    build: { outDir, emptyOutDir: true },
  });
  const graph = readBuiltChunkGraph(adminDir, outDir);
  rmSync(chunkGraphPath(adminDir, outDir), { force: true });
  if (!graph) throw new Error("The dashboard build wrote no chunk graph (scripts/admin-locale-build.mjs in apps/admin-v2/vite.config.ts).");
  return graph;
}

const BROTLI_QUALITY = 11;

function brotliSize(content) {
  return brotliCompressSync(content, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY } }).length;
}

/**
 * Brotli sizes cached by content hash: a chunk whose bytes did not change is not
 * compressed again at quality 11 (about 14 s for the dashboard). The key holds the
 * quality and the Node build's Brotli version, so neither can serve a stale size.
 * `size(path)` reads the file; `save()` writes the cache file, keeping the entries
 * this run used and the most recent earlier ones.
 */
export function createBrotliCache({ file, compress = brotliSize, keep = 4000, brotliVersion = process.versions.brotli } = {}) {
  let stored = {};
  try {
    const parsed = file ? JSON.parse(readFileSync(file, "utf8")) : {};
    if (parsed && typeof parsed === "object" && parsed.version === 1 && parsed.sizes) stored = parsed.sizes;
  } catch {
    stored = {};
  }
  const used = new Map();
  const stats = { hits: 0, compressed: 0 };
  return {
    stats,
    size(path) {
      const content = readFileSync(path);
      const key = `brotli@${brotliVersion}:q${BROTLI_QUALITY}:${sha256(content)}`;
      let bytes = used.get(key) ?? stored[key];
      if (Number.isInteger(bytes)) stats.hits += 1;
      else {
        bytes = compress(content);
        stats.compressed += 1;
      }
      used.set(key, bytes);
      return bytes;
    },
    save() {
      if (!file) return;
      const sizes = {};
      // slice(-0) would keep everything, so a full budget keeps no earlier entry explicitly.
      const room = Math.max(0, keep - used.size);
      const older = room === 0 ? [] : Object.keys(stored).filter((key) => !used.has(key)).slice(-room);
      for (const key of older) sizes[key] = stored[key];
      for (const [key, bytes] of used) sizes[key] = bytes;
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify({ version: 1, sizes })}\n`);
    },
  };
}

export async function runBundleCheck({ rootDir = defaultRootDir, brotliCacheFile = join(rootDir, "node_modules/.cache/scalius/admin-perf-brotli.json") } = {}) {
  const adminDir = join(rootDir, ADMIN_DIR);
  const builtDir = join(adminDir, "dist");
  const existing = readBuiltChunkGraph(adminDir, builtDir);
  const outDir = existing ? builtDir : mkdtempSync(join(tmpdir(), "scalius-admin-perf-build-"));
  try {
    const graph = existing ?? await buildAdminBundle(rootDir, outDir);
    const routesDir = join(adminDir, "src/routes");
    const parentByFile = parseRouteTree(readFileSync(join(rootDir, ADMIN_DIR, "src/routeTree.gen.ts"), "utf8"));
    const brotli = createBrotliCache({ file: brotliCacheFile });
    const cache = new Map();
    const brotliBytes = (fileName) => {
      if (!cache.has(fileName)) cache.set(fileName, brotli.size(join(outDir, fileName)));
      return cache.get(fileName);
    };
    const locales = {};
    for (const [locale, { chunks, cssFiles }] of Object.entries(graph.locales)) {
      const report = measureRoutes({ chunks, parentByFile, routesDir, brotliBytes, rootDir });
      report.css = {
        files: cssFiles.length,
        brotliBytes: cssFiles.reduce((sum, file) => sum + brotliBytes(file), 0),
        rawBytes: cssFiles.reduce((sum, file) => sum + statSync(join(outDir, file)).size, 0),
      };
      report.largestChunks = chunks
        .map((chunk) => ({ file: chunk.fileName, brotliBytes: brotliBytes(chunk.fileName) }))
        .sort((a, b) => b.brotliBytes - a.brotliBytes)
        .slice(0, 8);
      locales[locale] = report;
    }
    brotli.save();
    return {
      locales,
      brotliByFile: Object.fromEntries(cache),
      source: {
        graph: existing ? "the existing dashboard build" : "a fresh dashboard build",
        brotliCached: brotli.stats.hits,
        brotliCompressed: brotli.stats.compressed,
      },
    };
  } finally {
    if (!existing) rmSync(outDir, { recursive: true, force: true });
  }
}

/**
 * One language's baseline as the check reads it: a later language records only
 * the modules whose size differs from the first language's.
 */
export function localeBaseline(baseline, locale) {
  const entry = baseline.locales?.[locale];
  if (!entry) return undefined;
  const first = Object.values(baseline.locales)[0];
  return { ...entry, modules: { ...first.modules, ...entry.modules } };
}

/** The baseline to write: each language's, later languages' modules kept only where they differ from the first's. */
export function compactBaseline(locales) {
  const [first, ...rest] = Object.keys(locales);
  const base = locales[first]?.modules ?? {};
  return Object.fromEntries([
    [first, locales[first]],
    ...rest.map((locale) => [locale, { ...locales[locale], modules: Object.fromEntries(Object.entries(locales[locale].modules).filter(([id, bytes]) => base[id] !== bytes)) }]),
  ]);
}

export function readBaseline(rootDir) {
  const file = join(rootDir, BASELINE_FILE);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { version: 1, locales: {} };
}

export function writeBaseline(rootDir, baseline) {
  writeFileSync(join(rootDir, BASELINE_FILE), `${JSON.stringify(baseline, null, 2)}\n`);
}

/** The screens merchants live in, then the heaviest others: the report's rows. */
export function formatBundleReport(result, baseline = { locales: {} }, explain) {
  const k = (bytes) => kib(bytes).toFixed(1);
  const lines = [];
  if (result.source) {
    lines.push(`chunk graph from ${result.source.graph}; Brotli 11 sizes: ${result.source.brotliCached} cached by content hash, ${result.source.brotliCompressed} compressed`);
  }
  for (const [locale, report] of Object.entries(result.locales)) {
    const ceilings = baseline.locales?.[locale] ?? { routes: {} };
    lines.push(`${locale}: shell ${k(report.shell.brotliBytes)} KiB Brotli in ${report.shell.files} file(s) (ceiling ${ceilings.shell ?? "none"})`);
    if (report.css) lines.push(`${locale}: stylesheet ${k(report.css.brotliBytes)} KiB Brotli (ceiling ${ceilings.css ?? "none"})`);
    const hot = report.routes.filter((route) => [...HOT_ROUTES, "auth/login.tsx"].includes(route.route));
    const heaviest = report.routes.filter((route) => !hot.includes(route)).sort((a, b) => b.brotliBytes - a.brotliBytes).slice(0, 6);
    for (const route of [...hot, ...heaviest]) {
      lines.push(`${locale}: ${route.route.padEnd(44)} ${k(route.brotliBytes).padStart(6)} KiB beyond the shell in ${String(route.files).padStart(3)} file(s), ${k(route.totalBrotliBytes).padStart(6)} KiB in all (ceiling ${ceilings.routes[route.route] ?? "none"})`);
    }
    if (report.largestChunks) {
      lines.push(`${locale}: largest chunks: ${report.largestChunks.map((chunk) => `${chunk.file.split("/").at(-1)} ${k(chunk.brotliBytes)}`).join(", ")}`);
    }
    for (const route of report.routes.filter((entry) => entry.route === explain)) {
      lines.push(`${locale}: ${route.route} first-render files beyond the shell (Brotli KiB):`);
      for (const file of route.fileNames) lines.push(`  ${k(result.brotliByFile[file]).padStart(6)}  ${file.split("/").at(-1)}`);
    }
  }
  return lines;
}

// ── CLI ────────────────────────────────────────────────────────────────────

export function parseAdminPerfCheckArgs(rawArgs) {
  const options = { runtime: false, check: true, update: false, raise: [] };
  const valueOptions = new Map([
    ["--root", "rootDir"], ["--admin", "admin"], ["--cpu", "cpu"], ["--rtt", "latencyMs"],
    ["--mbps", "downloadMbps"], ["--cdp-port", "cdpPort"], ["--explorer", "explorer"],
    ["--typing-product", "typingProduct"], ["--json", "json"], ["--runs", "runs"], ["--explain", "explain"],
  ]);
  const numeric = new Set(["cpu", "latencyMs", "downloadMbps", "cdpPort", "runs"]);
  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index];
    if (arg === "-h" || arg === "--help") options.help = true;
    else if (arg === "--runtime") options.runtime = true;
    else if (arg === "--report-only") options.check = false;
    else if (arg === "--update") options.update = true;
    else if (arg === "--raise") {
      const value = rawArgs[index + 1];
      if (!value || value.startsWith("--")) throw new Error("Option --raise requires a route file, shell or css.");
      options.raise.push(value);
      options.update = true;
      index += 1;
    } else if (valueOptions.has(arg)) {
      const value = rawArgs[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`Option ${arg} requires a value.`);
      const key = valueOptions.get(arg);
      options[key] = numeric.has(key) ? Number(value) : value;
      index += 1;
    } else throw new Error(`Unknown option: ${arg}`);
  }
  if (options.admin) {
    const url = new URL(options.admin);
    if (!["localhost", "127.0.0.1"].includes(url.hostname)) {
      throw new Error("--admin must be a local dashboard (localhost): the runtime smoke never drives production.");
    }
  }
  return options;
}

const HELP = `Usage:
  node scripts/admin-perf-check.mjs [--report-only]
      Measure the dashboard build in apps/admin-v2/dist (or build one in a temp
      dir) and check each language's shell and routes against ${BASELINE_FILE}.
  node scripts/admin-perf-check.mjs --update [--raise <route file|shell|css>]...
      Rewrite the baseline: ceilings only fall to what was measured (plus
      headroom); --raise lets the named ones rise.
  node scripts/admin-perf-check.mjs --runtime --admin http://localhost:<admin port>
      [--cpu 4] [--rtt 40] [--mbps 25] [--cdp-port 9396] [--runs 3]
      [--explorer http://localhost:<api port>] [--typing-product <productId>]
      [--json <file>] [--report-only]
  node scripts/admin-perf-check.mjs --explain admin/orders/_list/index.tsx
      Also list the files one route downloads before it renders.
      Time first load, route transitions and product-editor typing in
      headless Chrome against a running local stack (signed in with the
      local dev admin); --report-only skips the runtime budgets.`;

async function main() {
  let options;
  try {
    options = parseAdminPerfCheckArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  if (options.help) {
    console.log(HELP);
    return;
  }

  if (options.runtime) {
    if (!options.admin) {
      console.error("--runtime needs --admin <local dashboard URL>.");
      process.exit(1);
    }
    const runtime = await import("./admin-perf-runtime.mjs");
    const report = await runtime.runAdminPerfRuntime(options);
    for (const line of runtime.formatRuntimeReport(report)) console.log(line);
    if (options.json) writeFileSync(options.json, `${JSON.stringify(report, null, 2)}\n`);
    const failures = options.check ? runtime.validateRuntimeReport(report) : [];
    for (const failure of failures) console.error(`FAIL ${failure}`);
    if (failures.length > 0) process.exit(1);
    return;
  }

  const rootDir = resolve(options.rootDir ?? defaultRootDir);
  const result = await runBundleCheck({ rootDir });
  let baseline = readBaseline(rootDir);
  if (options.update) {
    const unknown = options.raise.filter((key) => !["shell", "css"].includes(key) && !Object.values(result.locales).some((report) => report.routes.some((route) => route.route === key)));
    if (unknown.length > 0) {
      console.error(`--raise names no route: ${unknown.join(", ")}`);
      process.exit(1);
    }
    baseline = {
      version: 1,
      note: "Generated by node scripts/admin-perf-check.mjs --update (ceilings only fall); --raise <route> lets one rise.",
      locales: compactBaseline(Object.fromEntries(Object.entries(result.locales).map(([locale, report]) => [locale, updateBaseline(localeBaseline(baseline, locale), report, { raise: options.raise })]))),
    };
    writeBaseline(rootDir, baseline);
    console.log(`Wrote ${BASELINE_FILE}.`);
  }
  for (const line of formatBundleReport(result, baseline, options.explain)) console.log(line);
  if (options.json) writeFileSync(options.json, `${JSON.stringify(result, null, 2)}\n`);
  const failures = options.check
    ? Object.entries(result.locales).flatMap(([locale, report]) => validateBundleReport(report, localeBaseline(baseline, locale), locale))
    : [];
  for (const failure of failures) console.error(`FAIL ${failure}`);
  if (failures.length > 0) {
    console.error("A ceiling that must rise: node scripts/admin-perf-check.mjs --raise <route file|shell|css>, with the reason in the commit.");
    process.exit(1);
  }
  console.log(`Admin bundle budgets: OK (${relative(process.cwd(), join(rootDir, ADMIN_DIR)) || "."})`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
