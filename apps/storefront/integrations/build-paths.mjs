import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Replaces the builder's checkout path in `text` with nothing, so
 * `/Users/me/shop/apps/storefront/src/pages/index.astro` reads
 * `/apps/storefront/src/pages/index.astro` and `file:///Users/me/shop/` reads
 * `file:///`. Every occurrence maps the same way, so ids that are compared
 * with each other (a component's id and its entry in `componentMetadata`)
 * still match.
 */
export function relativizePaths(text, checkoutRoot) {
  const plain = checkoutRoot.replace(/\/+$/u, "");
  const encoded = pathToFileURL(plain).pathname;
  // Not inside a longer name (`/shop` in `/shop-old/`).
  let next = text.replace(new RegExp(`${escapeRegExp(plain)}(?![\\w.-])`, "gu"), "");
  if (encoded !== plain) next = next.replace(new RegExp(`${escapeRegExp(encoded)}(?![\\w.-])`, "gu"), "");
  return next;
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
  let checkoutRoot;
  let outDir;
  return {
    name: "scalius:build-paths",
    hooks: {
      "astro:config:done": ({ config }) => {
        // apps/storefront is two levels below the checkout.
        checkoutRoot = resolve(fileURLToPath(config.root), "../..");
        outDir = fileURLToPath(config.outDir);
      },
      "astro:build:done": () => {
        for (const file of outputFiles(outDir)) {
          if (!/\.(?:mjs|mjs\.map)$/u.test(basename(file))) continue;
          const text = readFileSync(file, "utf8");
          const next = relativizePaths(text, checkoutRoot);
          if (next !== text) writeFileSync(file, next);
        }
      },
    },
  };
}
