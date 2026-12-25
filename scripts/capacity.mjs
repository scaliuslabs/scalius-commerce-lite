// The host and capacity a deploy targets (docs/HOSTING.md) and the Wrangler config they imply.
//
// `--capacity standard` (or SCALIUS_CAPACITY=standard) is the operator's one choice; the default is small, which fits
// every account. `--host` (or SCALIUS_HOST) names another row of the host's facts; the default is cloudflare. The committed Wrangler configs are the small ones (no `limits`, no `define`; `pnpm check:env`
// enforces it). Any other choice generates a config beside them from the host's facts
// (packages/shared/src/capacity.ts): the CPU limit, the build constants `__SCALIUS_HOST__` and `__SCALIUS_CAPACITY__` the Worker
// reads through `storeLimits()`, and the Worker Loader, so apps install from the dashboard. Live installs are on wherever the host
// supports them and off only by choice (`--no-live-installs`, SCALIUS_LIVE_INSTALLS=0, `pnpm plugin live-installs off`).
import { CAPACITIES, HOST_FACTS } from "../packages/shared/src/capacity.ts";

const RENAMED_FLAGS = {
  "--plan": "--capacity small|standard",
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

/** The value of `flag` in `args`, else of the variable, else the default: one of `words`, or it throws. */
function chosen(words, fallback, flag, variable, args, env) {
  const index = args.findIndex((arg) => arg === flag || arg.startsWith(`${flag}=`));
  if (index === -1 && !env[variable]) return fallback;
  const [value, label] = index === -1 ? [env[variable], variable] : [args[index].includes("=") ? args[index].slice(flag.length + 1) : args[index + 1], flag];
  const word = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!words.includes(word)) throw new Error(`${label} must be one of ${words.join(", ")}, got ${JSON.stringify(value ?? "")}.`);
  return word;
}

/** The flag, else SCALIUS_CAPACITY, else small. Throws on a bad value and on the flags this replaced. */
export function resolveCapacity({ args = [], env = process.env } = {}) {
  const renamed = renamedOption(args, env);
  if (renamed) throw new Error(`${renamed}.`);
  return chosen(CAPACITIES, "small", "--capacity", "SCALIUS_CAPACITY", args, env);
}

/** The host whose facts the store works within. */
export function resolveHostName({ args = [], env = process.env } = {}) {
  return chosen(Object.keys(HOST_FACTS), "cloudflare", "--host", "SCALIUS_HOST", args, env);
}

/** What this run deploys (or serves locally): its host, its capacity, and whether apps can be added while the store runs. */
export function resolveHost({ args = [], env = process.env, lockfile }) {
  const capacity = resolveCapacity({ args, env });
  const name = resolveHostName({ args, env });
  const off = args.includes("--no-live-installs") || env.SCALIUS_LIVE_INSTALLS === "0" || lockfile.liveInstalls === false;
  return { name, capacity, liveInstalls: HOST_FACTS[name][capacity].loadsApps && !off };
}

/** The committed Wrangler configs are for this one: nothing is generated. */
export const isCommittedHost = ({ name, capacity }) => name === "cloudflare" && capacity === "small";

/** `config` for a host; the committed one comes back unchanged. `constants`: the Worker reads its host and capacity (the API does). */
export function withHost(config, host, { constants = true } = {}) {
  if (isCommittedHost(host)) return config;
  const { name, capacity, liveInstalls } = host;
  const { cpuMsSetting } = HOST_FACTS[name][capacity];
  const loaders = (config.worker_loaders ?? []).filter((loader) => loader?.binding !== "LOADER");
  return {
    ...config,
    ...(constants ? { define: { ...config.define, __SCALIUS_HOST__: JSON.stringify(name), __SCALIUS_CAPACITY__: JSON.stringify(capacity) } } : {}),
    ...(cpuMsSetting === null ? {} : { limits: { ...config.limits, cpu_ms: cpuMsSetting } }),
    ...(liveInstalls ? { worker_loaders: [...loaders, { binding: "LOADER" }] } : {}),
  };
}

const RENAMED_CONSTANTS = { __SCALIUS_PLAN__: "define.__SCALIUS_CAPACITY__ (\"small\" or \"standard\")" };

/** A build constant's value: Wrangler takes a JSON literal in a string. */
function constant(config, name) {
  const text = config?.define?.[name];
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * The host a store's own `--wrangler-config` deploys. The Worker runs as small unless the config says otherwise, so a config
 * whose parts do not agree is refused: an old or unknown name, or a CPU limit that belongs to another capacity.
 */
export function customHost(config) {
  for (const [name, now] of Object.entries(RENAMED_CONSTANTS)) {
    if (config?.define?.[name] !== undefined) throw new Error(`The custom Wrangler config sets define.${name}, which nothing reads any more: the store would run as small. Use ${now}.`);
  }
  const name = constant(config, "__SCALIUS_HOST__") ?? "cloudflare";
  const capacity = constant(config, "__SCALIUS_CAPACITY__") ?? "small";
  if (!Object.hasOwn(HOST_FACTS, name)) throw new Error(`The custom Wrangler config sets define.__SCALIUS_HOST__ to ${JSON.stringify(name)}; it must be one of ${Object.keys(HOST_FACTS).join(", ")}.`);
  if (!CAPACITIES.includes(capacity)) throw new Error(`The custom Wrangler config sets define.__SCALIUS_CAPACITY__ to ${JSON.stringify(capacity)}; it must be one of ${CAPACITIES.join(", ")}.`);
  const cpuMs = config?.limits?.cpu_ms;
  const { cpuMsSetting } = HOST_FACTS[name][capacity];
  if (cpuMsSetting === null && cpuMs !== undefined) throw new Error("The custom Wrangler config sets limits.cpu_ms but names no larger capacity, so the store would run as small. Set define.__SCALIUS_CAPACITY__ to \"standard\", or remove limits.cpu_ms.");
  if (cpuMsSetting !== null && !(cpuMs >= cpuMsSetting)) throw new Error(`The custom Wrangler config names ${capacity} capacity: it needs limits.cpu_ms of at least ${cpuMsSetting}.`);
  return { name, capacity, liveInstalls: (config.worker_loaders ?? []).some((loader) => loader?.binding === "LOADER") };
}

/**
 * The highest CPU limit among the versions that serve a Worker now: null when it has none or does not exist yet,
 * undefined when that could not be read. `run` gives a read-only Wrangler command's `{ ok, output }`.
 */
export function servingCpuMs(run) {
  const listed = run("deployments list --json");
  // Cloudflare's codes for a Worker that does not exist: the first deploy.
  if (!listed.ok) return /\[code: (?:10007|10090)\]/.test(listed.output) ? null : undefined;
  try {
    const deployments = JSON.parse(listed.output);
    if (!Array.isArray(deployments)) return undefined;
    const latest = deployments.reduce((last, next) => (!last || new Date(next.created_on) > new Date(last.created_on) ? next : last), null);
    let highest = null;
    for (const { version_id: id } of latest?.versions ?? []) {
      const viewed = run(`versions view ${id} --json`);
      if (!viewed.ok) return undefined;
      const { resources } = JSON.parse(viewed.output);
      if (!resources) return undefined;
      highest = Math.max(highest ?? 0, resources.script_runtime?.limits?.cpu_ms ?? 0) || null;
    }
    return highest;
  } catch {
    return undefined;
  }
}

/**
 * Why this deploy would make a running store smaller, or may, or null. `cpuMs` is `servingCpuMs`: every deploy above
 * small sets a CPU limit, under any flag this script ever had, and small accounts accept none.
 */
export function capacityDrop({ worker, cpuMs, host }) {
  if (cpuMs === null || HOST_FACTS[host.name][host.capacity].cpuMsSetting !== null) return null;
  if (cpuMs === undefined) {
    return `Cloudflare did not say how much CPU the ${worker} Worker that serves now may use, so this small deploy could make the store smaller.`
      + " Run it again, add --capacity standard if the store has it, or --lower-capacity to deploy small all the same.";
  }
  return `The ${worker} Worker that serves now has a CPU limit of ${cpuMs} ms, so it is above small capacity; this deploy would run it as small: about one message a minute, one maintenance job a minute, and shorter lists.`
    + " Add --capacity standard, or --lower-capacity if the store is meant to get smaller.";
}

/** What a committed Wrangler config must leave to the deploy. Returns problems. */
export function committedCapacityProblems(configPath, config) {
  const problems = [];
  if (config?.limits !== undefined) {
    problems.push(`${configPath} declares limits. The committed config is the small one, and a small account refuses limits.cpu_ms: a deploy with --capacity adds it.`);
  }
  for (const [constant, flag] of [["__SCALIUS_CAPACITY__", "--capacity"], ["__SCALIUS_HOST__", "--host"]]) {
    if (config?.define?.[constant] !== undefined) problems.push(`${configPath} defines ${constant}. It is decided at deploy time (${flag}), never committed.`);
  }
  return problems;
}
