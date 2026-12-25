#!/usr/bin/env node
/**
 * deploy.mjs — Full deploy pipeline for Cloudflare Workers
 *
 * Usage:
 *   node scripts/deploy.mjs                  # read-only plan: account, Workers, pending migrations,
 *     serving versions, the commit and whether the tree is dirty; changes nothing
 *   node scripts/deploy.mjs --yes            # full deploy (build + migrate + deploy both workers)
 *   node scripts/deploy.mjs --capacity standard --api-url https://api.example.com --account <id> --yes # the production deploy
 *   --account <id> (or CLOUDFLARE_ACCOUNT_ID): the Cloudflare account to deploy to. Without one the
 *     deploy uses the only account the credentials reach and refuses when they reach more than one;
 *     never Wrangler's cached choice. Every Wrangler command it runs gets CLOUDFLARE_ACCOUNT_ID.
 *   node scripts/deploy.mjs --only api --yes # typecheck + build dashboard SPA and API, migrate D1, deploy API
 *   node scripts/deploy.mjs --only storefront --yes # typecheck + build/deploy storefront
 *   node scripts/deploy.mjs --database-provider postgres --database-target-host db.example.com
 *     --api-url https://api.example.com # check the external schema, then deploy and verify its provider
 *   node scripts/deploy.mjs --only api --dry-run # typecheck + build + dist checks only
 *   node scripts/deploy.mjs --only api --dry-run --skip-verified # CI: the same job already ran the
 *     typecheck, the dist scan and the canary builds; only a dry run may skip them
 *   SCALIUS_DEPLOY_BUNDLES_DIR=<dir> node scripts/deploy.mjs --only api --dry-run # keeps the bundle in
 *     <dir>/api for `pnpm check:worker-boot --bundles <dir>`
 *   node scripts/deploy.mjs --capacity standard  # a host that allows more than the smallest (docs/HOSTING.md): its CPU
 *     limit, larger limits (packages/shared/src/capacity.ts) and live installs; also SCALIUS_CAPACITY=standard. The default is small
 *   node scripts/deploy.mjs --capacity standard --no-live-installs # apps arrive only by a deploy
 *   node scripts/deploy.mjs --lower-capacity               # a store above small becomes small; refused without it
 *   --api-region <aws:eu-central-1>: the cloud region the API runs in. Without it, the one beside the store's
 *     database, or Cloudflare's choice where the database does not say (scripts/api-region.mjs)
 *   node scripts/deploy.mjs --only api --wrangler-config path/to/wrangler.jsonc
 *     --health-only # isolated custom config: verify deployment + /health, not production bindings
 *   node scripts/deploy.mjs --migrate-only --yes # apply remote D1 migrations (pre-flight and recovery point, no freeze)
 *   node scripts/deploy.mjs --migrate-only --local  # apply local D1 migrations only
 *   node scripts/deploy.mjs --check-upgrade  # read-only: the D1 upgrade pre-flight against the live store, then stop
 *   node scripts/deploy.mjs --rollback --api-url <origin> --yes  # a failed upgrade that left the store frozen: restore the
 *     # database to its bookmark, roll the API Worker back, clear the freeze, see the store serve (without --yes: only print it)
 *   node scripts/deploy.mjs --help           # this text; an unknown flag refuses instead of deploying
 *
 * Anything that changes Cloudflare (a deploy, a remote migration) needs
 * --yes; without it the script prints the plan and exits 0. It refuses a tree
 * with uncommitted or untracked changes unless --allow-dirty. Every uploaded
 * Worker version carries --tag <commit> (`-dirty` appended for a dirty tree)
 * and --message <git describe --always --dirty> (scripts/deploy-source.mjs),
 * a D1 receipt records the same, and `pnpm release:check` compares the live
 * tag with the commit it expects. The release of a freeze makes the version
 * left serving from the deployed one with the same tag.
 *
 * A remote D1 API deploy is a guarded upgrade (scripts/deploy-upgrade.mjs):
 * a read-only pre-flight first (the API's /meta, both migration ledgers, the
 * freeze state as the API answers it; it refuses a diverged or newer
 * database), then, when migrations are pending on a store with data and
 * --api-url is given: DATABASE_MIGRATION_FREEZE on the API Worker, watched
 * until the API refuses requests for a minute, a D1 Time Travel bookmark and a
 * receipt in ~/.scalius/deploy-receipts/ (SCALIUS_DEPLOY_RECEIPTS), the
 * migrations (once), the API deploy and its verification, and the release,
 * watched until the API serves. A failure after the schema changed leaves the
 * store frozen: deploy again to finish it, or `--rollback`. `--resume-frozen`
 * acknowledges a freeze a failed deploy on another machine left.
 *
 * The database name is read from apps/api/wrangler.jsonc (API worker owns D1);
 * with --local, from apps/api/wrangler.local.jsonc, the config the dev stack uses.
 */

import { execSync } from "child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { delimiter, dirname, join, resolve } from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { getArgValue, resolvePnpmExecutable, shellQuote } from "./dev-local-utils.mjs";
import { readLockfile } from "./plugin-build.mjs";
import { apiWranglerConfig } from "./plugins.mjs";
import { apiRegion } from "./api-region.mjs";
import { capacityDrop, customHost, isCommittedHost, renamedOption, resolveHost, servingCpuMs, withHost } from "./capacity.mjs";
import { splitConfigPath, splitRefusal } from "./split-api-bundle.mjs";
import { readHiddenLine } from "./hidden-line.mjs";
import { checkPrivateMediaRefused } from "./private-media-check.mjs";
import { readinessChecksOf, readinessHeaders, readinessOperatorToken, readinessSummary } from "./readiness-operator.mjs";
import { describeDeploySource, readDeploySource, versionAnnotationArgs } from "./deploy-source.mjs";
import {
  FREEZE_SECRET,
  GuardedUpgradeError,
  awaitObservedFreeze,
  awaitObservedRelease,
  createReceipt,
  decideRollback,
  decideUpgrade,
  decideWorkerVersions,
  describeUpgradeDecision,
  latestReceipt,
  parseD1ExecuteRows,
  readFreezeState,
  readMeta,
  readRemoteLedgers,
  readSeenServing,
  recordSeenServing,
  releaseCommand,
  readTreeMigrations,
  releaseFreezeTagged,
  receiptPath,
  wranglerCommand,
  receiptsDirectory,
  rollbackCommands,
  runGuardedUpgrade,
  runRollback,
  writeReceipt,
} from "./deploy-upgrade.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");
const apiDir = resolve(root, "apps", "api");
const DEPLOY_FLAGS = new Set([
  "--migrate-only", "--local", "--dry-run", "--skip-verified", "--health-only", "--no-live-installs", "--lower-capacity",
  "--resume-frozen", "--check-upgrade", "--rollback", "--yes", "--allow-dirty", "--help", "-h",
]);
const DEPLOY_VALUE_FLAGS = new Set([
  "--only", "--wrangler-config", "--database-target-host", "--database-provider", "--storefront-url", "--api-url", "--capacity", "--host",
  "--account", "--api-region",
]);

/**
 * The script's one argument parser. A deploy is the default action, so every
 * spelling it accepts is honoured and every other is refused: `--only=api`
 * and `--only api` are the same; `--hlep`, `--dry-run=1` or a flag given twice
 * (`--only api --only storefront`) refuse rather than deploy. `args` is the canonical form every later read uses (each value flag
 * followed by its value; pnpm's `--` separator dropped).
 */
export function parseDeployArgs(inputArgs) {
  const parsed = [];
  const errors = [];
  const seen = new Set();
  for (let index = 0; index < inputArgs.length; index += 1) {
    const arg = inputArgs[index];
    if (arg === "--") continue;
    const equals = arg.indexOf("=");
    const name = arg.startsWith("--") && equals !== -1 ? arg.slice(0, equals) : arg;
    if ((DEPLOY_VALUE_FLAGS.has(name) || DEPLOY_FLAGS.has(name)) && seen.has(name)) {
      errors.push(`${name} given more than once`);
      if (DEPLOY_VALUE_FLAGS.has(name) && name === arg) index += 1;
      continue;
    }
    seen.add(name);
    if (DEPLOY_VALUE_FLAGS.has(name)) {
      const value = equals !== -1 && name !== arg ? arg.slice(equals + 1) : inputArgs[++index];
      if (value === undefined || value === "" || (name === arg && value.startsWith("--"))) {
        errors.push(`${name} needs a value`);
        continue;
      }
      parsed.push(name, value);
    } else if (DEPLOY_FLAGS.has(name)) {
      if (name !== arg) errors.push(`${name} takes no value (got ${arg})`);
      else parsed.push(arg);
    } else {
      const renamed = renamedOption([arg]);
      errors.push(renamed ?? `unknown argument ${arg}`);
      // Its value is part of the same mistake.
      if (renamed && name === arg && inputArgs[index + 1]?.startsWith("--") === false) index += 1;
    }
  }
  return { args: parsed, errors };
}

const parsedArgs = parseDeployArgs(process.argv.slice(2));
const args = parsedArgs.args;

/** The usage text: this file's header comment. */
export function deployUsage() {
  return readFileSync(fileURLToPath(import.meta.url), "utf8")
    .split("\n")
    .slice(2)
    .filter((line, index, lines) => lines.slice(0, index + 1).every((previous) => !previous.startsWith(" */")))
    .map((line) => line.replace(/^ \*\/?\s?/, ""))
    .join("\n")
    .trim();
}

const migrateOnly = args.includes("--migrate-only");
const local = args.includes("--local");
const dryRun = args.includes("--dry-run");
const skipVerified = args.includes("--skip-verified");
const healthOnly = args.includes("--health-only");
const wranglerConfigArgIndex = args.indexOf("--wrangler-config");
const customWranglerConfigPath = wranglerConfigArgIndex === -1
  ? null
  : resolve(root, args[wranglerConfigArgIndex + 1] || "");
const databaseTargetHostArgIndex = args.indexOf("--database-target-host");
const databaseTargetHost = databaseTargetHostArgIndex === -1
  ? null
  : args[databaseTargetHostArgIndex + 1] || null;
const localPersistPath = process.env.SCALIUS_WRANGLER_STATE || "../../.wrangler/state";
const storefrontWranglerConfigPath = resolve(root, "apps", "storefront", "wrangler.jsonc");
const PLATFORM_CONFIG_PATH = "/api/v1/platform";
const PLATFORM_CONFIG_TIMEOUT_MS = 10_000;
const API_URL_HINT = "pass --api-url https://api.example.com (or set SCALIUS_API_URL)";
const STOREFRONT_URL_HINT = "pass --storefront-url https://shop.example.com (or set SCALIUS_STOREFRONT_URL)";
const deployTargets = ["api", "storefront"];
// The API Worker deploys apps/admin-v2/dist as its static assets.
const appDirsByTarget = {
  api: ["apps/admin-v2", "apps/api"],
  storefront: ["apps/storefront"],
};
export const storefrontStaticPostDeployWarmPaths = [
  "/robots.txt",
  "/sitemap.xml",
  "/sitemap-static.xml",
  "/sitemap-products.xml",
  "/sitemap-categories.xml",
  "/sitemap-brands.xml",
  "/sitemap-collections.xml",
  "/sitemap-pages.xml",
  "/sitemap-articles.xml",
  "/api/product-feed.xml",
  "/api/facebook-feed.xml",
  "/",
  "/search",
];
const STOREFRONT_DYNAMIC_WARM_LIMIT = 4;
const STOREFRONT_DYNAMIC_WARM_TIMEOUT_MS = 8_000;
const STOREFRONT_WARM_CONCURRENCY = 4;
// Custom-domain routing can trail a 100%-reported Worker deployment briefly.
// Bound verification at 90 seconds; /health is no-store, so an old health build
// is route propagation evidence rather than a cache-purge instruction. A live
// release rehearsal observed a healthy custom-domain update just after the old
// 30-second bound while Wrangler already reported the new version at 100%.
const STOREFRONT_WARM_MAX_ATTEMPTS = 60;
const STOREFRONT_WARM_RETRY_DELAY_MS = 1_500;
const API_READYZ_SAMPLE_COUNT = 4;
const API_READYZ_SAMPLE_DELAY_MS = 1_000;
const API_READYZ_TIMEOUT_MS = 10_000;
// After a migration D1 read replicas can serve the previous schema ledger for a
// short window, so /readyz reports d1:error although the deploy is healthy.
// Wait for stable readiness, bounded, before judging.
const API_READYZ_SETTLE_MAX_MS = 180_000;
const API_READYZ_SETTLE_DELAY_MS = 10_000;
const API_READYZ_SETTLE_STABLE_COUNT = 3;
const pnpmExecutable = resolvePnpmExecutable();
process.env.SCALIUS_PNPM_BIN = pnpmExecutable;
process.env.PATH = `${dirname(pnpmExecutable)}${delimiter}${process.env.PATH || ""}`;
const pnpm = shellQuote(pnpmExecutable);

// Suppress punycode deprecation warnings which corrupt Wrangler's STDOUT API payloads on Node >= 21
process.env.NODE_OPTIONS = (process.env.NODE_OPTIONS || "") + " --no-warnings=DEP0040";

export function parseJsoncText(raw) {
  let stripped = "";
  let inString = false;
  let escaped = false;

  for (let index = 0; index < raw.length; index += 1) {
    const character = raw[index];
    const next = raw[index + 1];

    if (inString) {
      stripped += character;
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }

    if (character === '"') {
      inString = true;
      stripped += character;
      continue;
    }
    if (character === "/" && next === "/") {
      index += 2;
      while (index < raw.length && raw[index] !== "\n") index += 1;
      if (raw[index] === "\n") stripped += "\n";
      continue;
    }
    if (character === "/" && next === "*") {
      index += 2;
      while (index < raw.length) {
        if (raw[index] === "\n") stripped += "\n";
        if (raw[index] === "*" && raw[index + 1] === "/") {
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }
    stripped += character;
  }

  return JSON.parse(stripped);
}

function readJsoncFile(path) {
  return parseJsoncText(readFileSync(path, "utf8"));
}

// ── Read wrangler.jsonc from apps/api/ (strip // comments so JSON.parse works)
function readWranglerConfig(path = resolve(apiDir, "wrangler.jsonc")) {
  return readJsoncFile(path);
}

// ── Run a shell command, streaming output, throwing on failure
function run(cmd, label, cwd = root) {
  console.log(`\n▶ ${label}`);
  console.log(`  $ ${cmd}\n`);
  execSync(cmd, { cwd, stdio: "inherit" });
}

function runJson(cmd, label, cwd = root) {
  console.log(`\n▶ ${label}`);
  console.log(`  $ ${cmd}\n`);
  const output = execSync(cmd, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  return JSON.parse(output);
}

// ── Run a read-only shell command and return its stdout (still echoed)
function runCapture(cmd, label, cwd = root) {
  console.log(`\n▶ ${label}`);
  console.log(`  $ ${cmd}\n`);
  const output = execSync(cmd, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  process.stdout.write(output);
  return output;
}

// Wrangler prints this exact line when `migrations list|apply` has nothing to do.
export function d1MigrationsPending(listOutput) {
  return !listOutput.includes("No migrations to apply");
}

// ── Run a shell command with retries for transient Cloudflare API errors
function runWithRetry(cmd, label, cwd = root, maxRetries = 3) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      run(cmd, attempt > 1 ? `${label} (attempt ${attempt}/${maxRetries})` : label, cwd);
      return;
    } catch (err) {
      if (attempt === maxRetries) {
        throw err;
      }
      const delaySec = attempt * 5;
      console.log(`\n⚠ ${label} failed (attempt ${attempt}/${maxRetries}). Retrying in ${delaySec}s...`);
      execSync(`sleep ${delaySec}`);
    }
  }
}

function validateOnlyTarget() {
  const result = parseOnlyTarget(args);
  if (result.ok) return result.target;

  console.error(result.message);
  process.exit(1);
}

export function parseOnlyTarget(inputArgs, targets = deployTargets) {
  const inputOnlyArgIndex = inputArgs.indexOf("--only");
  if (inputOnlyArgIndex === -1) return { ok: true, target: null };

  const target = inputArgs[inputOnlyArgIndex + 1] ?? null;
  if (!target || target.startsWith("--") || !targets.includes(target)) {
    return {
      ok: false,
      message: `✗ Invalid --only target. Use one of: ${targets.join(", ")}`,
    };
  }

  return { ok: true, target };
}

export function getBuildCommandForTarget(target) {
  switch (target) {
    case "api":
      // Turbo builds the dashboard SPA first (@scalius/api#build in turbo.json).
      return `${pnpm} exec turbo run build --filter=@scalius/api --concurrency=1`;
    case "storefront":
      return `${pnpm} --filter @scalius/storefront build`;
    default:
      throw new Error(`Unknown deploy target: ${target}`);
  }
}

/**
 * The one workspace typecheck (scripts/typecheck.mjs): a single TypeScript 7
 * project-reference build that checks every package once, then the
 * storefront's `astro check`. An API deploy skips only the astro check; a
 * storefront deploy needs both (the storefront reads the shared packages).
 * No target is the full deploy.
 */
export function getTypecheckCommandForTarget(target) {
  if (target === undefined) return "node scripts/typecheck.mjs";
  const args = { api: " --no-astro", storefront: "" }[target];
  if (args === undefined) throw new Error(`Unknown deploy target: ${target}`);
  return `node scripts/typecheck.mjs${args}`;
}

/**
 * `--skip-verified` is for a dry run inside a job that already ran the whole-repo
 * typecheck and `check:dist-secrets` / `check:build-canaries` (CI). A real deploy
 * never skips a check, and the flag refuses to be combined with one.
 */
export function assertSkipVerifiedOptions({ skipVerified = false, dryRun = false } = {}) {
  if (skipVerified && !dryRun) {
    throw new Error("--skip-verified only applies to --dry-run: a real deploy always runs its typecheck, dist scan and canary builds.");
  }
}

/** Whether this run leaves out the steps its caller already verified. Only a dry run can. */
export function skipsVerifiedSteps({ skipVerified = false, dryRun = false } = {}) {
  return skipVerified === true && dryRun === true;
}

export function getSequentialWorkspaceCommand(task) {
  return `${pnpm} exec turbo run ${task} --concurrency=1`;
}

const DATABASE_PROVIDERS = Object.freeze(["d1", "turso", "postgres"]);

// This flag selects the deploy's schema operation, never a Worker binding.
// Retain operator-owned legacy configs, but never silently override their pin.
export function resolveDeploymentDatabaseProvider(config, inputArgs = []) {
  const flags = inputArgs.filter((arg) => arg === "--database-provider" || arg.startsWith("--database-provider="));
  if (flags.length > 1) throw new Error("Pass --database-provider only once.");
  const requested = getArgValue(inputArgs, "--database-provider");
  const explicit = requested?.trim().toLowerCase();
  if (requested !== undefined && !DATABASE_PROVIDERS.includes(explicit)) {
    throw new Error("--database-provider must be d1, turso, or postgres.");
  }
  const legacy = typeof config?.vars?.DATABASE_PROVIDER === "string"
    ? config.vars.DATABASE_PROVIDER.trim().toLowerCase()
    : "";
  if (legacy && !DATABASE_PROVIDERS.includes(legacy)) {
    throw new Error(`Unsupported DATABASE_PROVIDER ${JSON.stringify(legacy)}.`);
  }
  if (explicit && legacy && explicit !== legacy) {
    throw new Error(`--database-provider ${explicit} conflicts with Wrangler vars.DATABASE_PROVIDER ${legacy}.`);
  }
  if (explicit || legacy) return explicit || legacy;
  if (config?.d1_databases?.[0]) return "d1";
  throw new Error(
    "Select --database-provider, retain a legacy DATABASE_PROVIDER, or configure a D1 binding.",
  );
}

/** External upgrades are separate; a deploy proves both schema and live provider. */
export function assertDatabaseDeploymentOptions({
  provider, targetHost, apiUrl, onlyTarget = null,
  dryRun = false, migrateOnly = false, local = false, healthOnly = false,
}) {
  if (provider === "d1") return;
  if (migrateOnly || local) {
    throw new Error("--migrate-only and --local apply only to D1; use upgrade:schema for an external database.");
  }
  if (dryRun || onlyTarget === "storefront") return;
  // Reuse the preflight's provider and host validation without executing it.
  getExternalSchemaPreflightCommand(provider, targetHost);
  if (!apiUrl) {
    throw new Error(`${provider} deploys require --api-url (or SCALIUS_API_URL) to verify the live database provider.`);
  }
  if (healthOnly) {
    throw new Error("External database deploys require /readyz verification; --health-only cannot prove the provider.");
  }
}

export function getExternalSchemaPreflightCommand(provider, targetHost) {
  if (provider !== "turso" && provider !== "postgres") {
    throw new Error("External schema upgrades require turso or postgres.");
  }
  if (typeof targetHost !== "string" || !targetHost.trim()) {
    throw new Error("External schema upgrades require --database-target-host.");
  }
  return `${pnpm} --filter @scalius/database upgrade:schema --provider ${provider}`
    + ` --acknowledge-target-host ${shellQuote(targetHost.trim())}`
    + " --dry-run --require-current";
}

/** `source` (scripts/deploy-source.mjs) annotates the uploaded version with its commit; `region` places the API. */
export function getDeployCommandForTarget(target, apiWranglerConfigPath = null, source = null, region = null) {
  const annotations = versionAnnotationArgs(source, shellQuote);
  switch (target) {
    case "api":
      // Bundled as chunks (scripts/split-api-bundle.mjs), then uploaded as they are.
      return {
        cmd: `node ${shellQuote(join(root, "scripts/split-api-bundle.mjs"))}${apiWranglerConfigPath ? ` --config ${shellQuote(apiWranglerConfigPath)}` : ""}${region ? ` --region ${shellQuote(region)}` : ""}`
          + ` && ${pnpm} exec wrangler deploy --config ${shellQuote(splitConfigPath(apiWranglerConfigPath ?? undefined))}${annotations}`,
        label: "Deploy API Worker",
        cwd: apiDir,
      };
    case "storefront":
      return {
        cmd: `${pnpm} exec wrangler deploy --config dist/server/wrangler.json${annotations}`,
        label: "Deploy Storefront Worker",
        cwd: resolve(root, "apps", "storefront"),
      };
    default:
      throw new Error(`Unknown deploy target: ${target}`);
  }
}

/**
 * The release of a freeze after a deploy, as Wrangler commands (run in
 * apps/api): `createVersion` makes a version of the latest (the deployed code)
 * without the freeze, tagged with the deploy's commit, and deploys nothing;
 * `deployVersion(id)` serves it at 100%.
 */
export function getTaggedReleaseCommands(source, workerConfigFlag = "") {
  const annotations = versionAnnotationArgs(source, shellQuote);
  return {
    createVersion: `${pnpm} exec wrangler versions secret delete ${FREEZE_SECRET}${annotations}${workerConfigFlag}`,
    deployVersion: (id) => `${pnpm} exec wrangler versions deploy ${shellQuote(`${id}@100%`)} --yes`
      + ` --message ${shellQuote(`Release the migration freeze: ${source.describe}`.slice(0, 100))}${workerConfigFlag}`,
  };
}

function buildTarget(target) {
  const labels = {
    api: "Build dashboard SPA and API workspace",
    storefront: "Build Storefront workspace",
  };
  run(getBuildCommandForTarget(target), labels[target]);
}

/**
 * The Storefront's Wrangler config is generated by its build
 * (dist/server/wrangler.json) from the committed small capacity config; a standard capacity deploy
 * adds the host's CPU limit to that generated file (scripts/capacity.mjs) and,
 * with live installs, the Worker Loader that runs added apps'
 * storefront components (packages/plugin-sdk/docs/storefront.md).
 */
function applyStorefrontHost(host) {
  if (isCommittedHost(host)) return;
  const path = resolve(root, "apps", "storefront", "dist", "server", "wrangler.json");
  const config = withHost(JSON.parse(readFileSync(path, "utf8")), host, { constants: false });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
}

function deployTarget(target, apiWranglerConfigPath, host, source = null, region = null) {
  if (target === "storefront") applyStorefrontHost(host);
  const { cmd, label, cwd } = getDeployCommandForTarget(target, apiWranglerConfigPath, source, region);
  runWithRetry(cmd, label, cwd);
}

/**
 * The deploy command with Wrangler's `--dry-run`: it reads the generated config
 * and bundles the Worker exactly as a deploy would, and uploads nothing.
 */
export function getDeployDryRunCommandForTarget(target, apiWranglerConfigPath, outdir) {
  const { cmd, cwd } = getDeployCommandForTarget(target, apiWranglerConfigPath);
  return { cmd: `${cmd} --dry-run --outdir ${shellQuote(outdir)}`, label: `Bundle the ${target} Worker as deployed, without uploading`, cwd };
}

/** A dry run proves what a deploy would send: the Worker env and bindings check, then each config bundled. */
function validateDeployBundles(targets, apiWranglerConfigPath, host) {
  run("node scripts/check-worker-env.mjs", "Verify Worker bindings and env declarations");
  // SCALIUS_DEPLOY_BUNDLES_DIR keeps each bundle (<dir>/api, <dir>/storefront) for scripts/check-worker-boot.mjs, the gate that starts it in workerd.
  const kept = process.env.SCALIUS_DEPLOY_BUNDLES_DIR ? resolve(process.env.SCALIUS_DEPLOY_BUNDLES_DIR) : null;
  const outdir = kept ?? mkdtempSync(join(tmpdir(), "scalius-deploy-dry-run-"));
  try {
    for (const target of targets) {
      if (target === "storefront") applyStorefrontHost(host);
      const { cmd, label, cwd } = getDeployDryRunCommandForTarget(target, target === "api" ? apiWranglerConfigPath : null, join(outdir, target));
      run(cmd, label, cwd);
    }
  } finally {
    if (!kept) rmSync(outdir, { recursive: true, force: true });
  }
}

export function getLatestDeployment(deployments) {
  if (!Array.isArray(deployments) || deployments.length === 0) return null;
  return deployments.reduce((latest, deployment) => {
    if (!latest) return deployment;
    return new Date(deployment.created_on).getTime() > new Date(latest.created_on).getTime()
      ? deployment
      : latest;
  }, null);
}

function getFullyServedVersion(deployment) {
  return deployment?.versions?.find((version) => version.percentage === 100);
}

function buildApiV1Url(apiBaseUrl, path) {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return new URL(`/api/v1${normalizedPath}`, apiBaseUrl).toString();
}

/** Public origin (scheme + host[:port]) or null. Rejects paths, credentials, wildcards. */
export function normalizeDeploymentOrigin(value, label) {
  if (value === undefined || value === null) return null;
  const candidate = String(value).trim();
  if (!candidate) return null;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`${label} must be an absolute http(s) origin, got ${JSON.stringify(candidate)}.`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`${label} must use http or https.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not include credentials.`);
  }
  if (parsed.hostname.includes("*")) {
    throw new Error(`${label} must not be a wildcard host.`);
  }
  if ((parsed.pathname !== "/" && parsed.pathname !== "") || parsed.search || parsed.hash) {
    throw new Error(`${label} must be an origin without a path, query, or fragment.`);
  }
  return parsed.origin;
}

/**
 * The storefront's public origin as declared by its Wrangler custom-domain
 * route (`routes[].pattern` with `custom_domain: true`). Custom domains are
 * bare hosts, so the origin is always https://<pattern>. Returns null when no
 * concrete custom domain is declared.
 */
export function getStorefrontCustomDomainUrl(config) {
  for (const route of Array.isArray(config?.routes) ? config.routes : []) {
    if (route?.custom_domain !== true || typeof route.pattern !== "string") continue;
    const host = route.pattern.trim().replace(/^https?:\/\//i, "").split("/")[0];
    if (!host || host.includes("*")) continue;
    try {
      return normalizeDeploymentOrigin(`https://${host}`, "Storefront custom domain");
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Resolves the public origins used only for post-deploy verification.
 * Precedence: CLI flag, environment override, then (storefront only) the
 * Wrangler custom-domain route. The API origin has no config fallback; a
 * missing value skips API-dependent verification with a notice.
 */
export function resolveDeploymentUrls({
  args: inputArgs = [],
  env = process.env,
  storefrontConfig = null,
} = {}) {
  const storefrontUrl = normalizeDeploymentOrigin(
    getArgValue(inputArgs, "--storefront-url") ?? env.SCALIUS_STOREFRONT_URL,
    "--storefront-url / SCALIUS_STOREFRONT_URL",
  ) ?? getStorefrontCustomDomainUrl(storefrontConfig);
  const apiUrl = normalizeDeploymentOrigin(
    getArgValue(inputArgs, "--api-url") ?? env.SCALIUS_API_URL,
    "--api-url / SCALIUS_API_URL",
  );
  return { storefrontUrl, apiUrl };
}

/**
 * Reads the dashboard Platform settings the API serves publicly. The response
 * envelope is { success, data: { storefrontUrl, apiUrl, dashboardUrl, mediaUrl } }.
 */
export async function fetchPlatformConfig(apiUrl, {
  fetchImpl = fetch,
  timeoutMs = PLATFORM_CONFIG_TIMEOUT_MS,
} = {}) {
  const url = new URL(PLATFORM_CONFIG_PATH, apiUrl).toString();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json", "Cache-Control": "no-cache" },
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`GET ${url} returned ${response.status}: ${text.slice(0, 200)}`);
    }
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error(`GET ${url} did not return JSON.`);
    }
    const data = payload?.success === true && payload.data && typeof payload.data === "object"
      ? payload.data
      : null;
    if (!data) {
      throw new Error(`GET ${url} did not return a successful platform envelope.`);
    }
    return {
      storefrontUrl: normalizeDeploymentOrigin(data.storefrontUrl, "platform.storefrontUrl"),
      apiUrl: normalizeDeploymentOrigin(data.apiUrl, "platform.apiUrl"),
      dashboardUrl: normalizeDeploymentOrigin(data.dashboardUrl, "platform.dashboardUrl"),
      mediaUrl: typeof data.mediaUrl === "string" ? data.mediaUrl.trim() : null,
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function verifyHttpOk(url, label) {
  console.log(`\n▶ ${label}`);
  console.log(`  GET ${url}\n`);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { "Cache-Control": "no-cache" },
      signal: controller.signal,
    });
    const body = await response.text();
    if (!response.ok) {
      throw new Error(`${label} returned ${response.status}: ${body.slice(0, 200)}`);
    }
    console.log(`✓ ${label} returned ${response.status}.`);
  } finally {
    clearTimeout(timeout);
  }
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

const getReadinessCheckSummary = readinessSummary;

/**
 * Readiness checks that describe merchant setup state rather than
 * infrastructure. Platform origins are saved in the dashboard after the
 * API Worker (which serves the dashboard) is deployed, so a fresh deployment legitimately reports
 * them as missing while every binding and secret is healthy.
 */
const SETUP_PENDING_READINESS_CHECKS = new Set(["platform_config"]);

export function getSetupPendingReadinessChecks(payload) {
  const checks = readinessChecksOf(payload);
  // The anonymous answer names merchant setup as the `setup` reason.
  if (!checks) return Array.isArray(payload?.reasons) && payload.reasons.includes("setup") ? ["platform_config"] : [];
  return Object.entries(checks)
    .filter(([name, check]) =>
      SETUP_PENDING_READINESS_CHECKS.has(name) && check?.status === "missing")
    .map(([name]) => name);
}

/**
 * The operator's read names the database check by provider; the anonymous
 * read does not, so the provider then comes from the public compatibility
 * document (`/api/v1/meta`, `database.provider`).
 */
function readinessMatchesDatabaseProvider(checks, expectedDatabaseProvider, metaProvider) {
  if (!expectedDatabaseProvider) return true;
  if (!checks) return metaProvider === expectedDatabaseProvider;
  const reported = DATABASE_PROVIDERS.filter((provider) => Object.hasOwn(checks, provider));
  return reported.length === 1 && reported[0] === expectedDatabaseProvider
    && checks[expectedDatabaseProvider]?.status === "ok";
}

function isReadyzPayloadReady(status, payload, expectedDatabaseProvider, metaProvider) {
  const checks = readinessChecksOf(payload);
  if (!readinessMatchesDatabaseProvider(checks, expectedDatabaseProvider, metaProvider)) return false;
  if (!checks) {
    // The anonymous read: ready, or degraded by merchant setup alone.
    const reasons = Array.isArray(payload?.reasons) ? payload.reasons : [];
    if (reasons.length > 0 && reasons.every((reason) => reason === "setup")) return status === 200 || status === 503;
    return status === 200 && payload?.success === true && payload?.status === "ready";
  }
  if (Object.keys(checks).length === 0) return false;

  // /readyz answers 503 with success=false while Platform origins are unsaved.
  // That is merchant setup state, not a deployment failure, provided every
  // infrastructure check is ok.
  const setupPending = new Set(getSetupPendingReadinessChecks(payload));
  if (setupPending.size > 0) {
    if (status !== 200 && status !== 503) return false;
    return Object.entries(checks).every(
      ([name, check]) => check?.status === "ok" || setupPending.has(name),
    );
  }

  if (status !== 200 || payload?.success !== true || payload?.status !== "ready") {
    return false;
  }
  return Object.values(checks).every((check) => check?.status === "ok");
}

/** The database provider the public compatibility document reports, or null. */
async function fetchMetaDatabaseProvider(readyzUrl, { fetchImpl, signal }) {
  try {
    const response = await fetchImpl(readyzUrl.replace(/\/readyz$/, "/meta"), {
      method: "GET",
      headers: { Accept: "application/json", "Cache-Control": "no-cache" },
      signal,
    });
    const meta = await response.json();
    return typeof meta?.data?.database?.provider === "string" ? meta.data.database.provider : null;
  } catch {
    return null;
  }
}

async function fetchReadinessSample(url, {
  fetchImpl = fetch,
  timeoutMs = API_READYZ_TIMEOUT_MS,
  expectedDatabaseProvider,
  operatorToken = null,
} = {}) {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "Cache-Control": "no-cache",
        ...readinessHeaders(operatorToken),
      },
      signal: controller.signal,
    });
    const text = await response.text();
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = null;
    }
    const checks = readinessChecksOf(payload);
    const metaProvider = !checks && expectedDatabaseProvider
      ? await fetchMetaDatabaseProvider(url, { fetchImpl, signal: controller.signal })
      : null;

    return {
      ok: isReadyzPayloadReady(response.status, payload, expectedDatabaseProvider, metaProvider),
      status: response.status,
      payload,
      durationMs: Date.now() - startedAt,
      summary: getReadinessCheckSummary(payload, response.status) + (!readinessMatchesDatabaseProvider(checks, expectedDatabaseProvider, metaProvider)
        ? `; expected ${expectedDatabaseProvider} database exclusively` : ""),
      setupPending: getSetupPendingReadinessChecks(payload),
    };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      payload: null,
      durationMs: Date.now() - startedAt,
      summary: errorMessage(error),
    };
  } finally {
    clearTimeout(timeout);
  }
}

function warnSetupPending(samples) {
  const setupPending = [...new Set(samples.flatMap((sample) => sample.setupPending ?? []))];
  if (setupPending.length > 0) {
    console.warn(
      `⚠ API infrastructure is healthy but merchant setup is incomplete (${setupPending.join(", ")}). ` +
      "Sign in to the dashboard and complete Settings > Store details > Web addresses; " +
      "storefront browser features stay disabled until then.",
    );
  }
  return setupPending;
}

function isReadyzSampleSettled(sample) {
  // `ok` already requires every check ok (or, on a new store, all but the
  // merchant's unsaved web addresses), and the database check passes only on
  // the schema ledger this release expects. The operator's read also names
  // that ledger in the d1 detail, so a stale replica cannot pass as settled;
  // the anonymous read names no check, so `ok` (no `database` reason) is all
  // there is to read.
  const checks = readinessChecksOf(sample.payload);
  if (!checks) return sample.ok;
  const d1 = checks.d1;
  return sample.ok && typeof d1?.detail === "string" && d1.detail.startsWith("schema ");
}

function describeUnsettledReadiness(samples) {
  const last = samples.at(-1);
  const checks = last?.payload?.checks;
  const reasons = Array.isArray(last?.payload?.reasons) ? last.payload.reasons.filter((reason) => reason !== "setup" && reason !== "database") : [];
  if (!checks && reasons.length > 0) return `${reasons.join(", ")} failing, not replica lag`;
  const failing = checks && typeof checks === "object"
    ? Object.entries(checks).filter(([name, check]) =>
        check?.status !== "ok" && !SETUP_PENDING_READINESS_CHECKS.has(name))
    : [];
  const others = failing.filter(([name]) => name !== "d1").map(([name]) => name);
  if (others.length > 0) {
    return `non-d1 check(s) failing (${others.join(", ")}), not replica lag`;
  }
  return "d1 did not report the expected schema (read replicas may still serve the old one)";
}

async function waitForSettledApiReadiness(readyzUrl, {
  maxMs,
  delayMs,
  stableCount,
  timeoutMs,
  fetchImpl,
  sleepImpl,
  expectedDatabaseProvider,
  operatorToken,
}) {
  console.log(
    `  Migrations were applied: waiting up to ${Math.round(maxMs / 1000)}s for ` +
    `${stableCount} consecutive ready samples with the expected d1 schema.\n`,
  );
  const samples = [];
  let stable = 0;
  const startedAt = Date.now();
  for (let index = 1; ; index += 1) {
    const sample = await fetchReadinessSample(readyzUrl, { fetchImpl, timeoutMs, expectedDatabaseProvider, operatorToken });
    samples.push(sample);
    const settled = isReadyzSampleSettled(sample);
    stable = settled ? stable + 1 : 0;
    console.log(
      `${settled ? "✓" : "⚠"} /readyz sample ${index} (${stable}/${stableCount} stable): ` +
      `${sample.status || "error"} in ${sample.durationMs}ms (${sample.summary})`,
    );
    if (stable >= stableCount) {
      if (!readinessChecksOf(sample.payload)) {
        console.log(
          "  Settled on the anonymous /readyz read: the API's database check passed, so it accepted the schema, "
          + "but the schema detail itself was not read. Export SCALIUS_SECRET in this shell to read it.",
        );
      }
      return samples;
    }
    // Count the wait by planned sleeps so injected clocks in tests stay simple.
    if ((index) * delayMs >= maxMs || Date.now() - startedAt >= maxMs) break;
    await sleepImpl(delayMs);
  }
  throw new Error(
    `API /readyz did not settle within ${Math.round(maxMs / 1000)}s after migrations: ` +
    `${describeUnsettledReadiness(samples)}; final=${samples.at(-1)?.status ?? "none"} ` +
    `(${samples.at(-1)?.summary ?? "missing sample"})`,
  );
}

export async function sampleApiReadiness(apiBaseUrl, {
  sampleCount = API_READYZ_SAMPLE_COUNT,
  delayMs = API_READYZ_SAMPLE_DELAY_MS,
  timeoutMs = API_READYZ_TIMEOUT_MS,
  fetchImpl = fetch,
  sleepImpl = sleep,
  migrationsApplied = false,
  expectedDatabaseProvider,
  settleMaxMs = API_READYZ_SETTLE_MAX_MS,
  settleDelayMs = API_READYZ_SETTLE_DELAY_MS,
  settleStableCount = API_READYZ_SETTLE_STABLE_COUNT,
  operatorToken = null,
} = {}) {
  const readyzUrl = buildApiV1Url(apiBaseUrl, "/readyz");
  const samples = [];

  console.log(`\n▶ Verify live API /readyz recovery window`);
  console.log(`  GET ${readyzUrl} (${sampleCount} samples)\n`);

  if (migrationsApplied) {
    const settledSamples = await waitForSettledApiReadiness(readyzUrl, {
      maxMs: settleMaxMs,
      delayMs: settleDelayMs,
      stableCount: settleStableCount,
      timeoutMs,
      fetchImpl,
      sleepImpl,
      expectedDatabaseProvider,
      operatorToken,
    });
    console.log(`✓ API /readyz settled after migrations (${settleStableCount} stable samples).`);
    return {
      readyCount: settledSamples.filter((sample) => sample.ok).length,
      samples: settledSamples,
      setupPending: warnSetupPending(settledSamples),
    };
  }

  for (let index = 0; index < sampleCount; index += 1) {
    const sample = await fetchReadinessSample(readyzUrl, { fetchImpl, timeoutMs, expectedDatabaseProvider, operatorToken });
    samples.push(sample);
    const prefix = sample.ok ? "✓" : "⚠";
    console.log(
      `${prefix} /readyz sample ${index + 1}/${sampleCount}: ` +
      `${sample.status || "error"} in ${sample.durationMs}ms (${sample.summary})`,
    );

    if (index < sampleCount - 1 && delayMs > 0) {
      await sleepImpl(delayMs);
    }
  }

  const readyCount = samples.filter((sample) => sample.ok).length;
  const finalSample = samples.at(-1);
  const requiredReadyCount = Math.min(2, sampleCount);

  if (!finalSample?.ok || readyCount < requiredReadyCount) {
    throw new Error(
      `API /readyz did not recover during deploy verification: ` +
      `${readyCount}/${sampleCount} ready; final=${finalSample?.status ?? "none"} ` +
      `(${finalSample?.summary ?? "missing sample"})`,
    );
  }

  if (readyCount < sampleCount) {
    console.warn(`⚠ API /readyz recovered after transient degraded samples (${readyCount}/${sampleCount} ready).`);
  } else {
    console.log(`✓ API /readyz returned ready for all ${sampleCount} samples.`);
  }

  const setupPending = warnSetupPending(samples);
  return { readyCount, samples, setupPending };
}

export function parseStorefrontBuildId(source) {
  const match = source.match(/export const BUILD_ID = ["']([^"']+)["'];/);
  if (!match?.[1]) {
    throw new Error("Could not read the generated Storefront BUILD_ID.");
  }
  return match[1];
}

export function cacheStatusBuildId(cacheStatus) {
  return cacheStatus.match(/(?:^|[;,\s])build=([^;,\s]+)/i)?.[1] ?? null;
}

export async function warmStorefrontPath(url, path, {
  expectedBuildId,
  maxAttempts = STOREFRONT_WARM_MAX_ATTEMPTS,
  retryDelayMs = STOREFRONT_WARM_RETRY_DELAY_MS,
  timeoutMs = 20_000,
  fetchImpl = fetch,
  sleepImpl = sleep,
} = {}) {
  if (!expectedBuildId) {
    throw new Error(`Cannot verify ${path} without the expected Storefront build ID.`);
  }

  const warmUrl = new URL(path, url).toString();
  let lastFailure = "no response";

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const startedAt = Date.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetchImpl(warmUrl, {
        method: "GET",
        headers: {
          "Cache-Control": "no-cache",
          "X-Cache-Warm": "deploy",
        },
        signal: controller.signal,
      });
      await response.arrayBuffer();
      const durationMs = Date.now() - startedAt;
      const cacheStatus = response.headers.get("X-Cache-Status") ?? "unknown";
      const servedBuildId = cacheStatusBuildId(cacheStatus)
        ?? response.headers.get("X-Storefront-Build");

      if (response.ok && servedBuildId === expectedBuildId) {
        console.log(
          `✓ Warmed ${path} in ${durationMs}ms (${cacheStatus})${
            attempt > 1 ? ` after ${attempt} attempts` : ""
          }.`,
        );
        return { attempt, cacheStatus, servedBuildId };
      }

      lastFailure = response.ok
        ? `served build ${servedBuildId ?? "unknown"}; expected ${expectedBuildId} (${cacheStatus})`
        : `returned HTTP ${response.status} (${cacheStatus})`;
      console.warn(`⚠ Warm ${path} attempt ${attempt}/${maxAttempts}: ${lastFailure}.`);
    } catch (error) {
      lastFailure = errorMessage(error);
      console.warn(`⚠ Warm ${path} attempt ${attempt}/${maxAttempts}: ${lastFailure}.`);
    } finally {
      clearTimeout(timeout);
    }

    if (attempt < maxAttempts && retryDelayMs > 0) {
      await sleepImpl(retryDelayMs);
    }
  }

  throw new Error(
    `Storefront warm verification failed for ${path}: ${lastFailure}. ` +
    "Verify the custom-domain target and Worker propagation, then rerun deployment verification.",
  );
}

function getPayloadCollection(payload, keys) {
  const unwrapped = payload?.data ?? payload;
  if (Array.isArray(unwrapped)) {
    return unwrapped;
  }

  for (const key of keys) {
    const value = unwrapped?.[key];
    if (Array.isArray(value)) {
      return value;
    }
  }

  return [];
}

function appendSlugPaths(paths, items, prefix, limit) {
  for (const item of items) {
    if (paths.size >= limit) {
      return;
    }

    const slug = typeof item?.slug === "string" ? item.slug.trim() : "";
    if (!slug) {
      continue;
    }

    paths.add(`${prefix}/${encodeURIComponent(slug)}`);
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

async function fetchJsonWithTimeout(url, timeoutMs) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      headers: {
        Accept: "application/json",
        "Cache-Control": "no-cache",
      },
      signal: controller.signal,
    });

    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }

    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

async function collectDynamicWarmPaths(apiBaseUrl) {
  const paths = new Set();

  if (!apiBaseUrl) {
    return paths;
  }

  const [productsResult, categoriesResult] = await Promise.allSettled([
    fetchJsonWithTimeout(
      buildApiV1Url(apiBaseUrl, `/products?limit=${STOREFRONT_DYNAMIC_WARM_LIMIT}`),
      STOREFRONT_DYNAMIC_WARM_TIMEOUT_MS,
    ),
    fetchJsonWithTimeout(
      buildApiV1Url(apiBaseUrl, "/categories"),
      STOREFRONT_DYNAMIC_WARM_TIMEOUT_MS,
    ),
  ]);

  if (productsResult.status === "fulfilled") {
    appendSlugPaths(
      paths,
      getPayloadCollection(productsResult.value, ["products", "items"]),
      "/products",
      STOREFRONT_DYNAMIC_WARM_LIMIT,
    );
  } else {
    console.warn(`⚠ Could not discover product warm paths: ${errorMessage(productsResult.reason)}`);
  }

  const categoryPathLimit = STOREFRONT_DYNAMIC_WARM_LIMIT * 2;
  if (categoriesResult.status === "fulfilled") {
    appendSlugPaths(
      paths,
      getPayloadCollection(categoriesResult.value, ["categories", "items"]),
      "/categories",
      categoryPathLimit,
    );
  } else {
    console.warn(`⚠ Could not discover category warm paths: ${errorMessage(categoriesResult.reason)}`);
  }

  return paths;
}

export async function collectStorefrontWarmPaths(apiUrl, {
  collectDynamicWarmPathsImpl = collectDynamicWarmPaths,
} = {}) {
  const paths = new Set(storefrontStaticPostDeployWarmPaths);
  if (!apiUrl) {
    console.warn(
      "⚠ Skipped API-driven storefront warm paths (products, categories): the public API origin is unknown. "
      + `To warm them, ${API_URL_HINT}.`,
    );
    return [...paths];
  }
  const dynamicPaths = await collectDynamicWarmPathsImpl(apiUrl);
  for (const path of dynamicPaths) {
    paths.add(path);
  }
  return [...paths];
}

async function warmStorefrontAfterDeploy(storefrontUrl, apiUrl, expectedBuildId) {
  const warmPaths = await collectStorefrontWarmPaths(apiUrl);

  console.log("\n▶ Warm Storefront critical public caches");
  console.log(`  ${warmPaths.join(", ")}\n`);

  for (let index = 0; index < warmPaths.length; index += STOREFRONT_WARM_CONCURRENCY) {
    const chunk = warmPaths.slice(index, index + STOREFRONT_WARM_CONCURRENCY);
    await Promise.all(
      chunk.map((path) =>
        warmStorefrontPath(storefrontUrl, path, { expectedBuildId }),
      ),
    );
  }
}

/**
 * Storefront origin for live verification: explicit flag/env or the Wrangler
 * custom domain, otherwise the dashboard Platform setting when the API origin
 * is known. When both are available they must agree, because a storefront
 * whose Platform setting points elsewhere emits wrong canonical/sitemap URLs.
 */
export async function resolveStorefrontVerificationUrl(deploymentUrls, {
  fetchPlatformConfigImpl = fetchPlatformConfig,
} = {}) {
  const { storefrontUrl = null, apiUrl = null } = deploymentUrls ?? {};
  if (!apiUrl) {
    if (storefrontUrl) return storefrontUrl;
    throw new Error(
      "Could not verify live storefront: no public storefront origin is known. "
      + `Declare a custom_domain route in apps/storefront/wrangler.jsonc, ${STOREFRONT_URL_HINT}, `
      + `or ${API_URL_HINT} so the dashboard Platform setting can be read.`,
    );
  }

  let platform;
  try {
    platform = await fetchPlatformConfigImpl(apiUrl);
  } catch (error) {
    if (storefrontUrl) {
      console.warn(`⚠ Could not read dashboard Platform settings from ${apiUrl}: ${errorMessage(error)}`);
      return storefrontUrl;
    }
    throw new Error(
      `Could not verify live storefront: no public storefront origin is known and reading `
      + `${apiUrl}${PLATFORM_CONFIG_PATH} failed (${errorMessage(error)}). ${STOREFRONT_URL_HINT}.`,
    );
  }

  if (!storefrontUrl) {
    if (!platform.storefrontUrl) {
      throw new Error(
        "Could not verify live storefront: the dashboard Platform setting storefrontUrl is empty. "
        + `Set it in Settings > Store details > Web addresses or ${STOREFRONT_URL_HINT}.`,
      );
    }
    console.log(`✓ Using storefront origin ${platform.storefrontUrl} from dashboard Platform settings.`);
    return platform.storefrontUrl;
  }

  if (platform.storefrontUrl && platform.storefrontUrl !== storefrontUrl) {
    console.warn(
      `⚠ Dashboard Platform storefrontUrl (${platform.storefrontUrl}) differs from the deploy target `
      + `(${storefrontUrl}). Update Settings > Store details > Web addresses so canonical and sitemap URLs match.`,
    );
  } else if (!platform.storefrontUrl) {
    console.warn(
      "⚠ Dashboard Platform storefrontUrl is empty; set it in Settings > Store details > Web addresses "
      + "so discovery XML and canonical links resolve.",
    );
  }
  return storefrontUrl;
}

async function verifyStorefrontDeploy(options = {}) {
  const storefrontDir = resolve(root, "apps", "storefront");
  const expectedBuildId = parseStorefrontBuildId(
    readFileSync(resolve(storefrontDir, "src", "config", "build-id.ts"), "utf8"),
  );

  const deployments = runJson(
    `${pnpm} exec wrangler deployments list --config dist/server/wrangler.json --json`,
    "Verify latest Storefront Worker deployment",
    storefrontDir,
  );
  const latest = getLatestDeployment(deployments);
  const deployedVersion = latest?.versions?.find((version) => version.percentage === 100);
  if (!latest || !deployedVersion?.version_id) {
    throw new Error("Could not prove the latest Storefront Worker deployment is serving one version at 100%.");
  }
  console.log(`✓ Latest Storefront deployment serves ${deployedVersion.version_id} at 100%.`);

  const storefrontUrl = await resolveStorefrontVerificationUrl(options.deploymentUrls);
  console.log("\n▶ Verify live Storefront build propagation");
  await warmStorefrontPath(storefrontUrl, "/health", { expectedBuildId });
  await warmStorefrontAfterDeploy(storefrontUrl, options.deploymentUrls?.apiUrl ?? null, expectedBuildId);
}

async function verifyApiDeploy(config, apiWranglerConfigPath = null, options = {}) {
  const configFlag = apiWranglerConfigPath
    ? ` --config ${shellQuote(apiWranglerConfigPath)}`
    : "";
  const deployments = runJson(
    `${pnpm} exec wrangler deployments list --json${configFlag}`,
    "Verify latest API Worker deployment",
    apiDir,
  );
  const latest = getLatestDeployment(deployments);
  const deployedVersion = getFullyServedVersion(latest);
  if (!latest || !deployedVersion?.version_id) {
    throw new Error("Could not prove the latest API Worker deployment is serving one version at 100%.");
  }
  console.log(`✓ Latest API deployment serves ${deployedVersion.version_id} at 100%.`);

  const apiBaseUrl = options.deploymentUrls?.apiUrl ?? null;
  if (!apiBaseUrl) {
    console.warn(
      "⚠ Skipped live API /health and /readyz verification: the public API origin is unknown "
      + `(Wrangler config carries no vars). To verify the live API, ${API_URL_HINT}.`,
    );
    return;
  }

  await verifyHttpOk(buildApiV1Url(apiBaseUrl, "/health"), "Verify live API /health");
  if (options.healthOnly) {
    console.log("✓ Custom API health-only verification skipped production binding readiness checks.");
    return;
  }
  await sampleApiReadiness(apiBaseUrl, {
    migrationsApplied: options.migrationsApplied === true,
    expectedDatabaseProvider: options.databaseProvider,
    operatorToken: await readinessOperatorToken(),
  });
}

const SETUP_KEY_HINT = "If this store has no admin yet, run `pnpm secret:derive --purpose admin-setup` "
  + "and paste the key on the dashboard's /auth/setup page.";

/**
 * A new store asks for a setup key before anyone can claim its first admin
 * (audit R2 F9). After the API deploy, when the live store has no admin yet
 * and requires the key, print it: derived from SCALIUS_SECRET (from the
 * environment, or a hidden prompt on a terminal), exactly as the Worker
 * derives it. Nothing is printed for a store that already has an admin.
 * Returns the printed key, or null.
 */
export async function reportFirstAdminSetupKey(apiBaseUrl, {
  fetchImpl = fetch,
  env = process.env,
  log = console.log,
  warn = console.warn,
  interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY),
  readSecret = (prompt) => readHiddenLine(prompt),
  timeoutMs = PLATFORM_CONFIG_TIMEOUT_MS,
} = {}) {
  if (!apiBaseUrl) {
    log(`\n${SETUP_KEY_HINT}`);
    return null;
  }
  const url = buildApiV1Url(apiBaseUrl, "/setup");
  let status;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json", "Cache-Control": "no-cache" },
      signal: controller.signal,
    });
    const payload = response.ok ? await response.json() : null;
    status = payload?.success === true ? payload.data : null;
  } catch {
    status = null;
  } finally {
    clearTimeout(timeout);
  }
  if (!status || typeof status.adminExists !== "boolean") {
    warn(`⚠ Could not read first-admin setup status from ${url}. ${SETUP_KEY_HINT}`);
    return null;
  }
  if (status.adminExists || status.setupTokenRequired !== true) return null;

  let master = String(env.SCALIUS_SECRET ?? "").trim();
  if (!master && interactive) {
    try {
      master = String(await readSecret("SCALIUS_SECRET, to print the first-admin setup key (Enter to skip): ")).trim();
    } catch {
      master = "";
    }
  }
  if (!master) {
    log(`\n▶ First-admin setup key\n  This store has no admin yet. ${SETUP_KEY_HINT}`);
    return null;
  }
  const { deriveRuntimeSecret } = await import(new URL("../packages/shared/src/runtime-secrets.ts", import.meta.url).href);
  const key = await deriveRuntimeSecret(master, "admin-setup");
  log("\n▶ First-admin setup key");
  log("  This store has no admin yet. Open the dashboard's /auth/setup page and paste this key:");
  log(`  ${key}`);
  log("  It stops mattering once the first admin exists. Clear the terminal scrollback when you are done.");
  return key;
}

/**
 * A deploy's last step, once everything ships and serves: private files must
 * be refused at the public media address. Only the exit code and the message
 * say it failed; there is nothing to roll back.
 */
export async function reportPrivateMedia(apiBaseUrl, { fetchImpl = fetch } = {}) {
  if (!apiBaseUrl) return;
  try {
    const media = await checkPrivateMediaRefused(buildApiV1Url(apiBaseUrl, "/platform"), { fetchImpl });
    console.log(media.status === "skipped" ? `  Private files not checked: ${media.reason}` : "✓ The media address refuses private files (403).");
  } catch (error) {
    console.error(`\n✗ The deploy is complete and serving, but: ${errorMessage(error)}`);
    console.error("  Then prove it: pnpm ops:check");
    process.exitCode = 1;
  }
}

export async function verifyPostDeployTarget(
  target,
  apiConfig,
  apiWranglerConfigPath = null,
  options = {},
) {
  const verifyApiDeployImpl = options.verifyApiDeployImpl ?? verifyApiDeploy;
  const verifyStorefrontDeployImpl =
    options.verifyStorefrontDeployImpl ?? verifyStorefrontDeploy;

  if (target === "api") {
    await verifyApiDeployImpl(apiConfig, apiWranglerConfigPath, options);
  }
  if (target === "storefront") {
    await verifyStorefrontDeployImpl(options);
  }
}

// The built output must carry no local env value: the dist scan catches env
// files and inlined env in what is about to ship, and the canary builds prove
// the bundlers cannot inline .dev.vars, .env* or shell secrets at all.
export function getDistSecretCommands(targets, { skipVerified = false } = {}) {
  const appDirs = targets.flatMap((target) => {
    if (!appDirsByTarget[target]) throw new Error(`Unknown deploy target: ${target}`);
    return appDirsByTarget[target];
  });
  return [
    // The dist scan and the canary builds are what a verified caller skipped.
    ...(skipVerified ? [] : [
      {
        cmd: `node scripts/check-dist-secrets.mjs ${appDirs.join(" ")}`,
        label: "Verify app dist outputs carry no local env values",
      },
      {
        cmd: `node scripts/check-build-canaries.mjs ${appDirs.map((dir) => dir.replace(/^apps\//, "")).join(" ")}`,
        label: "Prove canary env values never reach a build",
      },
    ]),
    ...(targets.includes("api")
      ? [{
          cmd: "node scripts/check-api-bundle.mjs --dist apps/api/dist",
          label: "Verify the API Worker (with bundled plugins) fits the Workers script size limit",
        }, {
          // The dashboard ships inside the API Worker; its first-render budgets
          // regressed unnoticed while this ran only by hand.
          cmd: "node scripts/admin-perf-check.mjs",
          label: "Verify every dashboard route renders within its bundle budget",
        }]
      : []),
    ...(targets.includes("storefront")
      ? [{
          // The buyer pages' budgets (no zod or generated SDK, the product
          // page's gzip ceilings) regressed unnoticed while only a test
          // checked them, and it skips without a build: checked here on the
          // build that ships, failing on a broken budget or a missing build.
          cmd: "node apps/storefront/scripts/client-chunk-graph.mjs --check",
          label: "Verify the storefront's buyer pages stay within their JavaScript budgets",
        }]
      : []),
  ];
}

/**
 * Loads every part of the API Worker once, bundled with the config being
 * deployed. Cloudflare starts only the entry when it takes an upload: a part
 * that cannot load (a built-in app that draws a random value at the top of a
 * file) would be found by the first buyer who needs it.
 */
export function getPartsCheckCommand(apiWranglerConfigPath = null) {
  return {
    cmd: `node scripts/check-worker-boot.mjs --only api --parts-only${apiWranglerConfigPath ? ` --config ${shellQuote(apiWranglerConfigPath)}` : ""}`,
    label: "Load every part of the API Worker once, the built-in apps included",
  };
}

/** What every deploy proves about its build before a database or a Worker changes. */
function checkBuild(targets = deployTargets, { skipVerified = false, apiWranglerConfigPath = null } = {}) {
  for (const { cmd, label } of getDistSecretCommands(targets, { skipVerified })) run(cmd, label);
  if (!targets.includes("api") || skipVerified) return;
  const { cmd, label } = getPartsCheckCommand(apiWranglerConfigPath);
  run(cmd, label);
}

/** Cloudflare account ids are 32 hex characters. */
const ACCOUNT_ID = /^[0-9a-f]{32}$/;

/**
 * The Cloudflare account a deploy targets, decided before any Wrangler call:
 * `--account <id>`, else CLOUDFLARE_ACCOUNT_ID, else the only account the
 * credentials reach (`accounts`: `wrangler whoami --json` accounts, null when
 * it cannot say). Never Wrangler's cached choice: a fresh checkout has none,
 * and a stale one could name another account. More than one account, or none
 * known, refuses; an explicit id the credentials do not reach refuses.
 * Returns `{ ok: true, id, name, source }` or `{ ok: false, message }`.
 */
export function resolveDeployAccount({ flag = null, envId = null, accounts = null }) {
  const env = envId || null;
  if (flag && env && flag !== env) {
    return { ok: false, message: `--account ${flag} and CLOUDFLARE_ACCOUNT_ID=${env} name different accounts; give one.` };
  }
  const explicit = flag ?? env;
  const source = flag ? "--account" : "CLOUDFLARE_ACCOUNT_ID";
  const list = (accounts ?? []).map((entry) => `${entry.name} (${entry.id})`).join(", ");
  if (explicit) {
    if (!ACCOUNT_ID.test(explicit)) return { ok: false, message: `${source} ${explicit} is not a Cloudflare account id (32 hex characters).` };
    if (accounts === null) return { ok: true, id: explicit, name: null, source };
    const match = accounts.find((entry) => entry.id === explicit);
    if (!match) return { ok: false, message: `${source} ${explicit} is not an account these credentials reach (${list || "none"}).` };
    return { ok: true, id: explicit, name: match.name ?? null, source };
  }
  if (accounts === null) {
    return { ok: false, message: "the Cloudflare account is unknown: `wrangler whoami` could not list the accounts. Log in (`wrangler login` or CLOUDFLARE_API_TOKEN) and pass --account <id>." };
  }
  if (accounts.length === 1) return { ok: true, id: accounts[0].id, name: accounts[0].name ?? null, source: "the only account the credentials reach" };
  if (accounts.length === 0) return { ok: false, message: "the credentials reach no Cloudflare account." };
  return { ok: false, message: `the credentials reach ${accounts.length} Cloudflare accounts (${list}): pass --account <id> (or set CLOUDFLARE_ACCOUNT_ID) to name the one to deploy to.` };
}

/** One line for an operator: the account a deploy targets, or why none is chosen. */
export function describeDeployAccount(account) {
  if (!account.ok) return `ambiguous, a deploy refuses: ${account.message}`;
  return `${account.name ?? "name unknown"} (${account.id}), from ${account.source}`;
}

/** The accounts `wrangler whoami --json` lists, or null when it cannot say (asked without an account pinned). */
function readWranglerAccounts() {
  const { CLOUDFLARE_ACCOUNT_ID: _pinned, CF_ACCOUNT_ID: _legacy, ...env } = process.env;
  try {
    const who = JSON.parse(execSync(`${pnpm} exec wrangler whoami --json`, {
      cwd: apiDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env,
    }));
    return who?.loggedIn && Array.isArray(who.accounts) ? who.accounts.map(({ id, name }) => ({ id, name })) : null;
  } catch {
    return null;
  }
}

// ── Main
/** A read-only command's stdout, or null when it fails (the plan never fails on a read). */
function readQuietly(cmd, cwd) {
  try {
    return execSync(cmd, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

/** The pending migration files `wrangler d1 migrations list` names: [] when none, null when it cannot say. */
export function pendingMigrationNames(listOutput) {
  if (typeof listOutput !== "string") return null;
  if (!d1MigrationsPending(listOutput)) return [];
  const names = [...new Set(listOutput.match(/\b\d{4}_[\w.-]+?\.sql\b/g) ?? [])];
  return names.length > 0 ? names : null;
}

/** The version serving 100% of a Worker's traffic, or null when Wrangler cannot say (one is never guessed). */
function readServingVersionId(selector, cwd) {
  try {
    return getFullyServedVersion(getLatestDeployment(JSON.parse(readQuietly(`${pnpm} exec wrangler deployments list --json${selector}`, cwd))))?.version_id ?? null;
  } catch {
    return null;
  }
}

/** That version and its tag, read-only. */
function readServingVersion(selector, cwd) {
  const id = readServingVersionId(selector, cwd);
  if (!id) return { id: null, tag: null };
  try {
    const view = JSON.parse(readQuietly(`${pnpm} exec wrangler versions view ${shellQuote(id)} --json${selector}`, cwd));
    return { id, tag: view?.annotations?.["workers/tag"] ?? null };
  } catch {
    return { id, tag: null };
  }
}

/** The Wrangler flags that name one of the two Workers, from apps/api. */
function workerSelector(worker, apiConfigFlag) {
  return worker === "api" ? apiConfigFlag : ` --name ${shellQuote(readJsoncFile(storefrontWranglerConfigPath).name ?? "scalius-storefront")}`;
}

/** The CPU limit of what serves one of the two Workers (undefined: it could not be read). */
function readServingCpuMs(worker, apiConfigFlag) {
  return servingCpuMs((command) => {
    try {
      return { ok: true, output: execSync(`${pnpm} exec wrangler ${command}${workerSelector(worker, apiConfigFlag)}`, { cwd: apiDir, encoding: "utf8", stdio: "pipe" }) };
    } catch (error) {
      return { ok: false, output: `${error.stdout ?? ""}${error.stderr ?? ""}` };
    }
  });
}

/** A command line of this script that can be pasted into a shell. */
const deployCommand = (argv) => `node scripts/deploy.mjs ${argv.map((arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : shellQuote(arg))).join(" ")}`;

/** The command that ships the storefront a two-Worker deploy with `argv` did not get to. */
export function storefrontOnlyCommand(argv, account = null) {
  const kept = [];
  for (const [index, arg] of argv.entries()) {
    if (["--capacity", "--host", "--api-url", "--storefront-url", "--account"].includes(arg)) kept.push(arg, argv[index + 1]);
    else if (["--no-live-installs", "--lower-capacity", "--allow-dirty"].includes(arg)) kept.push(arg);
  }
  if (account && !kept.includes("--account")) kept.push("--account", account);
  return deployCommand(["--only", "storefront", ...kept, "--yes"]);
}

/**
 * What a deploy with these arguments would do, from read-only reads: the
 * Cloudflare account, each Worker and the version serving it, the pending D1
 * migrations, and the commit with its dirty flag. It changes nothing.
 */
function printDeployPlan({
  host, migrateOnly, apiUrl, source, workers, apiName, readsMigrations, d1Target, d1ConfigFlag, apiConfigFlag, allowDirty, account, region,
}) {
  console.log("\nDeploy plan (read-only: nothing is built, migrated or deployed)\n");
  console.log(`  Cloudflare account: ${describeDeployAccount(account)}`);
  console.log(`  Host:               ${host.name}, ${host.capacity} capacity, live installs ${host.liveInstalls ? "on" : "off"}`);
  console.log(`  API URL:            ${apiUrl ?? "not given (the freeze and the live schema cannot be checked; pass --api-url)"}`);
  if (region) console.log(`  API region:         ${region}`);
  const storefrontName = readJsoncFile(storefrontWranglerConfigPath).name ?? "scalius-storefront";
  for (const worker of workers) {
    const name = worker === "api" ? apiName : storefrontName;
    const serving = readServingVersion(workerSelector(worker, apiConfigFlag), apiDir);
    const now = serving.id ? `${serving.id} serves, ${serving.tag ? `tagged ${serving.tag}` : "untagged"}` : "serving version unknown";
    console.log(`  Worker ${worker}: ${name} (${now})`);
  }
  if (migrateOnly) console.log("  Workers: none (--migrate-only)");
  if (readsMigrations) {
    const pending = pendingMigrationNames(readQuietly(`${pnpm} exec wrangler d1 migrations list ${d1Target} --remote${d1ConfigFlag}`, apiDir));
    console.log(`  D1 ${d1Target}: ${pending === null ? "pending migrations unknown" : pending.length === 0 ? "no pending migrations" : `${pending.length} pending: ${pending.join(", ")}`}`);
  }
  console.log(`  Commit:             ${describeDeploySource(source)}`);
  if (source?.dirty && !allowDirty) console.log("  A deploy refuses this dirty tree: commit first, or add --allow-dirty.");
  const rerun = process.argv.slice(2).filter((arg) => arg !== "--");
  if (account.ok && account.source !== "--account") rerun.push("--account", account.id);
  console.log(`\nTo run it: ${deployCommand([...rerun, "--yes"])}`);
}

export async function main() {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(deployUsage());
    return;
  }
  if (parsedArgs.errors.length > 0) {
    console.error(`✗ ${parsedArgs.errors.join("; ")}. Nothing was deployed; see node scripts/deploy.mjs --help.`);
    process.exit(1);
  }
  if (wranglerConfigArgIndex !== -1 && !args[wranglerConfigArgIndex + 1]) {
    console.error("✗ --wrangler-config requires a path.");
    process.exit(1);
  }
  if (
    databaseTargetHostArgIndex !== -1
    && (!databaseTargetHost || databaseTargetHost.startsWith("--"))
  ) {
    console.error("✗ --database-target-host requires an exact hostname.");
    process.exit(1);
  }
  let config;
  try {
    // Local runs read the local config: its D1 binding names the database
    // the local dev stack opens (a different id makes a second, unused file).
    config = readWranglerConfig(customWranglerConfigPath ?? (local ? resolve(apiDir, "wrangler.local.jsonc") : undefined));
  } catch (e) {
    console.error(`✗ Could not parse ${customWranglerConfigPath ?? "apps/api/wrangler.jsonc"}:`, e.message);
    process.exit(1);
  }

  const refusal = local || migrateOnly || args.includes("--rollback") ? null : splitRefusal(config, customWranglerConfigPath ?? "apps/api/wrangler.jsonc");
  if (refusal) {
    console.error(`✗ ${refusal} Nothing was deployed.`);
    process.exit(1);
  }

  let databaseProvider;
  try {
    databaseProvider = resolveDeploymentDatabaseProvider(config, args);
  } catch (error) {
    console.error(`✗ ${error.message}`);
    process.exit(1);
  }
  let deploymentUrls;
  try {
    deploymentUrls = resolveDeploymentUrls({
      args,
      env: process.env,
      storefrontConfig: readJsoncFile(storefrontWranglerConfigPath),
    });
  } catch (error) {
    console.error(`✗ ${error.message}`);
    process.exit(1);
  }
  const d1 = config.d1_databases?.[0];
  if (
    (!d1?.database_name && migrateOnly)
    || (databaseProvider === "d1" && !d1?.database_name && !customWranglerConfigPath)
  ) {
    console.error(
      "✗ No d1_databases[0].database_name found in apps/api/wrangler.jsonc.\n" +
      "  Add a D1 database binding before deploying."
    );
    process.exit(1);
  }

  const dbName = d1?.database_name ?? null;
  // The commit this run ships, read once before anything is built.
  const source = readDeploySource(root);
  const target = local ? "local" : "remote";
  const persistFlag = local ? ` --persist-to ${shellQuote(localPersistPath)}` : "";
  const requestedTarget = validateOnlyTarget();
  try {
    assertSkipVerifiedOptions({ skipVerified, dryRun });
    assertDatabaseDeploymentOptions({
      provider: databaseProvider,
      targetHost: databaseTargetHost,
      apiUrl: deploymentUrls.apiUrl,
      onlyTarget: requestedTarget,
      dryRun, migrateOnly, local, healthOnly,
    });
  } catch (error) {
    console.error(`✗ ${error.message}`);
    process.exit(1);
  }
  // The capacity and live installs, decided once here (scripts/capacity.mjs): the committed
  // configs are the small ones, any other capacity deploys a generated config.
  let host;
  try {
    host = resolveHost({ args, lockfile: readLockfile() });
    if (customWranglerConfigPath) {
      if (!isCommittedHost(host)) throw new Error("--capacity and --host apply to the committed API config; set limits.cpu_ms, define.__SCALIUS_CAPACITY__, define.__SCALIUS_HOST__ and worker_loaders in the custom --wrangler-config instead.");
      host = customHost(config);
    }
  } catch (error) {
    console.error(`✗ ${error.message} Nothing was deployed.`);
    process.exit(1);
  }
  const apiDeployConfigPath = customWranglerConfigPath ?? (isCommittedHost(host) ? null : apiWranglerConfig(host));
  if (!migrateOnly) console.log(`Capacity: ${host.capacity}${host.capacity === "small" && !customWranglerConfigPath ? " (the default; --capacity standard for a host that allows more)" : ""}${customWranglerConfigPath ? " (from the custom Wrangler config)" : ""}; live installs ${host.liveInstalls ? "on" : "off"}`);
  if (apiDeployConfigPath && !customWranglerConfigPath) console.log(`Deploying the API with ${apiDeployConfigPath}`);
  if (customWranglerConfigPath && (requestedTarget !== "api" || migrateOnly)) {
    console.error("✗ --wrangler-config is supported only with --only api deploys.");
    process.exit(1);
  }
  if (healthOnly && !customWranglerConfigPath) {
    console.error("✗ --health-only is allowed only with an explicit --wrangler-config API deploy.");
    process.exit(1);
  }
  const prepareSelectedProviderSchema = () => {
    if (databaseProvider === "d1") {
      const migrationTarget = customWranglerConfigPath ? "DB" : dbName;
      const migrationConfigFlag = customWranglerConfigPath
        ? ` --config ${shellQuote(customWranglerConfigPath)}`
        : local ? " --config wrangler.local.jsonc" : "";
      // Remote only: a migration leaves read replicas on the old schema for a
      // short window, so the live /readyz check must wait. If the pending
      // check itself fails, assume migrations apply: waiting is the safe side.
      let pending = target === "remote";
      if (pending) {
        try {
          pending = d1MigrationsPending(runCapture(
            `${pnpm} exec wrangler d1 migrations list ${migrationTarget} --remote${migrationConfigFlag}`,
            `Check pending D1 migrations → ${dbName ?? migrationTarget}`,
            apiDir,
          ));
        } catch {
          pending = true;
        }
      }
      runWithRetry(
        `${pnpm} exec wrangler d1 migrations apply ${migrationTarget} --${target}`
          + `${persistFlag}${migrationConfigFlag}`,
        `Apply D1 migrations → ${dbName ?? migrationTarget} (${target})`,
        apiDir,
      );
      return pending;
    }
    runWithRetry(
      getExternalSchemaPreflightCommand(databaseProvider, databaseTargetHost),
      `Verify current ${databaseProvider} schema → ${databaseTargetHost}`,
      root,
    );
    return false;
  };

  // ── The guarded upgrade of a remote D1 store (scripts/deploy-upgrade.mjs).
  const guardsRemoteD1 = databaseProvider === "d1" && !local
    && (migrateOnly || requestedTarget === null || requestedTarget === "api");
  const d1Target = customWranglerConfigPath ? "DB" : dbName;
  const d1ConfigFlag = customWranglerConfigPath ? ` --config ${shellQuote(customWranglerConfigPath)}` : "";
  const apiConfigFlag = apiDeployConfigPath ? ` --config ${shellQuote(apiDeployConfigPath)}` : "";
  const receiptDatabase = d1Target ?? "DB";
  const migrationsDirectory = resolve(
    dirname(customWranglerConfigPath ?? resolve(apiDir, "wrangler.jsonc")),
    d1?.migrations_dir ?? "migrations",
  );
  const apiUrl = deploymentUrls.apiUrl;
  const queryRemoteD1 = (sql) => parseD1ExecuteRows(execSync(
    `${pnpm} exec wrangler d1 execute ${d1Target} --remote --json --command ${shellQuote(sql)}${d1ConfigFlag}`,
    { cwd: apiDir, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  ));
  // Only a guarded D1 upgrade keeps receipts (and resolving the folder refuses under a test runner without one named).
  const receipts = guardsRemoteD1 && !dryRun ? receiptsDirectory() : null;
  const upgradeCommands = {
    rollback: (receipt) => rollbackCommands(receipt, { d1ConfigFlag, workerConfigFlag: apiConfigFlag, apiUrl }),
    // Read when printed: the account is resolved after this object is made.
    get rollbackAll() {
      return `node scripts/deploy.mjs --rollback${customWranglerConfigPath ? ` --only api${d1ConfigFlag.replace("--config", "--wrangler-config")}` : ""}`
      + ` --api-url ${apiUrl ?? "<the API origin>"}${process.env.CLOUDFLARE_ACCOUNT_ID ? ` --account ${process.env.CLOUDFLARE_ACCOUNT_ID}` : ""} --yes`;
    },
    release: () => releaseCommand({ workerConfigFlag: apiConfigFlag }),
  };
  const probeFreeze = () => (apiUrl ? readFreezeState(apiUrl) : Promise.resolve(null));

  /** Read-only. A dry run reads nothing remote: the decision then only names the tree's chain. */
  const preflightUpgrade = async ({ readRemote }) => {
    const tree = readTreeMigrations(migrationsDirectory);
    if (!readRemote) {
      const decision = decideUpgrade({ tree });
      for (const line of describeUpgradeDecision(decision)) console.log(line);
      return decision;
    }
    console.log(`\n▶ Upgrade pre-flight → D1 "${d1Target}" (read-only)`);
    let meta = null;
    if (apiUrl) {
      meta = await readMeta(apiUrl);
      if (!meta) console.warn(`⚠ Could not read ${apiUrl}/api/v1/meta: the running code's schema and release are not checked.`);
    } else {
      console.warn(`⚠ The public API origin is unknown: the running code's schema and release and the freeze state are not checked. To check them, ${API_URL_HINT}.`);
    }
    // Only what the API answers counts as frozen; a receipt says who froze it, never whether it still is.
    const frozen = await probeFreeze();
    let remote;
    try {
      remote = await readRemoteLedgers(queryRemoteD1);
    } catch (error) {
      console.error(`✗ Could not read the D1 migration ledgers of "${d1Target}": ${errorMessage(error)}. Nothing was changed.`);
      process.exit(1);
    }
    // The platform release: the root package version, equal to SCALIUS_PLATFORM_VERSION (manifest.test.ts).
    const treeRelease = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).version;
    const decision = decideUpgrade({
      tree, remote, meta, frozen, treeRelease,
      previous: latestReceipt(receipts, receiptDatabase),
      seenServingAt: readSeenServing(receipts, receiptDatabase),
      resumeFrozen: args.includes("--resume-frozen"),
      freezes: !migrateOnly,
    });
    for (const line of describeUpgradeDecision(decision)) (decision.ok ? console.log : console.error)(line);
    if (!decision.ok) {
      console.error("  Nothing was changed.");
      process.exit(1);
    }
    // Seen serving: a held receipt from before now is closed, and a later resume cannot reuse its bookmark.
    if (frozen === false) {
      const closed = recordSeenServing(receipts, receiptDatabase, new Date().toISOString());
      if (closed) console.log(`  Closed the receipt of ${closed.startedAt}: the store serves, so its freeze ended outside that deploy.`);
    }
    if (migrateOnly) return decision;
    // The Worker's versions: the one serving 100% is the way back; the latest uploaded one is what secret put edits and wrangler deploy inherits.
    const versions = readWorkerVersions();
    const verdict = decideWorkerVersions({ ...versions, setsFreeze: decision.freeze, workerConfigFlag: apiConfigFlag });
    if (!verdict.ok) {
      console.error(`✗ Upgrade pre-flight refused (${verdict.code}): ${verdict.message}`);
      process.exit(1);
    }
    console.log(`  API Worker: ${versions.serving ?? "no version"} serves 100%; the latest uploaded version is ${versions.latest === versions.serving ? "the same" : versions.latest ?? "unknown"}.`);
    if (verdict.clearLatestFreeze) console.log(`  The latest version carries ${FREEZE_SECRET} (a rollback left it): it is cleared before the deploy.`);
    return { ...decision, apiVersionBefore: versions.serving, clearLatestFreeze: verdict.clearLatestFreeze };
  };

  /** The version serving 100%, the newest uploaded one, and whether that one carries the freeze (read-only). */
  const readWorkerVersions = () => {
    const serving = readApiVersion();
    let latest = null;
    try {
      const list = JSON.parse(execSync(`${pnpm} exec wrangler versions list --json${apiConfigFlag}`, {
        cwd: apiDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
      }));
      latest = [...list].sort((left, right) => String(left?.metadata?.created_on).localeCompare(String(right?.metadata?.created_on))).at(-1)?.id ?? null;
    } catch {
      latest = null;
    }
    let latestHoldsFreeze = false;
    if (latest && latest !== serving) {
      try {
        const version = JSON.parse(execSync(`${pnpm} exec wrangler versions view ${latest} --json${apiConfigFlag}`, {
          cwd: apiDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
        }));
        latestHoldsFreeze = (version?.resources?.bindings ?? []).some((binding) => binding?.type === "secret_text" && binding?.name === FREEZE_SECRET);
      } catch {
        // Unreadable: clear it anyway (clearing a secret the version lacks changes nothing that serves).
        latestHoldsFreeze = true;
      }
    }
    return { serving, latest, latestHoldsFreeze };
  };

  const readApiVersion = () => readServingVersionId(apiConfigFlag, apiDir);

  /**
   * Pre-flight again (the authoritative read, right before anything changes),
   * then freeze, recovery point, migrate, deploy and verify the API, release.
   * `--migrate-only` runs the same pre-flight and recovery point but neither
   * freezes nor deploys: the running code then serves the new schema.
   */
  const guardedApiDeploy = async ({ migrateOnlyRun = false } = {}) => {
    const decision = await preflightUpgrade({ readRemote: true });
    const effective = migrateOnlyRun ? { ...decision, freeze: false, resume: false } : decision;
    const migrationsApplied = (decision.pending?.length ?? 0) > 0 || decision.resume === true;
    const apiVersionBefore = migrateOnlyRun ? null : decision.apiVersionBefore ?? null;
    const receipt = createReceipt({
      database: receiptDatabase,
      worker: config.name ?? null,
      decision: effective,
      startedAt: new Date().toISOString(),
      apiVersionBefore,
      resumes: effective.resume ? decision.previous : null,
      source,
    });
    const path = receiptPath(receipts, receipt);
    console.log(`  Receipt: ${path}`);
    const clock = { sleep, now: () => Date.now() };
    try {
      await runGuardedUpgrade({
        decision: effective,
        receipt,
        migrateOnly: migrateOnlyRun,
        commands: upgradeCommands,
        steps: {
          now: () => new Date().toISOString(),
          saveReceipt: (next) => writeReceipt(receipts, next),
          setFreeze: () => {
            console.log(`\n▶ Freeze writes: ${FREEZE_SECRET} on the API Worker`);
            execSync(`${pnpm} exec wrangler secret put ${FREEZE_SECRET}${apiConfigFlag}`, {
              cwd: apiDir, input: "1\n", stdio: ["pipe", "inherit", "inherit"],
            });
          },
          awaitFreeze: () => awaitObservedFreeze({ probe: probeFreeze, ...clock, log: console.log }),
          freezeState: probeFreeze,
          bookmark: async () => {
            const output = execSync(`${pnpm} exec wrangler d1 time-travel info ${d1Target} --json${d1ConfigFlag}`, {
              cwd: apiDir, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
            });
            const parsed = JSON.parse(output);
            if (typeof parsed?.bookmark !== "string" || !parsed.bookmark) throw new Error("Wrangler did not return a D1 bookmark.");
            return { bookmark: parsed.bookmark, takenAt: new Date().toISOString() };
          },
          // Once: a guarded upgrade stops at the first failure and hands it to the operator.
          migrate: () => run(
            `${pnpm} exec wrangler d1 migrations apply ${d1Target} --remote${d1ConfigFlag}`,
            `Apply D1 migrations → ${d1Target} (remote)`,
            apiDir,
          ),
          appliedCount: () => Number(queryRemoteD1("SELECT count(*) AS n FROM d1_migrations")[0]?.n),
          clearLatestFreeze: () => run(
            `${pnpm} exec wrangler versions secret delete ${FREEZE_SECRET} --message "Clear a freeze a rollback left on the latest version"${apiConfigFlag}`,
            "Clear the freeze from the latest (not serving) API Worker version; nothing is deployed",
            apiDir,
          ),
          deployApi: () => deployTarget("api", apiDeployConfigPath, host, source, placedIn),
          verifyApi: () => verifyPostDeployTarget("api", config, apiDeployConfigPath, {
            healthOnly, deploymentUrls, migrationsApplied, databaseProvider,
          }),
          releaseFreeze: async ({ deployed = false } = {}) => {
            const releaseUntagged = () => execSync(`${pnpm} exec wrangler secret delete ${FREEZE_SECRET}${apiConfigFlag}`, {
              cwd: apiDir, stdio: ["ignore", "inherit", "inherit"],
            });
            if (deployed && source) {
              // The version left serving carries the deploy's tag (a plain secret delete makes an untagged one).
              const release = getTaggedReleaseCommands(source, apiConfigFlag);
              console.log(`\n▶ Release the freeze: a version of the deployed code without ${FREEZE_SECRET}, tagged, then serve it`);
              console.log(`  $ ${release.createVersion}\n`);
              await releaseFreezeTagged({
                createVersion: () => {
                  const output = execSync(release.createVersion, { cwd: apiDir, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
                  process.stdout.write(output);
                  return output;
                },
                deployVersion: (id) => run(release.deployVersion(id), `Serve version ${id} at 100%`, apiDir),
                deployCommand: (id) => `${wranglerCommand()} versions deploy ${id}@100% --yes${apiConfigFlag}`,
                releaseUntagged,
              });
            } else {
              console.log(`\n▶ Release the freeze: delete ${FREEZE_SECRET} on the API Worker`);
              releaseUntagged();
            }
            await awaitObservedRelease({ probe: probeFreeze, ...clock });
            console.log("✓ The API serves ordinary requests again.");
          },
        },
      });
    } finally {
      console.log(`  Receipt (${receipt.outcome}): ${path}`);
    }
    if (migrateOnlyRun && migrationsApplied) {
      console.warn("⚠ --migrate-only: the running API now serves the new schema. `pnpm run deploy` keeps code and schema together under the freeze.");
    }
    return migrationsApplied;
  };

  /** Take a store a failed upgrade left frozen back to before it (scripts/deploy-upgrade.mjs runRollback). */
  const rollbackUpgrade = async () => {
    const receipt = latestReceipt(receipts, receiptDatabase);
    const commands = receipt ? upgradeCommands.rollback(receipt) : [];
    const decision = decideRollback({ receipt, frozen: await probeFreeze(), seenServingAt: readSeenServing(receipts, receiptDatabase), commands });
    if (!decision.ok) {
      console.error(`✗ Rollback refused (${decision.code}): ${decision.message}\n  Nothing was changed.`);
      process.exit(1);
    }
    console.log(`\nRoll back the upgrade of ${receipt.startedAt} (${receipt.migrations.from} to ${receipt.migrations.to}, ${receipt.outcome}). The store is frozen, so nothing written is lost:`);
    for (const command of commands) console.log(`  ${command}`);
    if (!args.includes("--yes")) {
      console.log("\nNothing was changed. Add --yes to run it.");
      return;
    }
    try {
      await runRollback({
        receipt,
        commands,
        steps: {
          now: () => new Date().toISOString(),
          saveReceipt: (next) => writeReceipt(receipts, next),
          // --json: no prompt, and an answer to check (a declined prompt exits 0).
          restore: () => {
            const answer = JSON.parse(execSync(`${pnpm} exec wrangler d1 time-travel restore ${d1Target} --bookmark=${receipt.recoveryPoint.bookmark} --json${d1ConfigFlag}`, {
              cwd: apiDir, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
            }));
            if (!answer?.bookmark) throw new Error("Wrangler did not name the restored bookmark.");
            console.log(`✓ Database restored. To undo it, restore bookmark ${answer.previous_bookmark}.`);
          },
          // No terminal: Wrangler answers yes to its confirmations, the changed freeze secret included.
          rollbackWorker: () => execSync(`${pnpm} exec wrangler rollback ${receipt.apiVersionBefore} --message "Back to before the ${receipt.startedAt} upgrade" --yes${apiConfigFlag}`, {
            cwd: apiDir, stdio: ["ignore", "inherit", "inherit"],
          }),
          servingVersion: () => readApiVersion(),
          freezeState: probeFreeze,
          clearFreeze: () => execSync(`${pnpm} exec wrangler versions secret delete ${FREEZE_SECRET} --message "Clear the freeze from the rolled-back version"${apiConfigFlag}`, {
            cwd: apiDir, stdio: ["ignore", "inherit", "inherit"],
          }),
          awaitRelease: () => awaitObservedRelease({ probe: probeFreeze, sleep, now: () => Date.now() }),
        },
      });
    } catch (error) {
      console.error(`\n✗ Rollback stopped. ${errorMessage(error)}`);
      process.exit(1);
    }
    recordSeenServing(receipts, receiptDatabase, new Date().toISOString());
    console.log("\n✓ Rolled back: the database and the API Worker are as they were before the upgrade, and the store serves.");
    console.log("  Next: pnpm ops:check, then redeploy the storefront from the release that serves now so its cache starts empty.");
  };

  // ── Consent. Anything that changes Cloudflare needs --yes; without it the
  // read-only plan is the answer, so a bare `pnpm run deploy` never deploys.
  const changesCloudflare = !dryRun && !args.includes("--check-upgrade") && !(migrateOnly && local);

  // ── The Cloudflare account: decided before any remote Wrangler call, then
  // pinned in CLOUDFLARE_ACCOUNT_ID, which every Wrangler child inherits and
  // which Wrangler prefers to its config and to its cached account choice.
  // A dry run or a local run calls no remote Wrangler command; an explicit account is still pinned.
  const accountFlagIndex = args.indexOf("--account");
  const accountFlag = accountFlagIndex === -1 ? null : args[accountFlagIndex + 1];
  const accountEnv = process.env.CLOUDFLARE_ACCOUNT_ID || null;
  if (accountFlag) process.env.CLOUDFLARE_ACCOUNT_ID = accountFlag;
  const resolveAccount = () => {
    const account = resolveDeployAccount({
      flag: accountFlag,
      envId: accountEnv,
      accounts: readWranglerAccounts(),
    });
    if (account.ok) process.env.CLOUDFLARE_ACCOUNT_ID = account.id;
    return account;
  };
  /** The account, or exit before anything changes. */
  const requireAccount = () => {
    const account = resolveAccount();
    if (!account.ok) {
      console.error(`✗ Cloudflare account: ${account.message} Nothing was changed.`);
      process.exit(1);
    }
    console.log(`Cloudflare account: ${describeDeployAccount(account)}`);
    return account;
  };

  if (args.includes("--rollback")) {
    if (!guardsRemoteD1 || dryRun || migrateOnly) {
      console.error("✗ --rollback takes a remote D1 store back: it goes with --api-url, without --local, --dry-run, --migrate-only or --only storefront.");
      process.exit(1);
    }
    requireAccount();
    await rollbackUpgrade();
    return;
  }

  const workers = migrateOnly ? [] : requestedTarget ? [requestedTarget] : deployTargets;
  /** A store never gets smaller by accident: a forgotten flag, a new shell, a config that lost a line. */
  const refuseCapacityDrop = () => {
    if (args.includes("--lower-capacity") || host.capacity !== "small") return;
    const drops = workers.map((worker) => capacityDrop({ worker, host, cpuMs: readServingCpuMs(worker, apiConfigFlag) })).filter(Boolean);
    if (drops.length === 0) return;
    for (const drop of drops) console.error(`✗ ${drop}`);
    console.error("  Nothing was changed.");
    process.exit(1);
  };

  /** Where the API runs. A custom config keeps its own placement unless --api-region names one. */
  let placedIn = null;
  const placeApi = () => {
    const flag = args.includes("--api-region") ? args[args.indexOf("--api-region") + 1] : null;
    if (!workers.includes("api") || (customWranglerConfigPath && flag === null)) return null;
    const { region, from } = apiRegion({
      flag, provider: databaseProvider, targetHost: databaseTargetHost,
      readD1: () => execSync(`${pnpm} exec wrangler d1 execute ${d1Target} --remote --json --command ${shellQuote("SELECT 1")}${d1ConfigFlag}`, {
        cwd: apiDir, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
      }),
    });
    placedIn = region;
    return `${region ?? "Cloudflare's choice, from the traffic"} (${from})`;
  };

  if (changesCloudflare && !args.includes("--yes")) {
    const account = resolveAccount();
    let region = "unknown until the account is";
    try {
      if (account.ok) region = placeApi();
    } catch (error) {
      region = `unknown (${errorMessage(error)}) A deploy stops here: name one with --api-region.`;
    }
    printDeployPlan({
      account, region,
      host, migrateOnly, apiUrl, source,
      workers,
      apiName: config.name ?? null,
      readsMigrations: guardsRemoteD1,
      d1Target, d1ConfigFlag, apiConfigFlag,
      allowDirty: args.includes("--allow-dirty"),
    });
    refuseCapacityDrop();
    return;
  }
  if (changesCloudflare) {
    if (!source) {
      console.warn(`⚠ Source: ${describeDeploySource(source)}.`);
    } else if (source.dirty && !args.includes("--allow-dirty")) {
      console.error(`✗ The tree has uncommitted or untracked changes (${source.describe}): commit them, or pass --allow-dirty to ship them tagged ${source.commit}-dirty. Nothing was changed.`);
      process.exit(1);
    } else {
      console.log(`Source: ${describeDeploySource(source)}`);
    }
    requireAccount();
  }

  if (args.includes("--check-upgrade")) {
    if (!guardsRemoteD1 || dryRun) {
      console.error("✗ --check-upgrade reads a remote D1 store: it applies to a D1 deploy of the API, without --local or --dry-run.");
      process.exit(1);
    }
    requireAccount();
    await preflightUpgrade({ readRemote: true });
    console.log("\n✓ Upgrade check complete: nothing was changed.");
    return;
  }

  if (migrateOnly) {
    console.log(`\n🗄  Applying D1 schema migrations → "${dbName}" (${target})\n`);
    if (dryRun) {
      if (!local) await preflightUpgrade({ readRemote: false });
      console.log("DRY RUN: would apply D1 schema migrations.");
      console.log("\n✓ Migration dry run complete.");
      return;
    }

    try {
      if (local) {
        runWithRetry(
          `${pnpm} exec wrangler d1 migrations apply ${dbName} --local${persistFlag} --config wrangler.local.jsonc`,
          `Apply D1 migrations → ${dbName} (local)`,
          apiDir,
        );
      } else {
        await guardedApiDeploy({ migrateOnlyRun: true });
      }
      console.log("\n✓ Migrations applied.");
    } catch (error) {
      if (error instanceof GuardedUpgradeError) console.error(`\n✗ ${error.message}`);
      console.error("\n✗ Migration failed. See errors above.");
      process.exit(1);
    }
    return;
  }

  console.log(
    `\n🚀 ${dryRun ? "Validating deploy for" : "Deploying"} "${config.name}"${requestedTarget ? ` (${requestedTarget} only)` : ""}`
    + (databaseProvider === "d1" ? ` → D1: "${dbName}"` : ` → ${databaseProvider}`)
    + "\n",
  );
  console.log("=".repeat(60));

  // 0. Before anything is built or changed: the upgrade pre-flight. A dry run
  // reads nothing remote; a real deploy refuses here on a diverged database.
  if (guardsRemoteD1) await preflightUpgrade({ readRemote: !dryRun });
  // After the pre-flight: a store that cannot be upgraded hears that first, not a question about its capacity.
  if (changesCloudflare) {
    refuseCapacityDrop();
    try {
      const region = placeApi();
      if (region) console.log(`API region: ${region}`);
    } catch (error) {
      console.error(`✗ The API's region: ${errorMessage(error)} Run it again, or name one with --api-region. Nothing was changed.`);
      process.exit(1);
    }
  }

  let apiShipped = false;
  try {
    // First, so a packed app that cannot ship is named before minutes of checks and builds.
    run("node scripts/plugins.mjs check", "Check the packed apps this store builds in");
    // 1. Typecheck first — catches type mismatches esbuild ignores
    const verified = skipsVerifiedSteps({ skipVerified, dryRun });
    if (verified) {
      console.log("\nℹ Typecheck, dist scan and canary builds skipped (--skip-verified): this job already ran them.");
    } else {
      run(
        getTypecheckCommandForTarget(requestedTarget ?? undefined),
        requestedTarget ? `Typecheck for the ${requestedTarget} deploy` : "Typecheck every workspace",
      );
    }

    if (!requestedTarget || requestedTarget === "api") {
      // A maintainers' consistency proof that runs on every private change; the
      // public export ships without test files, so its deploys rely on that run.
      const routeParityTest = "apps/api/src/runtime/route-family-parity.test.ts";
      if (existsSync(join(root, routeParityTest))) {
        run(
          `${pnpm} exec vitest run ${routeParityTest} --maxWorkers=1`,
          "Verify every API contract route is mounted in the production runtime",
        );
      } else {
        console.log("\nℹ Route mount check skipped: the maintainers' test suite is not in this copy (it runs before every release).");
      }
    }

    if (requestedTarget) {
      buildTarget(requestedTarget);
      checkBuild([requestedTarget], { skipVerified: verified, apiWranglerConfigPath: apiDeployConfigPath });

      if (dryRun) {
        validateDeployBundles([requestedTarget], apiDeployConfigPath, host);
        console.log("\nDRY RUN: skipping database migrations and Worker deploy.");
        console.log(`\n✓ Deploy dry run complete (${requestedTarget}).`);
        return;
      }

      if (requestedTarget === "api" && guardsRemoteD1) {
        await guardedApiDeploy();
      } else {
        const migrationsApplied = requestedTarget === "api"
          ? prepareSelectedProviderSchema()
          : false;

        const targetConfigPath = requestedTarget === "api" ? apiDeployConfigPath : null;
        deployTarget(requestedTarget, targetConfigPath, host, source, placedIn);
        await verifyPostDeployTarget(requestedTarget, config, targetConfigPath, {
          healthOnly,
          deploymentUrls,
          migrationsApplied,
          databaseProvider,
        });
      }
      if (requestedTarget === "api") await reportFirstAdminSetupKey(deploymentUrls?.apiUrl ?? null);
      console.log(`\n✓ Deploy complete (${requestedTarget}).`);
      if (!healthOnly) await reportPrivateMedia(deploymentUrls?.apiUrl ?? null);
      return;
    }

    // 2. Build: all workspaces via Turbo
    run(getSequentialWorkspaceCommand("build"), "Build all workspaces sequentially");
    checkBuild(deployTargets, { skipVerified: verified, apiWranglerConfigPath: apiDeployConfigPath });

    if (dryRun) {
      validateDeployBundles(deployTargets, apiDeployConfigPath, host);
      console.log("\nDRY RUN: skipping database migrations and Worker deploys.");
      console.log(`\n✓ Deploy dry run complete (${deployTargets.join(" + ")}).`);
      return;
    }

    // 3. A remote D1 store is upgraded under the freeze with the API deploy
    // (migrate, deploy, verify, release). External authorities are upgraded
    // only by the frozen control-plane workflow; ordinary deploys prove they
    // are already current without mutating them.
    let migrationsApplied = false;
    if (guardsRemoteD1) {
      migrationsApplied = await guardedApiDeploy();
    } else {
      migrationsApplied = prepareSelectedProviderSchema();
      deployTarget("api", apiDeployConfigPath, host, source, placedIn);
      await verifyPostDeployTarget("api", config, apiDeployConfigPath, { deploymentUrls, migrationsApplied, databaseProvider });
    }

    // 4. The storefront, after the API is verified and released
    apiShipped = true;
    deployTarget("storefront", null, host, source);
    await verifyPostDeployTarget("storefront", config, null, { deploymentUrls, migrationsApplied, databaseProvider });
    await reportFirstAdminSetupKey(deploymentUrls?.apiUrl ?? null);

    console.log(`\n✓ Deploy complete (${deployTargets.join(" + ")}).`);
    await reportPrivateMedia(deploymentUrls?.apiUrl ?? null);
  } catch (error) {
    if (error instanceof GuardedUpgradeError) console.error(`\n✗ ${error.message}`);
    if (apiShipped) {
      console.error(`\n✗ The storefront step failed: ${errorMessage(error)}`);
      console.error("  The API and dashboard are deployed, verified and serving. The storefront is not verified: the store runs on its last version, or on the new one if its upload finished.");
      console.error(`  Fix the cause, then ship only the storefront:\n    ${storefrontOnlyCommand(args, process.env.CLOUDFLARE_ACCOUNT_ID)}`);
      process.exit(1);
    }
    console.error("\n✗ Deploy failed. See errors above.");
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
