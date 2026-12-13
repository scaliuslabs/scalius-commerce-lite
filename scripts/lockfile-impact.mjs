/**
 * Which npm packages a `pnpm-lock.yaml` change replaced, for `pnpm test:affected`:
 * a test whose record loaded one of them (scripts/test-read-recorder.mjs) runs, and
 * a change to the test toolchain (Vitest, Vite and what they run on) runs everything.
 * Anything this module cannot read says "all".
 */
import YAML from "yaml";

/** @returns {object | undefined} the parsed lockfile, or undefined when it cannot be read. */
export function parseLock(text) {
  if (typeof text !== "string" || text.length === 0) return undefined;
  try {
    const lock = YAML.parse(text);
    return lock && typeof lock === "object" && lock.importers && lock.snapshots ? lock : undefined;
  } catch {
    return undefined;
  }
}

/** `name@1.0.0(peer@2)` to `name@1.0.0`: the `packages:` key of a `snapshots:` key. */
export function packageKey(snapshotKey) {
  const peer = snapshotKey.indexOf("(");
  return peer < 0 ? snapshotKey : snapshotKey.slice(0, peer);
}

/** The snapshot key a dependency entry `name: version` points at, or undefined for a link. */
function snapshotKeyOf(name, version) {
  if (typeof version !== "string" || version.startsWith("link:")) return undefined;
  if (version.startsWith("npm:")) return version.slice(4);
  // A plain version starts with a digit (`5.0.4(vite@8.3.8)` carries its peers); an alias
  // (`typescript7: typescript@7.0.2`) names its target.
  if (/^\d/.test(version)) return `${name}@${version}`;
  return /^(?:@[^/@]+\/)?[^/@]+@/.test(version) ? version : `${name}@${version}`;
}

/**
 * The `name@version` of every package reachable from the snapshot keys, without
 * following a package's peer dependencies (a peer is the host's choice: Vitest
 * lists happy-dom as one, and only a DOM test loads it).
 */
export function closure(lock, keys) {
  const seen = new Set();
  const queue = [...keys];
  while (queue.length > 0) {
    const key = queue.pop();
    if (seen.has(key)) continue;
    seen.add(key);
    const peers = lock.packages?.[packageKey(key)]?.peerDependencies ?? {};
    const snapshot = lock.snapshots?.[key];
    for (const field of ["dependencies", "optionalDependencies"]) {
      for (const [name, version] of Object.entries(snapshot?.[field] ?? {})) {
        if (name in peers) continue;
        const next = snapshotKeyOf(name, version);
        if (next && !seen.has(next)) queue.push(next);
      }
    }
  }
  return new Set([...seen].map(packageKey));
}

/** The snapshot keys of every installed version of the packages the predicate picks by name. */
function keysNamed(lock, pick) {
  return Object.keys(lock.snapshots ?? {}).filter((key) => pick(packageKey(key).replace(/(.)@[^@]*$/, "$1")));
}

/**
 * The packages every test runs on: Vitest, Vite (with its transformer) and the Vitest
 * packages, with esbuild, which Vite can transform with. They load in the main
 * process or before a test's recorder does, so no record names them.
 */
export function toolchainPackages(lock) {
  return closure(lock, keysNamed(lock, (name) => name === "vitest" || name === "vite" || name === "esbuild" || name.startsWith("@vitest/")));
}

/** The packages a test environment (`happy-dom`, `jsdom`) loads before the test: every installed version's closure. */
export function environmentPackages(lock, name) {
  return closure(lock, keysNamed(lock, (candidate) => candidate === name));
}

/**
 * The packages one lockfile replaced: each `name@version` whose `packages:` entry
 * appeared, vanished or changed. A changed peer resolution keeps the package's own
 * files; the peer it now loads is a change of its own.
 * @returns {{ all: boolean, reason?: string, packages: Set<string>, base?: object, head?: object }}
 */
export function packageChanges(baseText, headText) {
  const base = parseLock(baseText);
  const head = parseLock(headText);
  if (!base || !head) return { all: true, reason: "a lockfile could not be read", packages: new Set() };
  for (const field of ["lockfileVersion", "settings", "patchedDependencies"]) {
    if (JSON.stringify(base[field]) !== JSON.stringify(head[field])) {
      return { all: true, reason: `the lockfile ${field} changed`, packages: new Set() };
    }
  }
  const packages = new Set();
  for (const key of new Set([...Object.keys(base.packages ?? {}), ...Object.keys(head.packages ?? {})])) {
    if (JSON.stringify(base.packages?.[key]) !== JSON.stringify(head.packages?.[key])) packages.add(key);
  }
  return { all: false, packages, base, head };
}
