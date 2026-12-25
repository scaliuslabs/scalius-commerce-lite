#!/usr/bin/env node
// The built Workers must START. A constant exported from the API entry module
// made the deployed Worker fail to boot with every test green (a07e242e7e):
// workerd refuses an entry module that exports anything but handlers and
// classes, and no test imported the bundle the way the platform loads it.
// This gate loads the bundle a deploy uploads (its exact modules) in Miniflare
// (workerd) with production's compatibility date, flags and bindings from the
// Wrangler config, requests health and one storefront read, and fails on a
// boot error, a wrong answer, or a start-up over the isolate budget. A Worker
// uploaded as chunks also has every chunk imported once: workerd evaluates a
// module outside any request, so a chunk that draws random values, sets a
// timer or fetches in its top level fails only when a route first needs it.
//
//   pnpm check:worker-boot                    builds each Worker's bundle itself (dry run)
//   pnpm check:worker-boot --bundles <dir>    reuses <dir>/api and <dir>/storefront where they
//                                             exist: `node scripts/deploy.mjs --only api --dry-run`
//                                             with SCALIUS_DEPLOY_BUNDLES_DIR=<dir> leaves them there
//   pnpm check:worker-boot --only api         one Worker
//
// Needs the apps built (the dashboard for the API's assets, the Storefront for
// dist/server): it runs after `pnpm build`. Nothing here deploys or uploads.
//
// The budget: Cloudflare limits a Worker's global scope to 1 s at startup on
// every capacity (check-api-bundle.mjs only budgets the size, a proxy). workerd
// evaluates the script when the runtime starts, before any request, and
// Date.now() stands still while it runs, so the script's cost cannot be timed
// from inside: it is the runtime's start-up with the bundle less the same
// runtime's start-up with an empty Worker (same bindings and assets), best of
// BOOT_ATTEMPTS pairs, since a loaded machine only ever adds time. The cold
// first request (lazy route graphs, the first D1 call) is reported, not
// budgeted. D1 is an empty in-memory database and every secret is a
// throwaway, so a probe proves the Worker starts and answers, not that a
// store works (the suites do that).

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import { basename, extname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { splitApiBundle } from "./split-api-bundle.mjs";

const root = resolve(import.meta.dirname, "..");

/** Cloudflare's startup limit for a Worker's global scope (developers.cloudflare.com/workers/platform/limits). */
export const STARTUP_BUDGET_MS = 1000;
/** Pairs (empty Worker, the bundle) tried before a startup over budget fails the gate. */
export const BOOT_ATTEMPTS = 3;
const EMPTY_WORKER = 'export default { fetch: () => new Response("empty") };';

/** Throwaway values: the Workers need their secrets to exist, never to be real. */
const GATE_BINDINGS = {
  SCALIUS_SECRET: "worker-boot-gate-secret-not-a-real-store-secret-0123456789",
  CREDENTIAL_ENCRYPTION_KEY: Buffer.from("0123456789abcdef0123456789abcdef").toString("base64"),
};

/**
 * Each Worker: where its Wrangler config lives, how its bundle is made, and the
 * requests that prove it started. `answer`: "ok" is a 200; "page" is the
 * Worker's own HTML page whatever its status (the Storefront's page read
 * calls a backend that is a stub here, and answers its own 503 page).
 */
export const WORKERS = {
  api: {
    label: "API Worker",
    config: "apps/api/wrangler.jsonc",
    split: true,
    needs: [["apps/admin-v2/dist", "the dashboard build (pnpm build)"]],
    probes: [{ path: "/api/v1/health", answer: "ok" }],
  },
  storefront: {
    label: "Storefront Worker",
    config: "apps/storefront/dist/server/wrangler.json",
    cwd: "apps/storefront",
    buildArgs: ["--config", "dist/server/wrangler.json"],
    needs: [["apps/storefront/dist/server/wrangler.json", "the Storefront build (pnpm build)"]],
    probes: [{ path: "/health", answer: "ok" }, { path: "/", answer: "page" }],
  },
};

export function parseArgs(argv) {
  const options = { only: Object.keys(WORKERS), bundles: null, budgetMs: STARTUP_BUDGET_MS };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[(index += 1)];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === "--only") {
      options.only = value().split(",").map((name) => name.trim()).filter(Boolean);
      for (const name of options.only) if (!WORKERS[name]) throw new Error(`No Worker "${name}". Workers: ${Object.keys(WORKERS).join(", ")}`);
    } else if (arg === "--bundles") options.bundles = resolve(value());
    else if (arg === "--budget-ms") {
      options.budgetMs = Number(value());
      if (!Number.isFinite(options.budgetMs) || options.budgetMs <= 0) throw new Error("--budget-ms needs a positive number");
    } else throw new Error(`Unknown option ${arg}. See the header of scripts/check-worker-boot.mjs.`);
  }
  return options;
}

/**
 * The modules of a Wrangler `--outdir` build as Miniflare takes them, the entry first:
 * JavaScript is ESModule or CommonJS, WebAssembly and `.bin` are compiled or data, the
 * rest (the generated *.txt, the places dataset) are Text, as the deploy's rules make them.
 * Source maps, the README and the esbuild metafile are not uploaded.
 */
export function workerModules(directory, mainStem) {
  const files = readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath ?? entry.path, entry.name))
    .filter((path) => !/\.map$/.test(path) && basename(path) !== "README.md" && basename(path) !== "bundle-meta.json");
  const main = files.find((path) => /^\.?m?js$/.test(extname(path)) && basename(path, extname(path)) === mainStem && resolve(path, "..") === resolve(directory));
  if (!main) throw new Error(`The bundle in ${directory} has no ${mainStem}.js or ${mainStem}.mjs entry module.`);
  const typeOf = (path) => {
    const extension = extname(path);
    if (extension === ".js" || extension === ".mjs") return "ESModule";
    if (extension === ".cjs") return "CommonJS";
    if (extension === ".wasm") return "CompiledWasm";
    if (extension === ".bin") return "Data";
    return "Text";
  };
  return [main, ...files.filter((path) => path !== main)].map((path) => ({ type: typeOf(path), path }));
}

/** The bundle's start-up less an empty Worker's, per pair; the least counts. */
export function judgeStartup(netMs, budgetMs = STARTUP_BUDGET_MS) {
  const best = Math.min(...netMs);
  return { ok: best <= budgetMs, best, headroom: budgetMs - best };
}

/** Whether a response proves the Worker answered as itself: null when it did, else why not. */
export function probeProblem(probe, status, contentType) {
  if (probe.answer === "ok") return status === 200 ? null : `answered ${status}, expected 200`;
  if (probe.answer === "page") return /^text\/html\b/i.test(contentType ?? "") ? null : `answered ${status} ${contentType ?? "without a content type"}, expected the Worker's own HTML page`;
  throw new Error(`Unknown probe answer "${probe.answer}"`);
}

function loadModules() {
  const require = createRequire(join(root, "apps/api/package.json"));
  return { require, miniflare: require("miniflare"), wranglerPath: require.resolve("wrangler") };
}

/** Milliseconds from constructing the runtime to ready. */
async function timedReady(Miniflare, convertV4MiniflareOptions, options) {
  let mf;
  const started = performance.now();
  try {
    mf = new Miniflare(convertV4MiniflareOptions(options));
    await mf.ready;
    return { mf, ms: Math.round(performance.now() - started) };
  } catch (error) {
    await mf?.dispose().catch(() => undefined);
    throw error;
  }
}

/** True when the one-minute load average is above the CPU count (or SCALIUS_WORKER_BOOT_BUSY=1). */
export function hostBusy(load = loadavg()[0], cpus = availableParallelism(), forced = process.env.SCALIUS_WORKER_BOOT_BUSY) {
  if (forced === "1") return true;
  if (forced === "0") return false;
  return load > cpus;
}

/**
 * Starts the Worker in workerd and sends each probe in order. Resolves `{ ok, problems, startupMs,
 * firstRequestMs }` (per pair of runtimes: the bundle's net start-up, and its cold first request,
 * the first probe). `workerOptions` is a Miniflare (v4 shaped) Worker: modules, bindings, flags.
 */
export async function bootWorker({ workerOptions, probes, budgetMs = STARTUP_BUDGET_MS, attempts = BOOT_ATTEMPTS, busy = hostBusy(), miniflare = loadModules().miniflare }) {
  const { Miniflare, Log, LogLevel, convertV4MiniflareOptions } = miniflare;
  const problems = [];
  const startupMs = [];
  const firstRequestMs = [];
  // The comparison keeps the data modules (Text, Data, Wasm: loaded, never evaluated) and drops every script.
  const data = workerOptions.modules.filter((module) => module.type !== "ESModule" && module.type !== "CommonJS");
  const empty = { ...workerOptions, modules: [{ type: "ESModule", path: join(workerOptions.modulesRoot ?? ".", "empty-entry.js"), contents: EMPTY_WORKER }, ...data], durableObjects: {} };
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const logged = [];
    class CapturingLog extends Log {
      logWithLevel(level, message) {
        if (level <= LogLevel.ERROR) logged.push(String(message).slice(0, 600));
      }
    }
    const fail = (reason) => problems.push(logged.length > 0 ? `${reason}\n    workerd logged: ${logged.join("\n    ")}` : reason);
    let baseline;
    try {
      const idle = await timedReady(Miniflare, convertV4MiniflareOptions, { ...empty, log: new CapturingLog() });
      baseline = idle.ms;
      await idle.mf.dispose();
    } catch (error) {
      fail(`the empty comparison Worker did not start: ${String(error instanceof Error ? error.message : error).split("\n")[0]}`);
      return { ok: false, problems, startupMs, firstRequestMs };
    }
    let mf;
    try {
      const started = await timedReady(Miniflare, convertV4MiniflareOptions, { ...workerOptions, log: new CapturingLog() });
      mf = started.mf;
      startupMs.push(Math.max(0, started.ms - baseline));
      for (const [index, probe] of probes.entries()) {
        const sent = performance.now();
        const response = await mf.dispatchFetch(`http://localhost${probe.path}`);
        const elapsed = performance.now() - sent;
        await response.arrayBuffer();
        if (index === 0) firstRequestMs.push(Math.round(elapsed));
        const problem = probeProblem(probe, response.status, response.headers.get("content-type"));
        if (problem) {
          fail(`GET ${probe.path} ${problem}`);
          return { ok: false, problems, startupMs, firstRequestMs };
        }
      }
    } catch (error) {
      fail(`did not start: ${error instanceof Error ? error.message.split("\n").slice(0, 6).join("\n    ") : String(error)}`);
      return { ok: false, problems, startupMs, firstRequestMs };
    } finally {
      // A Worker that never started rejects its own disposal with the same error.
      await mf?.dispose().catch(() => undefined);
    }
    if (judgeStartup(startupMs, budgetMs).ok) break;
  }
  const startup = judgeStartup(startupMs, budgetMs);
  const warnings = [];
  if (!startup.ok) {
    const slow = `its global scope took ${startupMs.join(" ms, ")} ms to start over ${startupMs.length} attempt(s) (net of an empty Worker); the platform's startup limit is ${budgetMs} ms. Move work out of the global scope: dynamic-import route graphs, ship data as a Text module.`;
    // A busy host cannot time a start-up: other processes' work lands in the measurement. A Worker that
    // fails to boot still fails everywhere; only the timing becomes a warning when the host is loaded.
    if (busy) warnings.push(`${slow} (not judged: the host's load average is above its CPU count)`);
    else problems.push(slow);
  }
  return { ok: problems.length === 0, problems, warnings, startupMs, firstRequestMs };
}

/** The Worker's JavaScript modules that fail to load, each imported once from a running request: `name: reason`. */
export async function brokenModules({ workerOptions, miniflare = loadModules().miniflare }) {
  const { Miniflare, Log, LogLevel, convertV4MiniflareOptions } = miniflare;
  const directory = workerOptions.modulesRoot;
  const [, ...rest] = workerOptions.modules;
  const names = rest.filter((module) => module.type === "ESModule").map((module) => relative(directory, module.path));
  const contents = `const names = ${JSON.stringify(names)};
export default { async fetch() {
  const broken = [];
  for (const name of names) await import("./" + name).catch((error) => broken.push(name + ": " + (error?.message ?? error)));
  return Response.json(broken);
} };`;
  const mf = new Miniflare(convertV4MiniflareOptions({
    ...workerOptions,
    modules: [{ type: "ESModule", path: join(directory, "import-every-module.js"), contents }, ...rest],
    durableObjects: {},
    log: new Log(LogLevel.NONE),
  }));
  try {
    return await (await mf.dispatchFetch("http://localhost/")).json();
  } finally {
    await mf.dispose().catch(() => undefined);
  }
}

/** The bundle a deploy would upload, uploading nothing. */
function bundle(worker, outdir) {
  if (worker.split) return void splitApiBundle({ outdir });
  execFileSync(process.env.SCALIUS_PNPM_BIN ?? "pnpm", ["exec", "wrangler", "deploy", ...worker.buildArgs, "--dry-run", "--outdir", outdir], {
    cwd: join(root, worker.cwd),
    stdio: ["ignore", "ignore", "inherit"],
  });
}

async function check(name, worker, options, scratch) {
  for (const [path, what] of worker.needs) {
    if (!existsSync(join(root, path))) throw new Error(`${path} is missing: this gate needs ${what}.`);
  }
  let directory = options.bundles ? join(options.bundles, name) : null;
  if (directory && !statSync(directory, { throwIfNoEntry: false })?.isDirectory()) directory = null;
  if (!directory) {
    directory = join(scratch, name);
    bundle(worker, directory);
  }
  const { miniflare, wranglerPath } = loadModules();
  const wrangler = await import(pathToFileURL(wranglerPath).href);
  // Production's flags, bindings and assets from the config (no .dev.vars: the env file named here does not exist).
  const { modulesRules: _rules, ...configured } = wrangler.unstable_getMiniflareWorkerOptions(join(root, worker.config), undefined, { envFiles: [join(scratch, "none.env")] }).workerOptions;
  const main = wrangler.unstable_readConfig({ config: join(root, worker.config) }).main ?? "";
  const mainStem = basename(main, extname(main));
  const workerOptions = {
    ...configured,
    name: name,
    bindings: GATE_BINDINGS,
    modules: workerModules(directory, mainStem),
    modulesRoot: directory,
    // The Storefront's backend: its own answers are the subject here, not the API's.
    ...(configured.serviceBindings && Object.keys(configured.serviceBindings).length > 0
      ? { serviceBindings: Object.fromEntries(Object.keys(configured.serviceBindings).map((binding) => [binding, () => new Response("backend stub", { status: 503 })])) }
      : {}),
  };
  const result = await bootWorker({ workerOptions, probes: worker.probes, budgetMs: options.budgetMs, miniflare });
  if (result.ok && worker.split) {
    const broken = await brokenModules({ workerOptions, miniflare });
    if (broken.length > 0) Object.assign(result, { ok: false, problems: broken.map((problem) => `a chunk does not load: ${problem}`) });
  }
  const timing = `startup ${result.startupMs.join("/")} ms net of an empty Worker (limit ${options.budgetMs} ms), cold first request ${result.firstRequestMs.join("/")} ms`;
  for (const warning of result.warnings ?? []) console.warn(`! ${worker.label}: ${warning}`);
  if (result.ok) console.log(`✓ ${worker.label} starts and answers ${worker.probes.map((probe) => probe.path).join(", ")}: ${timing}.`);
  else console.error(`✗ ${worker.label}: ${result.problems.join("\n  ")}\n  (${timing})`);
  return result.ok;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const scratch = mkdtempSync(join(tmpdir(), "scalius-worker-boot-"));
  let ok = true;
  try {
    for (const name of options.only) ok = (await check(name, WORKERS[name], options, scratch)) && ok;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(`✗ ${error.message}`);
      process.exit(2);
    },
  );
}
