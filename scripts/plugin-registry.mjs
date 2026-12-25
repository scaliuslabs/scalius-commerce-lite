// Registry authoring and installs for `pnpm plugin` (packages/plugin-sdk/docs/apps.md,
// "Registry"). The signed format lives in packages/shared/src/plugins/registry.ts;
// this file only calls it, it never re-implements signing or verifying.
//
// - keygen:  an Ed25519 signing key for a developer;
// - pack:    `dist/` plus `signature.json` and a `<id>-<version>.zip` upload package;
// - index:   a static registry folder (index.json + each release's files);
// - install: download one release from a registry, check its SHA-256 and
//            signature, and write it as a local package that `pnpm plugin add`
//            then bundles (the small capacity install path).

import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";
import { loadPluginContract, packPlugin, pluginPackageDir, readLockfile } from "./plugin-build.mjs";
import { CLI, loadRegistryContract } from "./plugin-host.mjs";
import { installedOrigin, PACKAGE_DECLARATION, requirePackage, writePackageRecord } from "./plugin-package.mjs";
// A package's sizes and file count are the store's own (readPluginPackageZip): a package that packs is one a store accepts.
import { PLUGIN_PACKAGE_FILE_MAX_BYTES, PLUGIN_PACKAGE_MAX_BYTES, PLUGIN_PACKAGE_MAX_ENTRIES } from "../packages/shared/src/plugins/package-limits.ts";

export { loadRegistryContract };

// ── Arguments ────────────────────────────────────────────────────────────

const VALUE_FLAGS = new Set(["--dir", "--key", "--developer", "--out", "--name", "--base-url", "--registry", "--version", "--plan", "--fixture", "--store", "--scalius", "--previous"]);

/** Splits `pnpm plugin` arguments into positionals and flags, so a flag's value is never mistaken for a path. */
export function parseCommandArgs(args) {
  const positional = [];
  const flags = new Map();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg.startsWith("--")) {
      if (VALUE_FLAGS.has(arg)) {
        const value = args[index + 1];
        if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value.`);
        flags.set(arg, value);
        index += 1;
      } else {
        flags.set(arg, true);
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

/** A path the user typed, relative to where they ran `pnpm plugin` (pnpm sets INIT_CWD). */
export function userPath(path, env = process.env) {
  return resolve(env.INIT_CWD || process.cwd(), path);
}

/**
 * A path as the user should read it: relative to the folder they ran the
 * command in when it is inside it, otherwise absolute (never a climb of
 * `../../..` out to /tmp).
 */
export function shownPath(path, env = process.env) {
  const absolute = resolve(path);
  const shown = relative(env.INIT_CWD || process.cwd(), absolute);
  if (shown === "") return ".";
  return shown.startsWith("..") || isAbsolute(shown) ? absolute : shown;
}

// ── Contract ─────────────────────────────────────────────────────────────

const sha256Of = (bytes) => createHash("sha256").update(bytes).digest("hex");

// ── Keys ─────────────────────────────────────────────────────────────────

function toPem(der) {
  const body = Buffer.from(der).toString("base64").match(/.{1,64}/g).join("\n");
  return `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`;
}

/** Writes a new Ed25519 signing key to `<outDir>/signing-key.pem` (mode 0600) and returns its public half. */
export async function generateSigningKey(outDir) {
  const registry = await loadRegistryContract();
  const keyFile = join(outDir, "signing-key.pem");
  if (existsSync(keyFile)) throw new Error(`${keyFile} already exists; it was not overwritten.`);
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64");
  mkdirSync(outDir, { recursive: true });
  writeFileSync(keyFile, toPem(pkcs8), { mode: 0o600 });
  chmodSync(keyFile, 0o600);
  return { keyFile, publicKey, keyId: await registry.pluginKeyId(publicKey) };
}

/** The key file `--key` names: the PEM itself, or the folder `keygen` wrote it into (`<folder>/signing-key.pem`). */
export function signingKeyFile(path) {
  try {
    return statSync(path).isDirectory() ? join(path, "signing-key.pem") : path;
  } catch {
    return path;
  }
}

/** Reads a PKCS#8 PEM signing key (a file, or the folder keygen wrote): the signing CryptoKey, its base64 raw public key and its key id. */
export async function readSigningKey(keyPath) {
  const registry = await loadRegistryContract();
  const pemPath = signingKeyFile(keyPath);
  let pem;
  try {
    pem = readFileSync(pemPath, "utf8");
  } catch {
    throw new Error(`Cannot read the signing key ${pemPath}. Make one with: ${CLI} keygen <folder>`);
  }
  let privateKey;
  let publicKey;
  try {
    const der = Buffer.from(pem.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, ""), "base64");
    privateKey = await crypto.subtle.importKey("pkcs8", der, { name: "Ed25519" }, false, ["sign"]);
    const jwk = createPublicKey(createPrivateKey(pem)).export({ format: "jwk" });
    publicKey = Buffer.from(jwk.x, "base64url").toString("base64");
  } catch {
    throw new Error(`${pemPath} is not an Ed25519 private key in PKCS#8 PEM form (the file ${CLI} keygen writes).`);
  }
  return { privateKey, publicKey, keyId: await registry.pluginKeyId(publicKey) };
}

// ── ZIP ──────────────────────────────────────────────────────────────────

const ZIP_TIME = 0; // 00:00:00
const ZIP_DATE = (1 << 5) | 1; // 1980-01-01, so the same files always make the same bytes

/**
 * A ZIP archive of `files` (`[path, bytes]` pairs): stored or deflated
 * entries, no ZIP64, no extra fields. What apps/api/src/plugins/package-zip.ts
 * reads.
 */
export function writeZip(files) {
  if (files.length > PLUGIN_PACKAGE_MAX_ENTRIES) throw new Error(`A package holds at most ${PLUGIN_PACKAGE_MAX_ENTRIES} files; this one has ${files.length}.`);
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, data] of files) {
    const bytes = Buffer.from(data);
    const nameBytes = Buffer.from(name, "utf8");
    const deflated = deflateRawSync(bytes, { level: 9 });
    const stored = deflated.length >= bytes.length;
    const body = stored ? bytes : deflated;
    const method = stored ? 0 : 8;
    const crc = crc32(bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(ZIP_TIME, 10);
    local.writeUInt16LE(ZIP_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBytes, body);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(method, 10);
    entry.writeUInt16LE(ZIP_TIME, 12);
    entry.writeUInt16LE(ZIP_DATE, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(body.length, 20);
    entry.writeUInt32LE(bytes.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBytes);
    offset += local.length + nameBytes.length + body.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  const zip = Buffer.concat([...locals, directory, end]);
  if (zip.length > PLUGIN_PACKAGE_MAX_BYTES) throw new Error("The package is larger than 20 MiB, the most a store accepts.");
  return zip;
}

// ── Pack ─────────────────────────────────────────────────────────────────

/**
 * Packs a plugin (dist/plugin.js, dist/manifest.json, dist/assets/*) and
 * writes what a registry or an upload needs on top: `dist/signature.json`
 * when a key is given, and `dist/<id>-<version>.zip`.
 */
export async function packSigned(source, { key = null, developer = null } = {}) {
  const registry = await loadRegistryContract();
  const packed = await packPlugin(source);
  const dist = join(pluginPackageDir(source), "dist");
  const manifestText = readFileSync(join(dist, "manifest.json"), "utf8");
  const manifest = JSON.parse(manifestText);
  const code = readFileSync(join(dist, "plugin.js"));
  const sha256 = sha256Of(code);
  if (code.length > PLUGIN_PACKAGE_FILE_MAX_BYTES) throw new Error(`The bundle is ${(code.length / 1024 / 1024).toFixed(1)} MiB; a store accepts at most 16 MiB for one file of a package.`);
  const files = [
    ["manifest.json", Buffer.from(manifestText)],
    ["plugin.js", code],
    ...packed.assets.map((asset) => [`assets/${asset.path}`, Buffer.from(asset.bytes)]),
    ...packed.storefront.map((file) => [`storefront/${file.path}`, Buffer.from(file.bytes)]),
  ];
  const signaturePath = join(dist, "signature.json");
  rmSync(signaturePath, { force: true });
  let signature = null;
  if (key) {
    const signing = await readSigningKey(key);
    const signed = await registry.signPluginRelease({ id: manifest.id, version: manifest.version, sha256, manifest }, signing.privateKey, signing.keyId);
    signature = registry.pluginPackageSignatureSchema.parse({
      keyId: signed.keyId,
      value: signed.value,
      publicKey: signing.publicKey,
      developer: (developer ?? manifest.author?.name ?? "").trim() || "Developer",
    });
    writeFileSync(signaturePath, `${JSON.stringify(signature, null, 2)}\n`);
    files.push(["signature.json", Buffer.from(`${JSON.stringify(signature, null, 2)}\n`)]);
  }
  const zipPath = join(dist, `${manifest.id}-${manifest.version}.zip`);
  writeFileSync(zipPath, writeZip(files));
  return { id: manifest.id, version: manifest.version, sha256, dist, zipPath, signature, files: files.map(([name]) => name), notes: packed.notes };
}

// ── Index ────────────────────────────────────────────────────────────────

function listFiles(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? listFiles(path) : [path];
  });
}

/**
 * Builds or extends a static registry folder from signed `dist` folders
 * (`pnpm plugin pack --key`). Same id and version replaces its entry. Returns
 * the index written and the entries added.
 */
export async function buildRegistry(distDirs, { out, name = null }) {
  const registry = await loadRegistryContract();
  if (distDirs.length === 0) throw new Error(`Give at least one packed dist folder (${CLI} pack <path> --key <pem>).`);
  const indexPath = join(out, "index.json");
  let index = null;
  if (existsSync(indexPath)) {
    const parsed = registry.pluginRegistryIndexSchema.safeParse(JSON.parse(readFileSync(indexPath, "utf8")));
    if (!parsed.success) throw new Error(`${indexPath} exists but is not a Scalius registry index; it was not changed.`);
    index = parsed.data;
  }
  const registryName = name ?? index?.name;
  if (!registryName) throw new Error("A new registry needs a name: --name \"Acme apps\".");
  const added = [];
  for (const dist of distDirs) {
    const read = (file) => {
      try {
        return readFileSync(join(dist, file));
      } catch {
        throw new Error(`${dist}: ${file} is missing. Pack the plugin with a key first: ${CLI} pack <path> --key <pem>`);
      }
    };
    const manifestBytes = read("manifest.json");
    const code = read("plugin.js");
    const manifest = JSON.parse(manifestBytes.toString("utf8"));
    const packageSignature = registry.pluginPackageSignatureSchema.safeParse(JSON.parse(read("signature.json").toString("utf8")));
    if (!packageSignature.success) throw new Error(`${dist}: signature.json is not a Scalius package signature.`);
    const sha256 = sha256Of(code);
    // The key travels with the package; the signature must match it, the code and the manifest.
    const key = await registry.trustedKeyFrom(packageSignature.data.publicKey, packageSignature.data.developer);
    if (!key || key.id !== packageSignature.data.keyId) throw new Error(`${dist}: signature.json names a key that does not match its public key.`);
    const signature = { keyId: packageSignature.data.keyId, value: packageSignature.data.value };
    const check = await registry.verifyPluginSignature({ id: manifest.id, version: manifest.version, sha256, manifest }, signature, [key]);
    if (!check.ok) throw new Error(`${dist}: the signature does not match plugin.js and manifest.json. Pack and sign it again.`);
    if (code.length < 1 || code.length > PLUGIN_PACKAGE_FILE_MAX_BYTES) throw new Error(`${dist}: plugin.js must be between 1 byte and 16 MiB.`);
    const sealed = registry.sealedAssetDigests(code.toString("utf8"));
    const assetFiles = listFiles(join(dist, "assets"));
    for (const [path, digest] of Object.entries(sealed)) {
      const file = join(dist, "assets", path);
      if (!existsSync(file) || sha256Of(readFileSync(file)) !== digest) throw new Error(`${dist}: assets/${path} is missing or does not match the bundle. Pack it again.`);
    }
    const storefront = registry.sealedStorefrontDigests(code.toString("utf8"));
    for (const [path, digest] of Object.entries(storefront)) {
      const file = join(dist, "storefront", path);
      if (!existsSync(file) || sha256Of(readFileSync(file)) !== digest) throw new Error(`${dist}: storefront/${path} is missing or does not match the bundle. Pack it again.`);
    }
    const entry = { id: manifest.id, version: manifest.version, manifest, sha256, size: code.length, path: `${manifest.id}/${manifest.version}`, signature };
    const base = join(out, entry.path);
    rmSync(base, { recursive: true, force: true });
    mkdirSync(base, { recursive: true });
    writeFileSync(join(base, "plugin.js"), code);
    for (const file of assetFiles) {
      const target = join(base, "assets", relative(join(dist, "assets"), file));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, readFileSync(file));
    }
    for (const path of Object.keys(storefront)) {
      const target = join(base, "storefront", path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, readFileSync(join(dist, "storefront", path)));
    }
    index = {
      version: 1,
      name: registryName,
      apps: [...(index?.apps ?? []).filter((app) => !(app.id === entry.id && app.version === entry.version)), entry],
    };
    added.push(entry);
  }
  const next = registry.pluginRegistryIndexSchema.parse({
    version: 1,
    name: registryName,
    apps: [...index.apps].sort((left, right) => left.id.localeCompare(right.id) || registry.comparePluginVersions(left.version, right.version)),
  });
  mkdirSync(out, { recursive: true });
  writeFileSync(indexPath, `${JSON.stringify(next, null, 2)}\n`);
  return { index: next, added };
}

// ── Install from a registry ──────────────────────────────────────────────

const FETCH_TIMEOUT_MS = 30_000;
const INDEX_MAX_BYTES = 2 * 1024 * 1024;
const ASSET_MAX_BYTES = 1024 * 1024;

/** https only; plain http just for this machine (tests and local registries). */
export function checkRegistryUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${value} is not a full address (https://example.com/index.json).`);
  }
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("A registry address must start with https:// (http:// is allowed only for localhost).");
  }
  return url;
}

async function download(url, maxBytes, fetchImpl) {
  checkRegistryUrl(url);
  let response;
  try {
    response = await fetchImpl(url, { redirect: "follow", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch {
    throw new Error(`${new URL(url).host} did not answer.`);
  }
  if (!response.ok) throw new Error(`${url} answered ${response.status}.`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > maxBytes) throw new Error(`${url} is larger than the ${maxBytes} bytes its listing allows.`);
  return bytes;
}

/** The newest listed release of `id`, or the named version. */
export function pickRelease(registry, index, id, version) {
  const entries = index.apps.filter((entry) => entry.id === id);
  if (version) return entries.find((entry) => entry.version === version) ?? null;
  return entries.reduce((best, entry) => (!best || registry.comparePluginVersions(entry.version, best.version) > 0 ? entry : best), null);
}

/** The package folder name of a plugin id: `acme.tally` is `acme-tally`. */
export const packageFolderName = (id) => id.replace(".", "-");

/**
 * Downloads one release, checks it and writes it as a local package
 * (`<pluginsDir>/<vendor>-<name>/`): package.json, plugin.js, manifest.json and
 * its listing images. Trusts the official registry's keys and the lockfile's
 * `trustedKeys`, nothing else. `pnpm plugin add <dir>` then bundles it.
 */
export async function installFromRegistry({ id, indexUrl, version = null, pluginsDir, lockfilePath, fetchImpl = fetch }) {
  const registry = await loadRegistryContract();
  const contract = await loadPluginContract();
  checkRegistryUrl(indexUrl);
  const indexBytes = await download(indexUrl, INDEX_MAX_BYTES, fetchImpl);
  let json;
  try {
    json = JSON.parse(indexBytes.toString("utf8"));
  } catch {
    throw new Error("The registry index is not JSON.");
  }
  const parsedIndex = registry.pluginRegistryIndexSchema.safeParse(json);
  if (!parsedIndex.success) throw new Error("The registry index is not in the Scalius registry format.");
  const index = parsedIndex.data;
  const entry = pickRelease(registry, index, id, version);
  if (!entry) throw new Error(`${id}${version ? `@${version}` : ""} is not in the registry "${index.name}".`);

  const releaseUrl = (file) => new URL(`${entry.path.replace(/\/+$/, "")}/${file}`, indexUrl).href;
  const code = await download(releaseUrl("plugin.js"), entry.size, fetchImpl);
  const sha256 = sha256Of(code);
  if (sha256 !== entry.sha256) throw new Error("The downloaded code does not match the registry's SHA-256. Nothing was installed.");

  const trustedKeys = [...registry.OFFICIAL_PLUGIN_REGISTRY.keys, ...(readLockfile(lockfilePath).trustedKeys ?? [])];
  const check = await registry.verifyPluginSignature({ id: entry.id, version: entry.version, sha256, manifest: entry.manifest }, entry.signature, trustedKeys);
  if (!check.ok) {
    if (check.reason === "untrusted_key") {
      throw new Error(`${entry.id} is signed with key ${entry.signature.keyId}, which this store does not trust. If you know who owns it, add it with: pnpm plugin trust <name> <public key>`);
    }
    throw new Error("The signature does not match the code and manifest. Do not install this release. Nothing was installed.");
  }

  const parsed = contract.parsePluginManifest(entry.manifest);
  if (!parsed.ok) throw new Error(`The release's manifest is invalid: ${parsed.issues.map((issue) => `${issue.path} ${issue.message}`).join("; ")}`);
  const patternIssues = contract.pluginManifestPolicyIssues(parsed.manifest);
  if (patternIssues.length > 0) throw new Error(`The release's manifest is invalid: ${patternIssues.map((issue) => `${issue.path} ${issue.message}`).join("; ")}`);
  if (parsed.manifest.id !== entry.id || parsed.manifest.version !== entry.version) throw new Error("The release's manifest names another app or version than its listing.");
  refuseReservedId(registry, entry.id);
  const compatible = contract.pluginCompatibility(entry.manifest);
  if (!compatible.ok) throw new Error(compatible.message);

  const assets = [];
  for (const [path, digest] of Object.entries(registry.sealedAssetDigests(code.toString("utf8")))) {
    const bytes = await download(releaseUrl(`assets/${path}`), ASSET_MAX_BYTES, fetchImpl);
    if (sha256Of(bytes) !== digest) throw new Error(`${path} does not match the bundle. Nothing was installed.`);
    assets.push({ path, bytes });
  }

  // Storefront files: compiled by the developer, installed as they are (`storefront/`), checked against the sealed digests.
  const storefront = [];
  for (const [path, digest] of Object.entries(registry.sealedStorefrontDigests(code.toString("utf8")))) {
    const limits = registry.STOREFRONT_COMPONENT_LIMITS;
    const bytes = await download(releaseUrl(`storefront/${path}`), Math.max(limits.moduleBytes, limits.publicFileBytes), fetchImpl);
    if (sha256Of(bytes) !== digest) throw new Error(`storefront/${path} does not match the bundle. Nothing was installed.`);
    storefront.push({ path, bytes });
  }

  const directory = await writeReleasePackage(pluginsDir, {
    id: entry.id,
    version: entry.version,
    code,
    manifest: entry.manifest,
    assets,
    storefront,
    origin: { registry: indexUrl, id: entry.id, sha256, keyId: entry.signature.keyId, signer: check.key.name },
  }, registry);
  return { directory, id: entry.id, version: entry.version, sha256, signer: check.key, registryName: index.name };
}

/**
 * Writes a checked release as a local package (`<pluginsDir>/<vendor>-<name>/`):
 * package.json (its `scalius` field says where the release came from and what
 * each file held), plugin.js with its types, manifest.json, its listing images
 * and compiled storefront files. It is written beside its place and packed
 * there first, so an app that fails leaves the one before it untouched.
 * Replaces only a folder an earlier install of the same app made.
 */
async function writeReleasePackage(pluginsDir, { id, version, code, manifest, assets, storefront, origin }, registry) {
  const directory = join(pluginsDir, packageFolderName(id));
  if (existsSync(directory)) {
    const installed = installedOrigin(directory);
    if (!installed) throw new Error(`${directory} already exists and was not installed by pnpm plugin add; move it first.`);
    if (installed.id !== id) throw new Error(`${directory} holds ${installed.id}, whose folder name is the same as ${id}'s. A store cannot build in both.`);
  }
  const files = [
    ["plugin.js", code],
    ["plugin.d.ts", PACKAGE_DECLARATION],
    ["manifest.json", `${JSON.stringify(manifest, null, 2)}\n`],
    ...assets.map((asset) => [asset.path, asset.bytes]),
    ...storefront.map((file) => {
      if (!registry.STOREFRONT_FILE_PATH.test(file.path)) throw new Error(`Unsafe storefront path ${file.path}.`);
      return [`storefront/${file.path}`, file.bytes];
    }),
  ];
  const staged = `${directory}.new`;
  rmSync(staged, { recursive: true, force: true });
  try {
    for (const [path, bytes] of files) {
      const target = join(staged, path);
      if (relative(staged, target).startsWith("..")) throw new Error(`Unsafe path ${path}.`);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes);
    }
    writePackageRecord(staged, { name: `@scalius/plugin-${packageFolderName(id)}`, version, origin, files });
    await packPlugin(staged);
    rmSync(directory, { recursive: true, force: true });
    renameSync(staged, directory);
  } catch (error) {
    rmSync(staged, { recursive: true, force: true });
    throw error;
  }
  return directory;
}

/**
 * Installs again, into `pluginsDir`, the package an older `pnpm plugin add`
 * left at `from` (its files as they are, its record with each file's digest).
 */
export async function moveInstalledRelease(from, pluginsDir) {
  const registry = await loadRegistryContract();
  const { files: _files, ...origin } = installedOrigin(from);
  const code = readFileSync(join(from, "plugin.js"));
  if (sha256Of(code) !== origin.sha256) throw new Error(`${from}/plugin.js was changed after the app was added. Add the app again: ${CLI} add <its folder or ZIP>.`);
  const manifest = JSON.parse(readFileSync(join(from, "manifest.json"), "utf8"));
  const read = (digests, folder) => Object.keys(digests).map((path) => ({ path, bytes: readFileSync(join(from, folder, path)) }));
  const text = code.toString("utf8");
  return writeReleasePackage(pluginsDir, {
    id: manifest.id, version: manifest.version, code, manifest, origin,
    assets: read(registry.sealedAssetDigests(text), "."),
    storefront: read(registry.sealedStorefrontDigests(text), "storefront"),
  }, registry);
}

// ── Install a packed app from this machine ───────────────────────────────

/** The files of a ZIP that `writeZip` (or an archiver) wrote: stored or deflated entries, no ZIP64. */
export function readZip(bytes) {
  if (bytes.length > PLUGIN_PACKAGE_MAX_BYTES) throw new Error("The package is larger than 20 MiB, the most a store accepts.");
  let end = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 65_557); at -= 1) {
    if (bytes.readUInt32LE(at) === 0x06054b50) {
      end = at;
      break;
    }
  }
  if (end < 0) throw new Error("The file is not a ZIP package.");
  const count = bytes.readUInt16LE(end + 10);
  if (count > PLUGIN_PACKAGE_MAX_ENTRIES) throw new Error(`A package holds at most ${PLUGIN_PACKAGE_MAX_ENTRIES} files.`);
  const files = new Map();
  let at = bytes.readUInt32LE(end + 16);
  for (let index = 0; index < count; index += 1) {
    if (bytes.readUInt32LE(at) !== 0x02014b50) throw new Error("The ZIP package is damaged.");
    const method = bytes.readUInt16LE(at + 10);
    const compressed = bytes.readUInt32LE(at + 20);
    const size = bytes.readUInt32LE(at + 24);
    const nameLength = bytes.readUInt16LE(at + 28);
    const extraLength = bytes.readUInt16LE(at + 30);
    const commentLength = bytes.readUInt16LE(at + 32);
    const local = bytes.readUInt32LE(at + 42);
    const name = bytes.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    at += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith("/")) continue;
    if (name.startsWith("/") || name.split("/").includes("..")) throw new Error(`Unsafe path in the package: ${name}`);
    if (bytes.readUInt32LE(local) !== 0x04034b50) throw new Error("The ZIP package is damaged.");
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    const body = bytes.subarray(start, start + compressed);
    if (method !== 0 && method !== 8) throw new Error(`${name} uses a ZIP compression a store does not read.`);
    const data = method === 0 ? Buffer.from(body) : inflateRawSync(body, { maxOutputLength: Math.max(size, 1) });
    if (data.length !== size) throw new Error("The ZIP package is damaged.");
    files.set(name, data);
  }
  // A ZIP made by zipping the dist folder itself: drop the one top folder every file shares.
  const tops = new Set([...files.keys()].map((name) => (name.includes("/") ? name.split("/")[0] : "")));
  if (tops.size === 1 && !tops.has("") && !files.has("plugin.js")) {
    const [top] = tops;
    return new Map([...files].map(([name, data]) => [name.slice(top.length + 1), data]));
  }
  return files;
}

/** Whether `path` is what `pnpm plugin pack` writes: the upload ZIP, or a `dist` folder holding plugin.js and manifest.json. */
export function isPackedRelease(path) {
  try {
    if (statSync(path).isFile()) return path.toLowerCase().endsWith(".zip");
    return existsSync(join(path, "plugin.js")) && existsSync(join(path, "manifest.json")) && !existsSync(join(path, "src"));
  } catch {
    return false;
  }
}

function releaseFiles(path) {
  if (statSync(path).isFile()) return readZip(readFileSync(path));
  return new Map(listFiles(path)
    .map((file) => [relative(path, file).split("\\").join("/"), file])
    .filter(([name]) => name === "plugin.js" || name === "manifest.json" || name === "signature.json" || name.startsWith("assets/") || name.startsWith("storefront/"))
    .map(([name, file]) => [name, readFileSync(file)]));
}

/** The part of an app id a store keeps for the apps bundled with Scalius, refused as its upload refuses it. */
function refuseReservedId(registry, id) {
  if (id.startsWith(`${registry.FIRST_PARTY_PLUGIN_VENDOR}.`)) throw new Error(`${id}: app ids under ${registry.FIRST_PARTY_PLUGIN_VENDOR}.* are reserved for apps bundled with Scalius. Name the app after yourself: <your name>.<app>.`);
}

/**
 * Checks a packed release the way a store checks an upload: the manifest
 * parses, meets the store's policy and is compatible, its id is not one of
 * ours, each sealed listing image and storefront file matches the bundle, the
 * manifest and the budgets, the code holds nothing a store refuses
 * (plugin-package.mjs), and a signature, when there is one, matches the code,
 * the manifest and the key it names. The operator who runs `pnpm plugin add`
 * decides to trust it, as a Super Admin does for an unsigned upload.
 */
export async function readPackedRelease(path) {
  const registry = await loadRegistryContract();
  const contract = await loadPluginContract();
  const files = releaseFiles(path);
  const code = files.get("plugin.js");
  const manifestBytes = files.get("manifest.json");
  if (!code || !manifestBytes) throw new Error(`${path} is not a packed app: it needs plugin.js and manifest.json (what ${CLI} pack writes).`);
  if (code.length > PLUGIN_PACKAGE_FILE_MAX_BYTES) throw new Error("plugin.js is larger than 16 MiB.");
  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString("utf8"));
  } catch {
    throw new Error("manifest.json is not JSON.");
  }
  const parsed = contract.parsePluginManifest(manifest);
  if (!parsed.ok) throw new Error(`The app's manifest is invalid: ${parsed.issues.map((issue) => `${issue.path} ${issue.message}`).join("; ")}`);
  const policyIssues = contract.pluginManifestPolicyIssues(parsed.manifest);
  if (policyIssues.length > 0) throw new Error(`The app's manifest is invalid: ${policyIssues.map((issue) => `${issue.path} ${issue.message}`).join("; ")}`);
  const compatible = contract.pluginCompatibility(manifest);
  if (!compatible.ok) throw new Error(compatible.message);
  refuseReservedId(registry, parsed.manifest.id);
  const sha256 = sha256Of(code);
  const text = code.toString("utf8");
  const assets = Object.entries(registry.sealedAssetDigests(text)).map(([name, digest]) => {
    const bytes = files.get(`assets/${name}`);
    if (!bytes || sha256Of(bytes) !== digest) throw new Error(`assets/${name} is missing or does not match the bundle. Pack the app again.`);
    return { path: name, bytes };
  });
  const storefront = [...await registry.verifyStorefrontFiles(parsed.manifest, text, async (name) => files.get(`storefront/${name}`) ?? null)]
    .map(([name, bytes]) => ({ path: name, bytes }));
  const notes = requirePackage([["plugin.js", text], ...storefront.map((file) => [`storefront/${file.path}`, file.bytes])], manifest.id);
  let signer = null;
  const signatureBytes = files.get("signature.json");
  if (signatureBytes) {
    const signature = registry.pluginPackageSignatureSchema.safeParse(JSON.parse(signatureBytes.toString("utf8")));
    if (!signature.success) throw new Error("signature.json is not a Scalius package signature.");
    const key = await registry.trustedKeyFrom(signature.data.publicKey, signature.data.developer);
    const check = key && key.id === signature.data.keyId
      ? await registry.verifyPluginSignature({ id: manifest.id, version: manifest.version, sha256, manifest }, { keyId: signature.data.keyId, value: signature.data.value }, [key])
      : { ok: false };
    if (!check.ok) throw new Error("The signature does not match the code and manifest. Do not install this package. Nothing was installed.");
    signer = { keyId: key.id, name: key.name, fingerprint: registry.pluginKeyFingerprint(key.id) };
  }
  return { id: manifest.id, version: manifest.version, sha256, code, manifest, assets, storefront, signer, notes };
}

/**
 * Installs an app from anywhere on this machine as a local package of the
 * fork (`<pluginsDir>/<vendor>-<name>/`), which `pnpm plugin add` then
 * bundles: an app folder is packed first (unsigned); an upload ZIP or a
 * `dist` folder is installed as packed.
 */
export async function installLocalRelease({ source, pluginsDir }) {
  const registry = await loadRegistryContract();
  const releasePath = isPackedRelease(source) ? source : (await packSigned(source)).dist;
  const release = await readPackedRelease(releasePath);
  const directory = await writeReleasePackage(pluginsDir, {
    ...release,
    origin: { local: resolve(source), id: release.id, sha256: release.sha256, ...(release.signer ? { keyId: release.signer.keyId, signer: release.signer.name } : {}) },
  }, registry);
  return { directory, id: release.id, version: release.version, sha256: release.sha256, signer: release.signer, notes: release.notes };
}

/** Adds a developer key to the lockfile's `trustedKeys` content. */
export async function trustedKeysWith(lockfile, name, publicKey) {
  const registry = await loadRegistryContract();
  const key = await registry.trustedKeyFrom(publicKey, name);
  if (!key) throw new Error(`That is not a public key: give the base64 text of a raw 32-byte Ed25519 key (${CLI} keygen prints it).`);
  return { key, trustedKeys: [...(lockfile.trustedKeys ?? []).filter((existing) => existing.id !== key.id), key] };
}
