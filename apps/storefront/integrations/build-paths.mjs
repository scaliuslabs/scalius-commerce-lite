import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Replaces the builder's checkout path(s) in `text` with nothing, so
 * `/Users/me/shop/apps/storefront/src/pages/index.astro` reads
 * `/apps/storefront/src/pages/index.astro` and `file:///Users/me/shop/` reads
 * `file:///`. A relative path that climbs to the filesystem root and back
 * down into a checkout (`../../../../Users/me/shop/node_modules/x.js`, what
 * source maps and Astro's route ids hold for a module outside the build
 * root) reads `/node_modules/x.js` too. Every occurrence maps the same way, so
 * ids that are compared with each other (a component's id and its entry in
 * `componentMetadata`) still match.
 */
export function relativizePaths(text, checkoutRoots) {
  const roots = (Array.isArray(checkoutRoots) ? checkoutRoots : [checkoutRoots])
    .map((root) => root.replace(/\/+$/u, ""))
    .flatMap((root) => [root, pathToFileURL(root).pathname])
    .filter((root, index, all) => root && all.indexOf(root) === index)
    // A root inside another one first, so the outer one cannot leave half of it.
    .sort((a, b) => b.length - a.length);
  let next = text;
  for (const root of roots) {
    // Optionally reached by `../` up to `/`; not inside a longer name (`/shop` in `/shop-old/`).
    next = next.replace(new RegExp(`(?:(?:\\.\\./)*\\.\\.)?${escapeRegExp(root)}(?![\\w.-])`, "gu"), "");
  }
  return next;
}

/**
 * Every directory the bundled modules can name as their checkout: the
 * project's checkout, its real path (Vite resolves symlinks, so a checkout
 * reached through one, like macOS /tmp, appears as /private/tmp), and the
 * checkout its dependencies are really installed in. The last differs when the
 * checkout's node_modules is a symlink into another one, as in the build
 * canary's overlay (scripts/check-build-canaries.mjs): Vite then bundles
 * workspace packages and dependencies from that other checkout's real paths.
 */
export function checkoutRootsOf(checkoutRoot) {
  const roots = [checkoutRoot, realpathSync(checkoutRoot)];
  const modules = join(checkoutRoot, "node_modules");
  if (existsSync(modules)) roots.push(dirname(realpathSync(modules)));
  return [...new Set(roots)];
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function* outputFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* outputFiles(path);
    else if (entry.isFile()) yield path;
  }
}

/**
 * Makes the server bundle independent of the machine that built it.
 *
 * Astro's compiler writes each component's absolute file path into the
 * bundle (`$$createComponent(..., "/Users/me/shop/apps/storefront/src/...")`,
 * `$$file`, the manifest's `rootDir` and `componentMetadata`) and has no
 * option for a relative id. The Worker never reads those paths (they are ids),
 * but they leaked the builder's home directory into every upload and made the
 * same commit build differently on two machines. Once the build is done this
 * rewrites the Worker's `.mjs` modules and source maps; `wrangler.json` stays
 * as it is, because Wrangler reads its absolute paths on this machine for the
 * deploy. scripts/check-dist-secrets.mjs fails any other file that still names
 * the checkout.
 */
export default function buildPaths() {
  let checkoutRoots;
  let outDir;
  return {
    name: "scalius:build-paths",
    hooks: {
      "astro:config:done": ({ config }) => {
        // apps/storefront is two levels below the checkout.
        checkoutRoots = checkoutRootsOf(resolve(fileURLToPath(config.root), "../.."));
        outDir = fileURLToPath(config.outDir);
      },
      "astro:build:done": () => {
        for (const file of outputFiles(outDir)) {
          if (!/\.(?:mjs|mjs\.map)$/u.test(basename(file))) continue;
          const text = readFileSync(file, "utf8");
          const next = relativizePaths(text, checkoutRoots);
          if (next !== text) writeFileSync(file, next);
        }
      },
    },
  };
}
