// The off-site copy of a store: its D1 database and media, encrypted, in an
// S3-compatible bucket another account or provider owns. Time Travel restores
// only a database that still exists in the same account; this rebuilds the
// store without either.
//
//   store:backup create  --d1 <database> [--keep 30] [--config <wrangler config>]
//   store:backup create  --file <provider dump> --provider turso|postgres
//   store:backup list
//   store:backup verify  [--backup <id>]
//   store:backup restore --out <new dir> [--backup <id>] [--d1 <new empty database>] [--media]
//
// In the bucket:
//   backups/<id>/dump      Cloudflare's SQL dump of one moment, as `sqlite3` reads it
//   backups/<id>/manifest  what the dump is, its fingerprint, and every media object
//   media/<name>           one media object, stored once whatever backups share it
// The manifest is written last: a backup without one never finished.
//
// Every object is: magic, 32-byte salt, AES-256-GCM(gzip(header length, header
// JSON, body)), 16-byte tag. The key and nonce of each object come from
// BACKUP_KEY and its salt (HKDF-SHA256); its name is authenticated with it.
import { execFileSync } from "node:child_process";
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { access, appendFile, mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createGunzip, createGzip } from "node:zlib";

import { CURRENT_DATABASE_SCHEMA } from "../src/schema-contract";
import { writeD1RestoreSql } from "./d1-restore-sql";
import {
  D1_PORTABLE_EXPORT_EVIDENCE_FILENAME,
  D1_PORTABLE_EXPORT_FILENAME,
  type D1PortableExportEvidence,
  defaultWranglerConfig,
  defaultWranglerEntry,
  exportD1PortableBundle,
  readRemoteD1TableNames,
  runWrangler,
} from "./export-d1-portable";
import { normalizeD1ExportBundle } from "./normalize-d1-export";
import { type S3Location, S3Store } from "./s3-store";
import { sha256File } from "./turso-upload-bundle";

const VERSION = "scalius-store-backup/v1";
const MAGIC = Buffer.from("SCALIUS-BACKUP-1");
const SALT_BYTES = 32;
const TAG_BYTES = 16;
const MEDIA_WORKERS = 6;
/** Sealed agent artifacts live a day; a copy of them restores nothing. */
const MEDIA_SKIPPED = /^private\/agent-artifacts\//;

interface MediaEntry {
  key: string;
  etag: string;
  size: number;
  /** The object under `media/` that holds it. */
  object: string;
}

export interface BackupManifest {
  version: typeof VERSION;
  id: string;
  createdAt: string;
  commit: string | null;
  schema: string;
  provider: "d1" | "turso" | "postgres";
  dump: { filename: string; bytes: number; sha256: string };
  /** The D1 exporter's own record of the dump. */
  evidence: D1PortableExportEvidence | null;
  /** The digest of every table, taken by rebuilding a store from this dump; null when that was not done or failed. */
  fingerprint: string | null;
  tableCount: number | null;
  rowCount: number | null;
  /** Null when the media was not copied. */
  media: MediaEntry[] | null;
}

export interface BackupContext {
  store: S3Store;
  key: Buffer;
  media: S3Store | null;
  wranglerEntry?: string;
  wranglerConfig?: string;
  sqliteBinary: string;
  log: (line: string) => void;
}

/** An object that is there but does not open; a bucket that cannot be read throws something else. */
class UnreadableError extends Error {}

export function parseBackupKey(value: string | undefined): Buffer {
  const key = Buffer.from(value?.trim() ?? "", "base64");
  if (key.length !== 32) throw new Error("BACKUP_KEY must be 32 bytes in base64 (openssl rand -base64 32).");
  return key;
}

function cipherParameters(key: Buffer, salt: Buffer): { key: Buffer; nonce: Buffer } {
  const derived = Buffer.from(hkdfSync("sha256", key, salt, VERSION, 44));
  return { key: derived.subarray(0, 32), nonce: derived.subarray(32) };
}

/** Writes `source`, with `header` before it, encrypted to `target` under `name`. */
export async function sealFile(key: Buffer, name: string, header: unknown, source: string, target: string): Promise<void> {
  const salt = randomBytes(SALT_BYTES);
  const parameters = cipherParameters(key, salt);
  const cipher = createCipheriv("aes-256-gcm", parameters.key, parameters.nonce).setAAD(Buffer.from(name));
  const headerBytes = Buffer.from(JSON.stringify(header));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(headerBytes.length);
  await writeFile(target, Buffer.concat([MAGIC, salt]), { flag: "wx", mode: 0o600 });
  await pipeline(async function* () {
    yield Buffer.concat([length, headerBytes]);
    yield* createReadStream(source);
  }, createGzip(), cipher, createWriteStream(target, { flags: "a" }));
  await appendFile(target, cipher.getAuthTag());
}

/** Decrypts `source` to `target`, which appears only once the whole object is authentic. Returns its header. */
export async function openSealedFile<T>(key: Buffer, name: string, source: string, target: string): Promise<T> {
  const { size } = await stat(source);
  const start = MAGIC.length + SALT_BYTES;
  const file = await open(source, "r");
  const head = Buffer.alloc(start);
  const tag = Buffer.alloc(TAG_BYTES);
  try {
    if (size <= start + TAG_BYTES) throw new UnreadableError(`${name} is not a backup object.`);
    await file.read(head, 0, start, 0);
    await file.read(tag, 0, TAG_BYTES, size - TAG_BYTES);
  } finally {
    await file.close();
  }
  if (!head.subarray(0, MAGIC.length).equals(MAGIC)) throw new UnreadableError(`${name} is not a backup object.`);
  const parameters = cipherParameters(key, head.subarray(MAGIC.length));
  const decipher = createDecipheriv("aes-256-gcm", parameters.key, parameters.nonce).setAAD(Buffer.from(name)).setAuthTag(tag);
  let pending = Buffer.alloc(0);
  let header: T | undefined;
  const splitHeader = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (header !== undefined) return callback(null, chunk);
      pending = Buffer.concat([pending, chunk]);
      if (pending.length < 4 || pending.length < 4 + pending.readUInt32BE(0)) return callback();
      const end = 4 + pending.readUInt32BE(0);
      try {
        header = JSON.parse(pending.subarray(4, end).toString("utf8")) as T;
      } catch (error) {
        return callback(error as Error);
      }
      callback(null, pending.subarray(end));
    },
  });
  const partial = `${target}.partial`;
  try {
    await pipeline(
      createReadStream(source, { start, end: size - TAG_BYTES - 1 }), decipher, createGunzip(), splitHeader,
      createWriteStream(partial, { flags: "wx", mode: 0o600 }),
    );
    if (header === undefined) throw new Error("no header");
    await rename(partial, target);
    return header;
  } catch {
    await rm(partial, { force: true });
    throw new UnreadableError(`${name} does not open: BACKUP_KEY is not the key it was written with, or the object is damaged.`);
  }
}

async function withWorkspace<T>(work: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "scalius-backup-"));
  try {
    return await work(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function putSealed(context: BackupContext, name: string, header: unknown, source: string, workspace: string): Promise<void> {
  const sealed = join(workspace, `sealed-${randomBytes(6).toString("hex")}`);
  try {
    await sealFile(context.key, name, header, source, sealed);
    await context.store.putFile(name, sealed);
  } finally {
    await rm(sealed, { force: true });
  }
}

async function getSealed<T>(context: BackupContext, name: string, target: string): Promise<T> {
  const sealed = `${target}.sealed`;
  try {
    await context.store.getFile(name, sealed);
    return await openSealedFile<T>(context.key, name, sealed, target);
  } finally {
    await rm(sealed, { force: true });
  }
}

async function eachOf<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(Array.from({ length: MEDIA_WORKERS }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
  }));
}

const MEDIA_HEADERS = ["content-type", "cache-control", "content-disposition", "content-encoding", "content-language"] as const;

async function copyMedia(context: BackupContext, source: S3Store, workspace: string): Promise<MediaEntry[]> {
  const stored = new Set((await context.store.list("media/")).map(({ key }) => key));
  const entries = (await source.list()).filter(({ key }) => !MEDIA_SKIPPED.test(key)).map(({ key, etag, size }) => ({
    key, etag, size,
    // Keyed, so the bucket's owner cannot tell which file an object is.
    object: `media/${createHmac("sha256", context.key).update(JSON.stringify([key, etag, size])).digest("hex")}`,
  }));
  const missing = entries.filter(({ object }) => !stored.has(object));
  const gone = new Set<string>();
  await eachOf(missing, async (entry) => {
    const file = join(workspace, `media-${randomBytes(6).toString("hex")}`);
    try {
      const headers = await source.getFile(entry.key, file).catch((error: { status?: number }) => {
        if (error.status !== 404) throw error;
        return null;
      });
      // Deleted, or replaced, since the listing: the next backup sees what is there then.
      if (headers === null || headers.etag !== entry.etag) {
        gone.add(entry.key);
        return;
      }
      const kept = Object.fromEntries(Object.entries(headers).filter(([name, value]) =>
        typeof value === "string" && ((MEDIA_HEADERS as readonly string[]).includes(name) || name.startsWith("x-amz-meta-"))));
      await putSealed(context, entry.object, { headers: kept }, file, workspace);
    } finally {
      await rm(file, { force: true });
    }
  });
  context.log(`media: ${entries.length} objects, ${missing.length - gone.size} new${gone.size ? `, ${gone.size} changed while copying` : ""}`);
  return entries.filter(({ key }) => !gone.has(key));
}

async function readManifest(context: BackupContext, id: string, workspace: string): Promise<BackupManifest> {
  const file = join(workspace, `manifest-${id}`);
  const manifest = await getSealed<BackupManifest>(context, `backups/${id}/manifest`, file);
  if (manifest.version !== VERSION) throw new UnreadableError(`Backup ${id} has the unknown version ${manifest.version}.`);
  return manifest;
}

const isProven = ({ provider, fingerprint }: BackupManifest) => provider !== "d1" || fingerprint !== null;

export interface BackupListing {
  manifests: BackupManifest[];
  /** Damaged, or written with an earlier BACKUP_KEY. */
  unreadable: { id: string; reason: string }[];
}

/** Every finished backup, newest first. One that does not open never hides the others. */
export async function listBackups(context: BackupContext): Promise<BackupListing> {
  const ids = (await context.store.list("backups/")).map(({ key }) => /^backups\/([^/]+)\/manifest$/.exec(key)?.[1])
    .filter((id): id is string => id !== undefined).sort().reverse();
  return withWorkspace(async (workspace) => {
    const listing: BackupListing = { manifests: [], unreadable: [] };
    for (const id of ids) {
      try {
        listing.manifests.push(await readManifest(context, id, workspace));
      } catch (error) {
        if (!(error instanceof UnreadableError)) throw error;
        listing.unreadable.push({ id, reason: error.message });
      }
    }
    return listing;
  });
}

/** Rebuilds the canonical store file from a dump and its evidence: the proof that a backup restores. */
async function rebuild(context: BackupContext, dump: string, evidence: D1PortableExportEvidence, workspace: string) {
  const exportBundle = await mkdtemp(join(workspace, "bundle-"));
  await rename(dump, join(exportBundle, D1_PORTABLE_EXPORT_FILENAME));
  await writeFile(join(exportBundle, D1_PORTABLE_EXPORT_EVIDENCE_FILENAME), JSON.stringify(evidence), { mode: 0o600 });
  const canonical = join(exportBundle, "canonical.sqlite3");
  const receipt = await normalizeD1ExportBundle({ exportBundle, output: canonical, sqliteBinary: context.sqliteBinary });
  return { canonical, receipt, dump: join(exportBundle, D1_PORTABLE_EXPORT_FILENAME) };
}

async function exportDump(context: BackupContext, database: string, workspace: string) {
  const outputDirectory = join(workspace, `export-${randomBytes(4).toString("hex")}`);
  await exportD1PortableBundle({
    database, outputDirectory, expectedBookmark: null,
    wranglerEntry: context.wranglerEntry, wranglerConfig: context.wranglerConfig,
  });
  const evidence = JSON.parse(await readFile(join(outputDirectory, D1_PORTABLE_EXPORT_EVIDENCE_FILENAME), "utf8")) as D1PortableExportEvidence;
  return { evidence, dump: join(outputDirectory, D1_PORTABLE_EXPORT_FILENAME) };
}

function currentCommit(): string | null {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dirname(fileURLToPath(import.meta.url)), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

export interface CreateBackupOptions {
  source: { d1: string } | { file: string; provider: "turso" | "postgres" };
  keep: number;
  now?: Date;
}

/** Writes one backup and, once it is proven, removes the ones past `keep`. */
export async function createBackup(context: BackupContext, options: CreateBackupOptions): Promise<BackupManifest> {
  const now = options.now ?? new Date();
  const id = `${now.toISOString().replace(/[-:]|\.\d{3}/g, "")}-${randomBytes(2).toString("hex")}`;
  return withWorkspace(async (workspace) => {
    let dump: string;
    let evidence: D1PortableExportEvidence | null = null;
    if ("d1" in options.source) {
      const started = Date.now();
      ({ dump, evidence } = await exportDump(context, options.source.d1, workspace));
      context.log(`export: ${evidence.artifact.bytes} bytes in ${((Date.now() - started) / 1000).toFixed(1)} s (D1 answers no other request while it exports)`);
    } else {
      dump = resolve(options.source.file);
    }
    const { bytes, sha256 } = await sha256File(dump);
    const manifest: BackupManifest = {
      version: VERSION, id, createdAt: now.toISOString(), commit: currentCommit(),
      schema: CURRENT_DATABASE_SCHEMA.name,
      provider: "d1" in options.source ? "d1" : options.source.provider,
      dump: { filename: evidence ? D1_PORTABLE_EXPORT_FILENAME : dump.split("/").at(-1)!, bytes, sha256 },
      evidence, fingerprint: null, tableCount: null, rowCount: null, media: null,
    };
    // The copy leaves first: a dump this checkout cannot rebuild is still a copy.
    await putSealed(context, `backups/${id}/dump`, {}, dump, workspace);
    let problem: unknown;
    if (evidence) {
      try {
        const { receipt } = await rebuild(context, dump, evidence, workspace);
        Object.assign(manifest, { fingerprint: receipt.portabilityManifest.fingerprint, tableCount: receipt.tableCount, rowCount: receipt.rowCount });
      } catch (error) {
        problem = error;
      }
    }
    if (context.media) manifest.media = await copyMedia(context, context.media, workspace);
    const empty = join(workspace, "empty");
    await writeFile(empty, "");
    await putSealed(context, `backups/${id}/manifest`, manifest, empty, workspace);
    if (problem) {
      throw new Error(`Backup ${id} is stored, but no store could be rebuilt from it, so older backups were kept: ${problem instanceof Error ? problem.message : String(problem)}`);
    }
    await applyRetention(context, options.keep, now);
    return manifest;
  });
}

/**
 * Keeps the newest `keep` proven backups and anything newer than the oldest of them; then the media they name.
 * A backup taken without the media settings names none, so the newest one that does stays too: it is the only
 * copy of the files.
 * A backup that does not open is kept, and so is all media: nobody can tell what it names.
 */
async function applyRetention(context: BackupContext, keep: number, now: Date): Promise<void> {
  const { manifests, unreadable } = await listBackups(context);
  const proven = manifests.filter(isProven);
  const oldest = proven[keep - 1]?.id;
  const recent = oldest === undefined ? manifests : manifests.filter(({ id }) => id >= oldest);
  const withMedia = proven.find(({ media }) => media);
  const retained = withMedia && !recent.includes(withMedia) ? [...recent, withMedia] : recent;
  const finished = new Set(manifests.map(({ id }) => id));
  const retainedIds = new Set([...retained, ...unreadable].map(({ id }) => id));
  const dayAgo = now.getTime() - 24 * 60 * 60 * 1000;
  let removed = 0;
  const objects = await context.store.list("backups/");
  // The manifest goes first, so a half-removed backup is never listed.
  for (const { key, modifiedAt } of objects.sort((left, right) => right.key.localeCompare(left.key))) {
    const id = key.split("/")[1]!;
    if (retainedIds.has(id) || (!finished.has(id) && !(Date.parse(modifiedAt) < dayAgo))) continue;
    await context.store.delete(key);
    removed += 1;
  }
  const named = new Set(retained.flatMap(({ media }) => media?.map(({ object }) => object) ?? []));
  for (const { key, modifiedAt } of unreadable.length ? [] : await context.store.list("media/")) {
    // A day's grace: another run may have stored it and not yet written its manifest.
    if (named.has(key) || !(Date.parse(modifiedAt) < dayAgo)) continue;
    await context.store.delete(key);
    removed += 1;
  }
  context.log(`kept ${retained.length} backups${removed ? `, removed ${removed} old objects` : ""}`);
  if (unreadable.length) {
    context.log(`${unreadable.length} more do not open with this BACKUP_KEY. They and all media stay until you delete their folders under backups/: ${unreadable.map(({ id }) => id).join(", ")}`);
  }
}

async function fetchBackup(context: BackupContext, id: string | undefined, workspace: string): Promise<{ manifest: BackupManifest; dump: string }> {
  let manifest: BackupManifest | undefined;
  if (id) manifest = await readManifest(context, id, workspace);
  else {
    const { manifests, unreadable } = await listBackups(context);
    manifest = manifests.find(isProven);
    if (!manifest) throw new Error(unreadable[0]?.reason ?? "The bucket holds no proven backup.");
    for (const { id: newer, reason } of unreadable) if (newer > manifest.id) context.log(`Skipped the newer backup ${newer}: ${reason}`);
  }
  const dump = join(workspace, "dump");
  await getSealed(context, `backups/${manifest.id}/dump`, dump);
  if ((await sha256File(dump)).sha256 !== manifest.dump.sha256) throw new Error(`Backup ${manifest.id}'s dump does not match its manifest.`);
  return { manifest, dump };
}

function assertSameRelease(manifest: BackupManifest): void {
  if (manifest.schema === CURRENT_DATABASE_SCHEMA.name) return;
  throw new Error(`Backup ${manifest.id} was taken at ${manifest.schema}; this checkout is at ${CURRENT_DATABASE_SCHEMA.name}. `
    + `Restore it from the release that wrote it (git checkout ${manifest.commit ?? "<that release>"}), then deploy the new release over it.`);
}

/** Downloads a backup and rebuilds a store from it, writing nothing anywhere. */
export async function verifyBackup(context: BackupContext, id?: string): Promise<BackupManifest> {
  return withWorkspace(async (workspace) => {
    const { manifest, dump } = await fetchBackup(context, id, workspace);
    if (manifest.evidence) {
      assertSameRelease(manifest);
      const { receipt } = await rebuild(context, dump, manifest.evidence, workspace);
      if (receipt.portabilityManifest.fingerprint !== manifest.fingerprint) throw new Error(`Backup ${manifest.id} rebuilds to a different database than it recorded.`);
    }
    if (manifest.media) {
      const stored = new Set((await context.store.list("media/")).map(({ key }) => key));
      const lost = manifest.media.filter(({ object }) => !stored.has(object));
      if (lost.length) throw new Error(`Backup ${manifest.id} names ${lost.length} media objects the bucket no longer holds.`);
    }
    return manifest;
  });
}

export interface RestoreBackupOptions {
  outputDirectory: string;
  backup?: string;
  /** A new, empty D1 database to load. */
  d1?: string;
  /** Put the media back into the context's media bucket. */
  media?: boolean;
}

export async function restoreBackup(context: BackupContext, options: RestoreBackupOptions): Promise<BackupManifest> {
  const output = options.outputDirectory;
  if (await access(output).then(() => true, () => false)) throw new Error(`Refusing to overwrite ${output}.`);
  if (options.media && !context.media) throw new Error("--media needs MEDIA_S3_URL and its keys: the bucket to fill.");
  const wranglerEntry = context.wranglerEntry ?? defaultWranglerEntry;
  const wranglerConfig = context.wranglerConfig ?? defaultWranglerConfig;
  const assertEmpty = async (database: string) => {
    const tables = (await readRemoteD1TableNames({ wranglerEntry, wranglerConfig, database })).filter((name) => !name.startsWith("_cf_"));
    if (tables.length) throw new Error(`The D1 database ${database} already holds ${tables.length} tables. Restore into a new, empty one.`);
  };
  if (options.d1) await assertEmpty(options.d1);
  return withWorkspace(async (workspace) => {
    const { manifest, dump } = await fetchBackup(context, options.backup, workspace);
    if (!manifest.evidence) {
      if (options.d1) throw new Error(`Backup ${manifest.id} is a ${manifest.provider} dump; --d1 loads only a D1 backup.`);
      await mkdir(output, { mode: 0o700 });
      await pipeline(createReadStream(dump), createWriteStream(join(output, manifest.dump.filename), { flags: "wx", mode: 0o600 }));
    } else {
      assertSameRelease(manifest);
      const rebuilt = await rebuild(context, dump, manifest.evidence, workspace);
      if (rebuilt.receipt.portabilityManifest.fingerprint !== manifest.fingerprint && manifest.fingerprint !== null) {
        throw new Error(`Backup ${manifest.id} rebuilds to a different database than it recorded.`);
      }
      await mkdir(output, { mode: 0o700 });
      const files = { "canonical.sqlite3": rebuilt.canonical, "source.sql": rebuilt.dump };
      for (const [name, from] of Object.entries(files)) {
        await pipeline(createReadStream(from), createWriteStream(join(output, name), { flags: "wx", mode: 0o600 }));
      }
      const canonical = new DatabaseSync(join(output, "canonical.sqlite3"), { readOnly: true });
      let imports: string[];
      try {
        const written = await writeD1RestoreSql(canonical, output);
        imports = written.files;
        context.log(`rebuilt: ${written.rows} rows in ${written.statements} statements`);
      } finally {
        canonical.close();
      }
      if (options.d1) {
        await assertEmpty(options.d1);
        for (const file of imports) await runWrangler(wranglerEntry, ["d1", "execute", options.d1, "--remote", "--yes", "--file", file, "--config", wranglerConfig]);
        // The proof: the database just loaded, exported again, is the one backed up.
        const loaded = await exportDump(context, options.d1, workspace);
        const again = await rebuild(context, loaded.dump, loaded.evidence, workspace);
        if (again.receipt.portabilityManifest.fingerprint !== rebuilt.receipt.portabilityManifest.fingerprint) {
          throw new Error(`${options.d1} does not hold what backup ${manifest.id} holds. Delete it, create it again and repeat.`);
        }
        context.log(`${options.d1}: every table matches the backup`);
      }
    }
    if (options.media && context.media) await restoreMedia(context, context.media, manifest, workspace);
    return manifest;
  });
}

async function restoreMedia(context: BackupContext, target: S3Store, manifest: BackupManifest, workspace: string): Promise<void> {
  if (!manifest.media) throw new Error(`Backup ${manifest.id} holds no media.`);
  const present = new Set((await target.list()).map(({ key }) => key));
  // Only what is missing: a repeat continues, and nothing newer is overwritten.
  const missing = manifest.media.filter(({ key }) => !present.has(key));
  await eachOf(missing, async (entry) => {
    const file = join(workspace, `media-${randomBytes(6).toString("hex")}`);
    try {
      const { headers } = await getSealed<{ headers: Record<string, string> }>(context, entry.object, file);
      await target.putFile(entry.key, file, headers);
    } finally {
      await rm(file, { force: true });
    }
  });
  context.log(`media: ${missing.length} objects restored, ${manifest.media.length - missing.length} already there`);
}

export function s3FromEnvironment(prefix: "BACKUP" | "MEDIA", env: NodeJS.ProcessEnv): S3Store | null {
  const url = env[`${prefix}_S3_URL`]?.trim();
  if (!url) return null;
  const required = (name: string) => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`${name} is required with ${prefix}_S3_URL.`);
    return value;
  };
  const location: S3Location = {
    url,
    accessKeyId: required(`${prefix}_S3_ACCESS_KEY_ID`),
    secretAccessKey: required(`${prefix}_S3_SECRET_ACCESS_KEY`),
    region: env[`${prefix}_S3_REGION`]?.trim() || "auto",
  };
  return new S3Store(location);
}

const describe = (manifest: BackupManifest) => [
  manifest.id,
  manifest.provider,
  manifest.schema,
  `${manifest.dump.bytes} bytes`,
  manifest.fingerprint ? `${manifest.tableCount} tables, ${manifest.rowCount} rows, proven` : manifest.provider === "d1" ? "NOT PROVEN" : "not checked",
  manifest.media ? `${manifest.media.length} media objects` : "no media",
].join("  ");

async function main(argv: readonly string[]): Promise<void> {
  const [command, ...rest] = argv.filter((argument) => argument !== "--");
  const flags: Record<string, string | true> = {};
  const allowed: Record<string, readonly string[]> = {
    create: ["d1", "file", "provider", "keep", "config"], list: [], verify: ["backup"], restore: ["out", "backup", "d1", "media", "config"],
  };
  if (!command || !allowed[command]) throw new Error("Usage: store:backup create|list|verify|restore (see the header of scripts/store-backup.ts).");
  for (let index = 0; index < rest.length; index += 1) {
    const name = rest[index]!.replace(/^--/, "");
    if (!allowed[command].includes(name)) throw new Error(`store:backup ${command} has no ${rest[index]}.`);
    if (name === "media") flags[name] = true;
    else {
      const value = rest[index += 1];
      if (!value || value.startsWith("--")) throw new Error(`--${name} needs a value.`);
      flags[name] = value;
    }
  }
  const flag = (name: string) => typeof flags[name] === "string" ? flags[name] : undefined;
  const store = s3FromEnvironment("BACKUP", process.env);
  if (!store) throw new Error("BACKUP_S3_URL is required: https://<endpoint>/<bucket>[/<prefix>].");
  const media = s3FromEnvironment("MEDIA", process.env);
  const context: BackupContext = {
    store, media, key: parseBackupKey(process.env.BACKUP_KEY),
    wranglerConfig: flag("config") ? resolve(flag("config")!) : undefined,
    sqliteBinary: process.env.SQLITE3_BIN?.trim() || "sqlite3",
    log: (line) => console.log(line),
  };
  if (command === "list") {
    const { manifests, unreadable } = await listBackups(context);
    const lines = [...manifests.map(describe), ...unreadable.map(({ id, reason }) => `${id}  CANNOT BE OPENED: ${reason}`)];
    console.log(lines.length ? lines.sort().reverse().join("\n") : "No backups.");
  } else if (command === "verify") {
    console.log(`verified  ${describe(await verifyBackup(context, flag("backup")))}`);
  } else if (command === "create") {
    const keep = Number(flag("keep") ?? 30);
    if (!Number.isInteger(keep) || keep < 1) throw new Error("--keep must be a whole number of backups, at least 1.");
    const provider = flag("provider");
    if (Boolean(flag("d1")) === Boolean(flag("file"))) throw new Error("create needs exactly one of --d1 or --file.");
    if (flag("file") && provider !== "turso" && provider !== "postgres") throw new Error("--file needs --provider turso or postgres.");
    if (!media) console.warn("MEDIA_S3_URL is not set: this backup holds the database only, no media.");
    const source = flag("d1") ? { d1: flag("d1")! } : { file: flag("file")!, provider: provider as "turso" | "postgres" };
    console.log(`backed up  ${describe(await createBackup(context, { source, keep }))}`);
  } else {
    if (!flag("out")) throw new Error("restore needs --out <new directory>.");
    const manifest = await restoreBackup(context, { outputDirectory: resolve(flag("out")!), backup: flag("backup"), d1: flag("d1"), media: flags.media === true });
    console.log(`restored  ${describe(manifest)}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
