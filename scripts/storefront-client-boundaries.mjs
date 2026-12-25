// A buyer page's scripts never load the storefront Worker's own code: the gateway (worker.ts), the
// middleware and what they import directly, and the page cache's rules. The client build drops what it can
// prove unused, so a leak shows only as a few hundred bytes on every first load, on the page ads lead to.
//
// The list keeps itself: a module worker.ts or middleware.ts starts to import joins it. Every import that
// runs is followed, now or later (type imports are erased). Takes a Map of path -> source text, so tests can
// feed small trees.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { posix, resolve } from "node:path";
import { importsOf } from "./core-boundaries.mjs";

const root = resolve(import.meta.dirname, "..");
const SRC = "apps/storefront/src";
const SHARED = "packages/shared/src";
const WORKER_ENTRIES = [`${SRC}/worker.ts`, `${SRC}/middleware.ts`];
/** Worker code the entries reach only through another module. */
const ALSO_WORKER = [`${SRC}/lib/cache-policy.ts`];

/** What the Worker and page scripts share on purpose: why each may load in a browser. */
const SHARED_WITH_BROWSER = new Set([
  `${SRC}/lib/api/runtime.ts`, // its getters answer undefined in the browser
  `${SRC}/lib/render-presence.ts`, // the one function the runtime reads
  `${SRC}/lib/media-url.ts`, // image addresses, built in both places
  `${SRC}/config/build-id.ts`, // one generated constant (there only after a build): which build a page is
]);
/** The theme editor's canvas: the merchant's page, never a buyer's. */
const EDITOR_PAGES = /^apps\/storefront\/src\/pages\/theme-preview(?:\/|\.astro$)/u;
/** A script Astro bundles: not inline, not JSON. */
const BUNDLED_SCRIPT = /<script(?![^>]*(?:is:inline|\btype=))[^>]*>([\s\S]*?)<\/script>/gu;

function readSources() {
  const files = new Map();
  for (const [dir, wanted] of [[SRC, /\.(?:tsx?|astro)$/u], [SHARED, /\.tsx?$/u]]) {
    for (const entry of readdirSync(resolve(root, dir), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !wanted.test(entry.name) || /\.test\.tsx?$/u.test(entry.name)) continue;
      const path = resolve(entry.parentPath, entry.name).slice(root.length + 1);
      files.set(path, readFileSync(resolve(root, path), "utf8"));
    }
  }
  return files;
}

/** Each page script's path to a Worker module, as the chain of imports that brings it. */
export function storefrontClientViolations(files) {
  const imported = (from, text) => importsOf(from, text).flatMap(({ spec, typeOnly }) => {
    if (typeOnly) return [];
    const base = spec.startsWith("@/") ? `${SRC}/${spec.slice(2)}`
      : spec.startsWith("@scalius/shared/") ? `${SHARED}/${spec.slice("@scalius/shared/".length)}`
        : spec.startsWith(".") ? posix.join(posix.dirname(from), spec) : null;
    const file = base && ["", ".ts", ".tsx", "/index.ts"].map((ending) => base + ending).find((path) => files.has(path) && !path.endsWith(".astro"));
    return file ? [file] : [];
  });
  const worker = new Set([...WORKER_ENTRIES, ...ALSO_WORKER, ...WORKER_ENTRIES.filter((entry) => files.has(entry)).flatMap((entry) => imported(entry, files.get(entry)))]
    .filter((path) => path.startsWith(`${SRC}/`) && !SHARED_WITH_BROWSER.has(path)));

  const from = new Map();
  const waiting = [];
  const reach = (importer, text) => {
    for (const path of imported(importer, text)) {
      if (from.has(path)) continue;
      from.set(path, importer);
      waiting.push(path);
    }
  };
  for (const [path, text] of files) {
    if (!path.endsWith(".astro") || EDITOR_PAGES.test(path)) continue;
    for (const [, script] of text.matchAll(BUNDLED_SCRIPT)) reach(path, script);
  }
  const violations = [];
  for (let path = waiting.shift(); path; path = waiting.shift()) {
    if (worker.has(path)) {
      const chain = [path];
      while (from.has(chain[0])) chain.unshift(from.get(chain[0]));
      violations.push(chain.join(" -> "));
      continue;
    }
    reach(path, files.get(path));
  }
  return violations;
}

export function collectStorefrontClientViolations() {
  // The public export ships the storefront; a checkout without it has nothing to check.
  return existsSync(resolve(root, SRC)) ? storefrontClientViolations(readSources()) : [];
}
