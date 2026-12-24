// The capacity a deploy targets (docs/HOSTING.md) and the Wrangler config it implies.
//
// `--capacity standard` (or SCALIUS_CAPACITY=standard) is the operator's one choice; the default is small, which fits
// every account. The committed Wrangler configs are the small ones (no `limits`, no `define`; `pnpm check:env`
// enforces it). Any other capacity generates a config beside them from the host's facts
// (packages/shared/src/capacity.ts): the CPU limit, the build constant `__SCALIUS_CAPACITY__` the Worker reads through
// `storeLimits()`, and the Worker Loader, so apps install from the dashboard. Live installs are on wherever the host
// supports them and off only by choice (`--no-live-installs`, SCALIUS_LIVE_INSTALLS=0, `pnpm plugin live-installs off`).
import { CAPACITIES, HOST_FACTS } from "../packages/shared/src/capacity.ts";

const RENAMED_FLAGS = {
  "--plan": "--capacity small|standard|large",
  "--plugin-sandbox": "--capacity standard (live installs are on by default there; --no-live-installs turns them off)",
};
const RENAMED_ENV = { SCALIUS_PLAN: "SCALIUS_CAPACITY", SCALIUS_PLUGIN_SANDBOX: "SCALIUS_LIVE_INSTALLS (0 turns live installs off)" };

/** Names the new spelling of a flag or variable that no longer exists, or null. */
export function renamedOption(args = [], env = {}) {
  for (const arg of args) {
    const flag = arg.split("=")[0];
    if (Object.hasOwn(RENAMED_FLAGS, flag)) return `${flag} is gone; use ${RENAMED_FLAGS[flag]}`;
  }
  for (const [name, now] of Object.entries(RENAMED_ENV)) if (env[name]) return `${name} is gone; use ${now}`;
  return null;
}

export function parseCapacity(value, label) {
  const capacity = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!CAPACITIES.includes(capacity)) throw new Error(`${label} must be one of ${CAPACITIES.join(", ")}, got ${JSON.stringify(value ?? "")}.`);
  return capacity;
}

/** The flag, else SCALIUS_CAPACITY, else small. Throws on a bad value and on the flags this replaced. */
export function resolveCapacity({ args = [], env = process.env } = {}) {
  const renamed = renamedOption(args, env);
  if (renamed) throw new Error(`${renamed}.`);
  const index = args.findIndex((arg) => arg === "--capacity" || arg.startsWith("--capacity="));
  if (index !== -1) return parseCapacity(args[index].includes("=") ? args[index].slice("--capacity=".length) : args[index + 1], "--capacity");
  return env.SCALIUS_CAPACITY ? parseCapacity(env.SCALIUS_CAPACITY, "SCALIUS_CAPACITY") : "small";
}

/** What this run deploys (or serves locally): its capacity, and whether apps can be added while the store runs. */
export function resolveHost({ args = [], env = process.env, lockfile }) {
  const capacity = resolveCapacity({ args, env });
  const off = args.includes("--no-live-installs") || env.SCALIUS_LIVE_INSTALLS === "0" || lockfile.liveInstalls === false;
  return { capacity, liveInstalls: HOST_FACTS.cloudflare[capacity].loadsApps && !off };
}

/** `config` for a host. Small is the committed config, unchanged. `constant`: the Worker reads its capacity (the API does). */
export function withHost(config, { capacity, liveInstalls }, { constant = true } = {}) {
  if (capacity === "small") return config;
  const loaders = (config.worker_loaders ?? []).filter((loader) => loader?.binding !== "LOADER");
  return {
    ...config,
    ...(constant ? { define: { ...config.define, __SCALIUS_CAPACITY__: JSON.stringify(capacity) } } : {}),
    limits: { ...config.limits, cpu_ms: HOST_FACTS.cloudflare[capacity].cpuMsSetting },
    ...(liveInstalls ? { worker_loaders: [...loaders, { binding: "LOADER" }] } : {}),
  };
}

/** What a committed Wrangler config must leave to the deploy. Returns problems. */
export function committedCapacityProblems(configPath, config) {
  const problems = [];
  if (config?.limits !== undefined) {
    problems.push(`${configPath} declares limits. The committed config is the small one, and a small account refuses limits.cpu_ms: a deploy with --capacity adds it.`);
  }
  if (config?.define?.__SCALIUS_CAPACITY__ !== undefined) {
    problems.push(`${configPath} defines __SCALIUS_CAPACITY__. The capacity is decided at deploy time (--capacity), never committed.`);
  }
  return problems;
}
