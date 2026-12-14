// What the tests of scripts/contract-lock.mjs share (contract-lock*.test.mjs, split so the slow judges run in
// parallel): temporary repositories at each step of the runbook (seeded, locked and tagged, re-frozen, anchored
// by a signed tag), each built once per test file and copied for every test, and the SSH keys that sign them.
// Importing it isolates the process from this machine's git config, and registers the cleanup hooks.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, expect } from "vitest";
import { FREEZE, FREEZES, GOLDENS_DIR, judgeWithAnchor, LEDGERS, loadJudge, readLock, SEALS, writeAnchorPin, writeLock } from "./contract-lock.mjs";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const READ_BOUNDS = "packages/shared/src/storefront-theme/read-bounds.snapshot.json";
export const CONTRACT_LEDGER = "packages/shared/src/contract/contract.breaks.json";
/** Every test's own directories, removed after it. */
export const roots = [];
/** Each variant's template directory (a promise of `{ dir, data }`), built once per file. */
const templates = new Map();

// Every repository here is a throwaway, and none may read this machine's git config: a release
// signing key in it switches the judge's signature checks on, in this process and in the archived
// judges it spawns (which keep HOME), and an unsigned test tag then anchors nothing.
// Only this checkout is judged with the machine's own config (its release tag's signer is configured there).
const machineEnv = { HOME: process.env.HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
const home = mkdtempSync(join(tmpdir(), "contract-lock-home-"));
const throwawayEnv = { HOME: home, GIT_CONFIG_GLOBAL: undefined, GIT_CONFIG_NOSYSTEM: "1", XDG_CONFIG_HOME: undefined };
function setEnv(values) {
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}
setEnv(throwawayEnv);
export async function withMachineConfig(run) {
  setEnv(machineEnv);
  try {
    return await run();
  } finally {
    setEnv(throwawayEnv);
  }
}

/** Directories of keys and GPG homes, removed after the file. */
export const keyDirs = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

afterAll(async () => {
  for (const template of templates.values()) rmSync((await template).dir, { recursive: true, force: true });
  for (const dir of keyDirs) rmSync(dir, { recursive: true, force: true });
  setEnv(machineEnv);
  rmSync(home, { recursive: true, force: true });
});

export function write(root, path, text) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

export const git = (root, ...args) => execFileSync("git", ["-c", "user.name=lock-test", "-c", "user.email=lock-test@example.invalid", "-c", "tag.gpgSign=false", "-c", "commit.gpgSign=false", ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** A copy of `dir`: a test's own (removed after it), or a template's (removed after the file, with the template). */
function copyOf(dir, { template = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), template ? "contract-lock-template-" : "contract-lock-"));
  if (!template) roots.push(root);
  cpSync(dir, root, { recursive: true, verbatimSymlinks: true });
  return root;
}

/**
 * A variant's template, built once per file by `build` (which returns `{ dir, data }`): copying the judge's modules,
 * committing, locking, signing and judging take seconds per step, and every test of a variant starts from the same tree.
 */
function template(key, build) {
  if (!templates.has(key)) templates.set(key, build());
  return templates.get(key);
}

/** The tree's platform version (the one the lock and the anchor read). */
export function setPlatform(root, version) {
  const text = readFileSync(join(ROOT, "packages/shared/src/plugins/api-version.ts"), "utf8").replace(/SCALIUS_PLATFORM_VERSION = "[^"]+"/, `SCALIUS_PLATFORM_VERSION = "${version}"`);
  write(root, "packages/shared/src/plugins/api-version.ts", text);
}

/** A repository holding every sealed file, the ledgers, one golden and the judge's modules (this checkout's), committed. */
const seeded = ({ untyped = false, platform = FREEZE } = {}) => template(JSON.stringify(["seeded", untyped, platform]), async () => {
  const root = mkdtempSync(join(tmpdir(), "contract-lock-template-"));
  for (const path of SEALS) write(root, path, `${JSON.stringify({ path })}\n`);
  write(root, READ_BOUNDS, `${JSON.stringify({ "$.a max_length": { kind: "max", value: 10 } }, null, 1)}\n`);
  for (const path of LEDGERS) {
    const entry = { snapshot: "./x.json", from: "0011223344556677", change: "x: the field was removed.", reason: "Pre-lock rename." };
    write(root, path, `${JSON.stringify(untyped ? [entry, { ...entry, change: "sdk.a#b: an existing signature changed or gained a required member.", reason: "Additive (Nov 9): a new optional field." }] : [{ ...entry, type: "pre-lock" }], null, 1)}\n`);
  }
  write(root, `${GOLDENS_DIR}/v16/theme.json`, "[]\n");
  // The judge's modules and the lock script with what it imports (the anchor's script runs from the tag).
  for (const path of [...(await loadJudge(ROOT, null)).modules, "scripts/contract-lock.mjs", "packages/shared/src/contract/seals.ts", "packages/shared/src/plugins/versions.ts"]) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    cpSync(join(ROOT, path), join(root, path));
  }
  setPlatform(root, platform);
  // The judged tree's dependencies, as a checkout has them: this checkout's TypeScript.
  mkdirSync(join(root, "node_modules"));
  symlinkSync(join(ROOT, "node_modules/typescript"), join(root, "node_modules/typescript"));
  write(root, ".gitignore", "node_modules/\n");
  git(root, "init", "-q");
  git(root, "add", ".");
  git(root, "commit", "-qm", "seed");
  return { dir: root };
});

export async function repository(options = {}) {
  return copyOf((await seeded(options)).dir);
}

export const locked = (root) => writeLock(root, { allowNoReplay: true, platform: FREEZE });

/** A locked rc.1 tree, tagged with an annotated v2.0.0-rc.1, and (as the runbook does next) its anchor pinned. */
const taggedTemplate = (pin) => template(JSON.stringify(["tagged", pin]), async () => {
  const root = copyOf((await seeded()).dir, { template: true });
  await locked(root);
  git(root, "add", ".");
  git(root, "commit", "-qm", "lock");
  git(root, "tag", "-a", "v2.0.0-rc.1", "-m", "rc.1");
  if (pin) {
    expect((await writeAnchorPin(root)).problems).toEqual([]);
    git(root, "add", ".");
    git(root, "commit", "-qm", "pin the anchor");
  }
  return { dir: root };
});

export async function tagged({ pin = true } = {}) {
  return copyOf((await taggedTemplate(pin)).dir);
}

export const breakPrimary = (root) => write(root, READ_BOUNDS, `${JSON.stringify({ "$.a max_length": { kind: "max", value: 5 } }, null, 1)}\n`);
/** A lock naming the broken snapshot's digest (the forger's lock), committed. */
export async function doctorLock(root) {
  const { lockedFile } = await import("../packages/shared/src/contract/lock.ts");
  const lock = readLock(root);
  lock.seals[READ_BOUNDS] = await lockedFile(readFileSync(join(root, READ_BOUNDS)));
  write(root, "contract.lock.json", `${JSON.stringify(lock, null, 1)}\n`);
}
export const refused = async (root, options = {}) => (await judgeWithAnchor(root, options)).problems;

/** The next freeze release (rc.2): a re-freeze over the rc.1 lock. */
export const NEXT = FREEZES[1];

/** Two SSH signing keys (the owner's, and another this machine also trusts) and the allowed signers file naming both. */
let keys = null;
function signingKeys() {
  if (keys) return keys;
  const dir = mkdtempSync(join(tmpdir(), "contract-lock-keys-"));
  keyDirs.push(dir);
  const make = (name) => {
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", join(dir, name)]);
    return { key: join(dir, name), pub: readFileSync(join(dir, `${name}.pub`), "utf8").trim() };
  };
  const owner = make("owner");
  const other = make("other");
  writeFileSync(join(dir, "allowed"), `lock-test@example.invalid ${owner.pub}\nlock-test@example.invalid ${other.pub}\n`);
  keys = { owner, other, allowed: join(dir, "allowed") };
  return keys;
}

/** A key's signer as the pin names it (`ssh:SHA256:…`), as its owner reads it from the public key. */
export const signerOf = (who) => `ssh:${execFileSync("ssh-keygen", ["-l", "-f", `${signingKeys()[who].key}.pub`], { encoding: "utf8" }).split(" ")[1]}`;

/** Configures this repository to sign (and verify) tags with SSH, by `who`'s key. */
export function signWith(root, who = "owner") {
  const { allowed, [who]: key } = signingKeys();
  git(root, "config", "gpg.format", "ssh");
  git(root, "config", "user.signingkey", key.key);
  git(root, "config", "gpg.ssh.allowedSignersFile", allowed);
}

/** A replay bundle built against `release`, frozen (the runbook's Re-freeze, step 2). */
export function replayAt(root, release) {
  const set = "apps/api/src/plugins/testing/replay";
  const listed = existsSync(join(root, set, "replay.json")) ? JSON.parse(readFileSync(join(root, set, "replay.json"), "utf8")).bundles : [];
  const version = `1.0.${listed.length}`;
  const bundle = { file: `acme.app-${version}.zip`, id: "acme.app", version, sha256: "0".repeat(64), builtAgainst: release };
  write(root, `${set}/replay.json`, `${JSON.stringify({ bundles: [...listed, bundle] }, null, 1)}\n`);
  write(root, `${set}/${bundle.file}`, `zip ${version}\n`);
  write(root, `${set}/expected/acme.app-${version}@${release}.json`, "{}\n");
}

/** Re-freezes a pinned rc.1 tree in place (the runbook's Re-freeze, steps 0 to 3); `before` runs on the bumped tree, ahead of the write. */
async function refreeze(root, before) {
  setPlatform(root, NEXT);
  replayAt(root, NEXT);
  await before?.(root);
  git(root, "add", "-A");
  git(root, "commit", "-qm", `release ${NEXT}`);
  const written = await writeLock(root, { platform: NEXT });
  expect(written.problems).toEqual([]);
  git(root, "add", "-A");
  git(root, "commit", "-qm", `re-freeze at ${NEXT}`);
  return written;
}

const refrozenTemplate = () => template("refrozen", async () => {
  const root = copyOf((await taggedTemplate(true)).dir, { template: true });
  return { dir: root, data: await refreeze(root) };
});

/**
 * A pinned rc.1 tree bumped to the next freeze release, its replay frozen there, and re-frozen, committed: the
 * commit that replaces the lock. `before` runs on the bumped tree, ahead of the write (such a tree is built for its test).
 */
export async function refrozen({ before } = {}) {
  if (before) {
    const root = await tagged();
    return { root, written: await refreeze(root, before) };
  }
  const { dir, data } = await refrozenTemplate();
  return { root: copyOf(dir), written: data };
}

/** The owner's steps after a re-freeze commit: the signed tag, then the pin in the next commit. */
export async function anchorNext(root, release = NEXT) {
  signWith(root);
  git(root, "tag", "-s", `v${release}`, "-m", release);
  expect((await writeAnchorPin(root, { signer: signerOf("owner") })).problems).toEqual([]);
  git(root, "add", ".");
  git(root, "commit", "-qm", "pin the new anchor");
}

/** A re-frozen tree anchored by the owner's signed tag and its pin (`refrozen`, then `anchorNext`). */
export async function anchored() {
  const { dir } = await template("anchored", async () => {
    const root = copyOf((await refrozenTemplate()).dir, { template: true });
    await anchorNext(root);
    return { dir: root };
  });
  return copyOf(dir);
}
