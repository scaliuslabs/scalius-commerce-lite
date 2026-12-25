#!/usr/bin/env node
// The API Worker's upload, split into chunks. Since compatibility date
// 2026-11-17 workerd compiles a module when something first imports it
// (developers.cloudflare.com/changelog/post/2026-11-02-module-registry-default),
// so an isolate that answers one route family never compiles the others. One
// bundled file is compiled whole at every isolate start.
//
//   node scripts/split-api-bundle.mjs [--config <wrangler config>] [--outdir <dir>] [--region <cloud region>]
//
// Wrangler has no option for splitting, and bundling without Wrangler would
// have to copy its Node polyfills, aliases and defines. So Wrangler bundles as
// always, with `splitting` turned on in the esbuild call it makes
// (split-api-bundle.preload.cjs), into apps/api/dist or --outdir. For a deploy,
// `wrangler.split.gen.json` beside the config is that config uploading the
// chunks as they are (`no_bundle`), placed in --region. `pnpm dev` does not use this: it bundles
// wrangler.local.jsonc as one file.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { stripJsonc } from "./check-worker-env.mjs";

const root = resolve(import.meta.dirname, "..");
const apiDir = join(root, "apps/api");
const DIST = join(apiDir, "dist");

/** Workers from this compatibility date compile a module when something first imports it. */
export const LAZY_MODULES_DATE = "2026-11-17";

/**
 * Why `config` cannot upload the split bundle, or null. Under the older module
 * registry an isolate compiles every uploaded module at its start, so the
 * split would save nothing. The flags override the date either way.
 */
export function splitRefusal(config, path) {
  const flags = config.compatibility_flags ?? [];
  if (flags.includes("legacy_module_registry")) {
    return `${path} has the compatibility flag "legacy_module_registry", so every isolate would compile the whole API Worker at its start. Remove the flag.`;
  }
  if (flags.includes("new_module_registry") || String(config.compatibility_date ?? "") >= LAZY_MODULES_DATE) return null;
  const current = JSON.parse(stripJsonc(readFileSync(join(apiDir, "wrangler.jsonc"), "utf8"))).compatibility_date;
  return `${path} has ${config.compatibility_date ? `"compatibility_date": "${config.compatibility_date}"` : "no compatibility_date"}. Before ${LAZY_MODULES_DATE} every isolate compiles the whole API Worker at its start. Set "compatibility_date": "${current}", the date this release is tested with.`;
}

/** The generated config that uploads the split bundle of `config`. */
export function splitConfigPath(config = join(apiDir, "wrangler.jsonc")) {
  return join(dirname(resolve(apiDir, config)), "wrangler.split.gen.json");
}

/** `config` uploading the chunks in `directory` unbundled; what only bundling reads is dropped (it is already in the chunks). `region` replaces the config's placement. */
export function splitDeployConfig(config, directory, region = null) {
  const { alias: _alias, define: _define, minify: _minify, build: _build, ...deployed } = config;
  return {
    ...deployed,
    ...(region ? { placement: { region } } : {}),
    main: join(directory, "worker.js"),
    base_dir: directory,
    no_bundle: true,
    find_additional_modules: true,
    rules: [
      { type: "ESModule", globs: ["**/*.js"], fallthrough: true },
      { type: "Text", globs: ["**/*-places.json"], fallthrough: true },
    ],
  };
}

/** Bundles `config` into `outdir` as chunks, with esbuild's metafile (bundle-meta.json) beside them. */
export function splitApiBundle({ config = join(apiDir, "wrangler.jsonc"), outdir = DIST } = {}) {
  rmSync(outdir, { recursive: true, force: true });
  const preload = `--require=${JSON.stringify(join(import.meta.dirname, "split-api-bundle.preload.cjs"))}`;
  execFileSync(
    process.env.SCALIUS_PNPM_BIN ?? "pnpm",
    ["exec", "wrangler", "deploy", "--config", config, "--dry-run", "--outdir", outdir, "--metafile", join(outdir, "bundle-meta.json")],
    { cwd: apiDir, stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} ${preload}`.trim() } },
  );
  const chunks = readdirSync(outdir).filter((name) => name.endsWith(".js"));
  // esbuild names Wrangler's virtual polyfill by this checkout's absolute path.
  const metafile = join(outdir, "bundle-meta.json");
  writeFileSync(metafile, readFileSync(metafile, "utf8").replaceAll(`${root}/`, ""));
  if (chunks.length < 2) throw new Error("Wrangler wrote one file, not chunks: scripts/split-api-bundle.preload.cjs no longer reaches its esbuild call.");
  return chunks.length;
}

function main(args) {
  const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] ?? "" : undefined);
  const option = (name) => (args.includes(name) ? resolve(value(name)) : undefined);
  const config = option("--config") ?? join(apiDir, "wrangler.jsonc");
  const outdir = option("--outdir") ?? DIST;
  const chunks = splitApiBundle({ config, outdir });
  if (outdir === DIST) {
    writeFileSync(splitConfigPath(config), `${JSON.stringify(splitDeployConfig(JSON.parse(stripJsonc(readFileSync(config, "utf8"))), DIST, value("--region")), null, 2)}\n`);
  }
  console.log(`API Worker bundled as ${chunks} chunks.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
