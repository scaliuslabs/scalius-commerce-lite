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
