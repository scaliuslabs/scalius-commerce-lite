#!/usr/bin/env node

import { readFileSync, readdirSync } from "node:fs";
import { relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { committedPlacementProblems } from "./api-region.mjs";
import { committedCapacityProblems } from "./capacity.mjs";

const root = resolve(import.meta.dirname, "..");

// The only Wrangler `vars` entry any config may declare: the dev-only mailbox
// sink in apps/api/wrangler.local.jsonc. Every other runtime value is either an
// installed secret or a dashboard Platform setting (GET /api/v1/platform).
export const ALLOWED_WRANGLER_VARS = Object.freeze({
  // The address the store's own email sender writes from: it belongs to the deployment, like the EMAIL binding beside it.
  "apps/api/wrangler.jsonc": Object.freeze(["EMAIL_FROM"]),
  "apps/api/wrangler.local.jsonc": Object.freeze(["EMAIL_FROM", "LOCAL_MAILPIT_URL"]),
});

// The resources a store needs: one R2 bucket, two rate limiters, no KV
// namespace (the relational provider and the Cache API hold what KV once did)
// and no queue (durable rows drained after each write and by the every-minute
// cron replace them). Other users share these by key prefix; a new binding of
// these kinds needs an explicit architecture decision.
// Images: no Cloudflare Images binding. Transformations are billed per unique
// image and add a Cloudflare product to set up; renditions are encoded by the
// dashboard browser pipeline (or the CLI), never by a Worker.
// Durable Objects: only the realtime hub (WebSockets on Workers need one;
// docs/ARCHITECTURE.md, "Realtime hub"). It must be SQLite-backed, which is
// what small capacity allows.
export const ALLOWED_RESOURCE_BINDINGS = Object.freeze({
  kv_namespaces: Object.freeze([]),
  r2_buckets: Object.freeze(["BUCKET"]),
  ratelimits: Object.freeze(["RL_STRICT", "RL_STANDARD"]),
  queue_producers: Object.freeze([]),
  queue_consumers: Object.freeze([]),
  durable_objects: Object.freeze(["REALTIME_HUB"]),
  images: Object.freeze([]),
});

/** Durable Object classes a config may create; each must be a SQLite class (small capacity has no KV-backed objects). */
export const ALLOWED_DURABLE_OBJECT_CLASSES = Object.freeze({ REALTIME_HUB: "RealtimeHub" });

export function collectDurableObjectViolations(configPath, config) {
  const errors = [];
  const sqliteClasses = new Set();
  const deleted = new Set();
  for (const migration of config?.migrations ?? []) {
    for (const name of migration.new_sqlite_classes ?? []) sqliteClasses.add(name);
    for (const name of migration.deleted_classes ?? []) deleted.add(name);
    if ((migration.new_classes ?? []).length > 0) {
      errors.push(`${configPath} migration ${migration.tag} creates KV-backed Durable Object classes; use new_sqlite_classes (small capacity).`);
    }
  }
  for (const binding of config?.durable_objects?.bindings ?? []) {
    const expected = ALLOWED_DURABLE_OBJECT_CLASSES[binding.name];
    if (expected && binding.class_name !== expected) {
      errors.push(`${configPath} binds ${binding.name} to ${binding.class_name}; it must be ${expected}.`);
    }
    if (binding.script_name) {
      errors.push(`${configPath} binds ${binding.name} to another Worker; the hub lives in this Worker.`);
    }
    if (!sqliteClasses.has(binding.class_name) || deleted.has(binding.class_name)) {
      errors.push(`${configPath} binds ${binding.name} without a live new_sqlite_classes migration for ${binding.class_name}.`);
    }
  }
  return errors;
}

export function collectResourceBindingViolations(configPath, config) {
  const declared = {
    kv_namespaces: (config?.kv_namespaces ?? []).map((entry) => entry.binding),
    r2_buckets: (config?.r2_buckets ?? []).map((entry) => entry.binding),
    ratelimits: (config?.ratelimits ?? []).map((entry) => entry.name),
    queue_producers: (config?.queues?.producers ?? []).map((entry) => entry.binding),
    queue_consumers: (config?.queues?.consumers ?? []).map((entry) => entry.queue),
    durable_objects: (config?.durable_objects?.bindings ?? []).map((entry) => entry.name),
    images: config?.images?.binding ? [config.images.binding] : [],
  };
  return Object.entries(declared).flatMap(([kind, names]) => {
    const extra = sorted(names.filter((name) => !ALLOWED_RESOURCE_BINDINGS[kind].includes(name)));
    return extra.length === 0 ? [] : [
      `${configPath} declares ${kind} ${extra.join(", ")}. `
      + (kind === "images"
        ? `A Worker has no Images binding (billed per unique transformation); the dashboard browser and the CLI encode renditions.`
        : ALLOWED_RESOURCE_BINDINGS[kind].length === 0
        ? `A store has none of these; keep the work in durable rows instead.`
        : `Only ${ALLOWED_RESOURCE_BINDINGS[kind].join(", ")} may exist; share them by key prefix instead.`),
    ];
  });
}

/**
 * What each limiter counts to in 60 s. `RL_STANDARD` is in units: a call costs
 * 6,000 / its budget a minute (apps/api/src/utils/rate-limit.ts), so a config
 * that still says 60 calls would allow about one call a minute.
 */
export const RATE_LIMITS = Object.freeze({ RL_STRICT: 5, RL_STANDARD: 6_000 });

export function collectRateLimitViolations(configPath, config) {
  return (config?.ratelimits ?? []).flatMap(({ name, simple }) => {
    const limit = RATE_LIMITS[name];
    return limit === undefined || (simple?.limit === limit && simple?.period === 60) ? [] : [
      `${configPath} gives ${name} "simple": ${JSON.stringify(simple)}; it must be { "limit": ${limit}, "period": 60 }`
      + `${name === "RL_STANDARD" ? ", counted in units, not calls: a lower limit refuses nearly every caller" : ""}.`,
    ];
  });
}

// Every public API and storefront cache key carries the Worker version beside
// the store's cache generation (`readWorkerVersion` in
// @scalius/shared/cache-generation), so a deploy never serves the previous
// code's payloads. Without the binding those caches are silently off.
export const WORKER_VERSION_BINDING = "CF_VERSION_METADATA";

export function collectVersionMetadataViolations(configPath, config) {
  return config?.version_metadata?.binding === WORKER_VERSION_BINDING ? [] : [
    `${configPath} must declare "version_metadata": { "binding": "${WORKER_VERSION_BINDING}" }; `
    + "public cache keys include the Worker version so a deploy never serves the previous code's payloads.",
  ];
}

/**
 * Workers Cache stays off: a hit runs no code, so it could serve a response
 * no dependency proof validated, and once on it bills even Worker-to-Worker
 * calls. It is off unless a config names it, so a config names none: no
 * top-level `cache` (every entrypoint inherits it) and no entrypoint `cache`.
 */
export function collectWorkersCacheViolations(configPath, config) {
  const named = [
    ...(config?.cache !== undefined ? ["the top-level \"cache\""] : []),
    ...Object.entries(config?.exports ?? {})
      .filter(([, entry]) => entry?.cache !== undefined)
      .map(([name]) => `the ${name} entrypoint's "cache"`),
  ];
  return named.length === 0 ? [] : [
    `${configPath} configures Workers Cache (${named.join(", ")}); remove it so every public hit validates dependencies.`,
  ];
}

export const apps = [
  {
    name: "api",
    configs: ["apps/api/wrangler.jsonc", "apps/api/wrangler.local.jsonc"],
    // One Env declaration per Worker. apps/api/src/hono-env.d.ts only augments
    // Hono's ContextVariableMap and references this same global Env.
    envFiles: ["apps/api/src/env.d.ts"],
    envScanDir: "apps/api/src",
    extraEnv: [
      // Installed secrets.
      "SCALIUS_SECRET",
      "CREDENTIAL_ENCRYPTION_KEY",
      // Optional: the store's own limits (packages/shared/src/capacity.ts).
      "SCALIUS_LIMITS",
      // Optional: settings the host fixes over the saved ones (packages/core/src/settings-store/fixed-settings.ts).
      "SCALIUS_SETTINGS",
      // Optional: the address EMAIL writes from (packages/core/src/integrations/email/settings.ts).
      "EMAIL_FROM",
      // Optional non-D1 relational provider selection.
      "DATABASE_PROVIDER",
      "TURSO_DATABASE_URL",
      "TURSO_AUTH_TOKEN",
      "POSTGRES_DATABASE_URL",
      "HYPERDRIVE",
      "POSTGRES_CONNECTION",
      "DATABASE_MIGRATION_FREEZE",
      // Derived at Worker entry from SCALIUS_SECRET (apps/api/src/runtime/runtime-env.ts).
      "BETTER_AUTH_SECRET",
      "JWT_SECRET",
      "API_TOKEN",
      "AGENT_TOKEN_PEPPER",
      "CUSTOMER_SESSION_HASH_KEY",
      "ADMIN_SETUP_TOKEN",
      "FRONT_PROXY_SECRET",
      "IDENTITY_HANDOFF_SECRET",
      // Resolved at Worker entry from dashboard Platform settings.
      "PLATFORM_CONFIG",
      "STOREFRONT_URL",
      "PUBLIC_API_BASE_URL",
      "BETTER_AUTH_URL",
      "R2_PUBLIC_URL",
      "CDN_DOMAIN_URL",
      "CUSTOMER_AUTH_COOKIE_DOMAIN",
      "CORS_ALLOWED_ORIGINS",
      // Local development only (apps/api/wrangler.local.jsonc vars).
      "LOCAL_MAILPIT_URL",
    ],
    // Operator-enabled bindings: declared optional in Env, absent from the
    // committed configs (small capacity deploys unchanged) and added only to a
    // generated deploy/dev config (`pnpm plugin wrangler-config`).
    optionalBindings: [
      // The Worker Loader that runs added apps (live installs).
      "LOADER",
    ],
  },
  {
    name: "storefront",
    configs: ["apps/storefront/wrangler.jsonc"],
    envFiles: ["apps/storefront/src/env.d.ts"],
    envScanDir: "apps/storefront/src",
    extraEnv: ["SCALIUS_SECRET"],
  },
];

function readText(path) {
  return readFileSync(resolve(root, path), "utf8");
}

/** Repo-relative paths of every `.d.ts` file under `dir`. */
function listDeclarationFiles(dir) {
  const entries = readdirSync(resolve(root, dir), {
    withFileTypes: true,
    recursive: true,
  });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".d.ts"))
    .map((entry) => `${relative(root, resolve(entry.parentPath ?? entry.path, entry.name))}`);
}

function stripJsonc(input) {
  let output = "";
  let inString = false;
  let quote = "";
  let escaped = false;

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    const next = input[index + 1];

    if (inString) {
      output += char;
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === quote) {
        inString = false;
        quote = "";
      }
      continue;
    }

    if (char === "\"" || char === "'") {
      inString = true;
      quote = char;
      output += char;
      continue;
    }

    if (char === "/" && next === "/") {
      while (index < input.length && input[index] !== "\n") index += 1;
      output += "\n";
      continue;
    }

    if (char === "/" && next === "*") {
      index += 2;
      while (
        index < input.length &&
        !(input[index] === "*" && input[index + 1] === "/")
      ) {
        if (input[index] === "\n") output += "\n";
        index += 1;
      }
      index += 1;
      continue;
    }

    output += char;
  }

  return output.replace(/,\s*([}\]])/g, "$1");
}

function collectConfigNames(config) {
  const names = new Set(Object.keys(config.vars ?? {}));

  function visit(value) {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }

    if (!value || typeof value !== "object") return;

    if (typeof value.binding === "string") {
      names.add(value.binding);
    }

    for (const child of Object.values(value)) {
      visit(child);
    }
  }

  visit(config);

  for (const binding of config.durable_objects?.bindings ?? []) {
    if (typeof binding.name === "string") {
      names.add(binding.name);
    }
  }

  for (const binding of config.send_email ?? []) {
    if (typeof binding.name === "string") {
      names.add(binding.name);
    }
  }

  for (const binding of config.ratelimits ?? []) {
    if (typeof binding.name === "string") {
      names.add(binding.name);
    }
  }

  return names;
}

/**
 * Wrangler `vars` are forbidden: URLs and other runtime configuration are
 * dashboard Platform settings, and secrets are installed with
 * `wrangler secret put`. Returns one message per offending config.
 */
export function collectWranglerVarsViolations(configPath, config) {
  const allowed = new Set(ALLOWED_WRANGLER_VARS[configPath] ?? []);
  const declared = Object.keys(config?.vars ?? {});
  const forbidden = sorted(declared.filter((name) => !allowed.has(name)));
  if (forbidden.length === 0) return [];

  const allowedNote = allowed.size > 0
    ? ` Only ${sorted(allowed).join(", ")} may stay in this file.`
    : "";
  return [
    `${configPath} declares Wrangler vars ${forbidden.join(", ")}. `
    + "Wrangler vars are not read: configure URLs, cookie domain, and CORS origins "
    + "in the dashboard (Settings > Store details > Web addresses, served by GET /api/v1/platform) "
    + "and install secrets with `wrangler secret put`."
    + allowedNote,
  ];
}

function extractBalancedBlock(source, startIndex) {
  let depth = 0;
  let inString = false;
  let quote = "";
  let escaped = false;

  for (let index = startIndex; index < source.length; index += 1) {
    const char = source[index];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === quote) {
        inString = false;
        quote = "";
      }
      continue;
    }

    // A comment's apostrophe or brace opens nothing.
    const comment = char === "/" ? { "/": "\n", "*": "*/" }[source[index + 1]] : undefined;
    if (comment) {
      const end = source.indexOf(comment, index + 2);
      if (end < 0) break;
      index = end + comment.length - 1;
      continue;
    }

    if (char === "\"" || char === "'" || char === "`") {
      inString = true;
      quote = char;
      continue;
    }

    if (char === "{") {
      depth += 1;
      continue;
    }

    if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(startIndex + 1, index);
      }
    }
  }

  throw new Error("Unclosed Env block");
}

function extractEnvBlocks(source) {
  const blocks = [];
  const patterns = [
    /interface\s+Env\s*{/g,
    /type\s+Env\s*=\s*{/g,
    // Wrangler 4 emits bindings into a generated base interface and has the
    // public Env interface extend it. Read that generated source of truth
    // instead of forcing deployable Workers back to hand-written Env blocks.
    /interface\s+__BaseEnv_[A-Za-z_$][A-Za-z0-9_$]*\s*{/g,
  ];

  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const start = source.indexOf("{", match.index);
      blocks.push(extractBalancedBlock(source, start));
    }
  }

  return blocks;
}

function extractEnvNames(source) {
  const names = new Set();

  for (const block of extractEnvBlocks(source)) {
    for (const line of block.split("\n")) {
      const match = line.match(
        /^\s*(?:readonly\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\??\s*:/,
      );
      if (match) {
        names.add(match[1]);
      }
    }
  }

  return names;
}

function sorted(values) {
  return [...values].sort((a, b) => a.localeCompare(b));
}

/**
 * A Worker declares its Cloudflare bindings in exactly one file. A second
 * `Env` interface or type alias anywhere else in the same Worker silently
 * drifts from the first, so fail closed on it.
 */
export function collectDuplicateEnvDeclarations(app, {
  readTextImpl = readText,
  listDeclarationFilesImpl = listDeclarationFiles,
} = {}) {
  if (!app.envScanDir) return [];
  const declared = new Set(app.envFiles);
  const offenders = listDeclarationFilesImpl(app.envScanDir)
    .filter((path) => !declared.has(path))
    .filter((path) => extractEnvBlocks(readTextImpl(path)).length > 0);

  return sorted(offenders).map((path) => (
    `${app.name}:${path} declares a second Env block. `
    + `Keep exactly one Env declaration per Worker (${app.envFiles.join(", ")}) `
    + "and reference that global Env instead of redeclaring it."
  ));
}

export function runWorkerEnvCheck({ readTextImpl = readText } = {}) {
  const errors = [];
  let checkedEnvFileCount = 0;
  const readJsoncWith = (path) => JSON.parse(stripJsonc(readTextImpl(path)));

  for (const app of apps) {
    const expected = new Set();

    for (const configPath of app.configs) {
      const config = readJsoncWith(configPath);
      errors.push(...collectVersionMetadataViolations(configPath, config));
      errors.push(...collectWorkersCacheViolations(configPath, config));
      // The committed configs are the small capacity config; standard capacity is a deploy-time profile.
      errors.push(...committedCapacityProblems(configPath, config), ...committedPlacementProblems(configPath, config));
      errors.push(...collectWranglerVarsViolations(configPath, config));
      errors.push(...collectResourceBindingViolations(configPath, config));
      errors.push(...collectDurableObjectViolations(configPath, config));
      errors.push(...collectRateLimitViolations(configPath, config));
      for (const name of collectConfigNames(config)) {
        expected.add(name);
      }
    }

    const optional = new Set(app.optionalBindings ?? []);
    for (const name of optional) {
      if (expected.has(name)) {
        errors.push(`${app.name}: ${name} is operator-enabled; keep it out of the committed Wrangler configs (pnpm plugin wrangler-config adds it).`);
      }
    }
    const allowed = new Set([...expected, ...app.extraEnv, ...optional]);
    errors.push(...collectDuplicateEnvDeclarations(app, { readTextImpl }));

    for (const envPath of app.envFiles) {
      checkedEnvFileCount += 1;
      const actual = extractEnvNames(readTextImpl(envPath));
      const missing = sorted([...expected].filter((name) => !actual.has(name)));
      const extra = sorted([...actual].filter((name) => !allowed.has(name)));
      const label = `${app.name}:${relative(root, resolve(root, envPath))}`;

      if (missing.length > 0) {
        errors.push(`${label} is missing Wrangler names: ${missing.join(", ")}`);
      }

      if (extra.length > 0) {
        errors.push(`${label} declares names not present in Wrangler configs or the explicit secret/override allowlist: ${extra.join(", ")}`);
      }
    }
  }

  return { errors, checkedEnvFileCount };
}

export { collectConfigNames, extractEnvBlocks, extractEnvNames, stripJsonc };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { errors, checkedEnvFileCount } = runWorkerEnvCheck();

  if (errors.length > 0) {
    console.error("Worker Env check failed:");
    for (const error of errors) {
      console.error(`- ${error}`);
    }
    process.exit(1);
  }

  console.log(
    `Worker Env OK: checked ${apps.length} apps, ${checkedEnvFileCount} Env declaration files.`,
  );
}
