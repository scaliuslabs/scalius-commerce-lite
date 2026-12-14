// The one way a seal test checks a snapshot against its break ledger and the
// last release (lock.ts). Test-only: it reads files and git, through runtime
// specifiers that keep Node types out of this Workers package (as
// plugins/abi.snapshot.test.ts does).
import { expect } from "vitest";
import { CONTRACT_ADVISORIES_DIR, contractOpenBreaks, sha256Hex, type LedgerEntry, type OpenBreak, type ReleasedSeal } from "./lock";

interface NodeIo {
  readFileSync(path: string, encoding: "utf8"): string;
  writeFileSync(path: string, text: string): void;
  mkdirSync(path: string, options: { recursive: true }): unknown;
  existsSync(path: string): boolean;
  resolve(...paths: string[]): string;
  relative(from: string, to: string): string;
  fileURLToPath(url: string | URL): string;
}

let io: Promise<NodeIo> | null = null;

function node(): Promise<NodeIo> {
  io ??= Promise.all(["node:fs", "node:path", "node:url"].map((specifier) => import(/* @vite-ignore */ specifier)))
    .then(([fs, path, url]) => ({ ...url, ...fs, ...path }) as NodeIo);
  return io;
}

/** The repository root (this file is packages/shared/src/contract/seal.testing.ts). */
export async function repositoryRoot(): Promise<string> {
  const { fileURLToPath } = await node();
  return fileURLToPath(new URL("../../../../", import.meta.url));
}

interface Judge {
  lastReleaseTag(root: string): string | null;
  releasedSeal(root: string, tag: string, seal: { path: string; ledger: string }): ReleasedSeal;
}

let releaseTag: Promise<{ judge: Judge; tag: string | null }> | null = null;

/** A seal's snapshot and ledger at the last release tag (the judge's, scripts/contract-lock.mjs), or null in a clone without one. */
export async function lastRelease(path: string, ledger: string): Promise<ReleasedSeal | null> {
  releaseTag ??= (async () => {
    const judge = await import(/* @vite-ignore */ new URL("../../../../scripts/contract-lock.mjs", import.meta.url).href) as Judge;
    return { judge, tag: judge.lastReleaseTag(await repositoryRoot()) };
  })();
  const { judge, tag } = await releaseTag;
  return tag === null ? null : judge.releasedSeal(await repositoryRoot(), tag, { path, ledger });
}

export interface SealedSnapshot {
  /** The snapshot file: a file URL (`new URL("./x.json", import.meta.url)`) or an absolute path. */
  file: string | URL;
  /** The ledger's name for it (each ledger keeps the names its entries already use). */
  snapshot: string;
  /** The break ledger: a file URL or an absolute path. */
  ledgerFile: string | URL;
  ledger: readonly LedgerEntry[];
  current: string;
  breakingChanges: (before: string, after: string) => readonly string[];
}

/** A file's text (a test reads its snapshots and fixtures through this, without Node types). */
export async function readText(file: string | URL): Promise<string> {
  const { readFileSync, fileURLToPath } = await node();
  return readFileSync(typeof file === "string" ? file : fileURLToPath(file), "utf8");
}

/** A file URL or path as an absolute path (a URL's `%20` decoded). */
export async function filePath(file: string | URL): Promise<string> {
  const { fileURLToPath } = await node();
  return typeof file === "string" ? (file.startsWith("file:") ? fileURLToPath(file) : file) : fileURLToPath(file);
}

/** The committed text of a snapshot, or null before the first one. */
export async function committedSnapshot(file: string | URL): Promise<string | null> {
  const { readFileSync, existsSync } = await node();
  const path = await filePath(file);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

/**
 * Records what a seal test generated for a snapshot in this run
 * (`SCALIUS_CONTRACT_RUN`): the contract judge's `--run` then requires one
 * record per registered seal, equal to the committed file, so a seal test that
 * was skipped, never reached the helper, or sealed a file it read back from
 * disk is caught. A no-op outside such a run.
 */
async function recordGenerated(path: string, current: string): Promise<void> {
  const run = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.SCALIUS_CONTRACT_RUN;
  if (!run || !/^[\w-]{1,64}$/.test(run)) return;
  const { mkdirSync, writeFileSync, resolve } = await node();
  const dir = resolve(await repositoryRoot(), "node_modules/.cache/contract-runs", run);
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, `${(await sha256Hex(path)).slice(0, 16)}.json`), JSON.stringify({ path, sha256: await sha256Hex(current) }));
}

/** What the ledger refuses in moving from the last release's snapshot (or, with no release tag here, the committed one) to the current one. Empty: it may be sealed. */
export async function openContractBreaks(seal: SealedSnapshot, committed?: string | null): Promise<OpenBreak[]> {
  const { relative, readFileSync, existsSync, resolve } = await node();
  const root = await repositoryRoot();
  const path = relative(root, await filePath(seal.file));
  await recordGenerated(path, seal.current);
  return contractOpenBreaks({
    snapshot: seal.snapshot,
    committed: committed === undefined ? await committedSnapshot(seal.file) : committed,
    current: seal.current,
    breakingChanges: seal.breakingChanges,
    ledger: seal.ledger,
    released: await lastRelease(path, relative(root, await filePath(seal.ledgerFile))),
    advisory: (id) => {
      const file = resolve(root, CONTRACT_ADVISORIES_DIR, `${id}.md`);
      return /^[\w-]+$/.test(id) && existsSync(file) ? readFileSync(file, "utf8") : null;
    },
    today: new Date().toISOString().slice(0, 10),
  });
}

/** Refuses what the ledger does not accept, then seals the current snapshot, in one test so `vitest -u` cannot write past a refusal. */
export async function sealCompatibly(seal: SealedSnapshot & { message?: string }): Promise<void> {
  const { relative } = await node();
  const name = relative(await repositoryRoot(), await filePath(seal.ledgerFile));
  expect(await openContractBreaks(seal), seal.message ?? `Breaking changes in ${seal.snapshot} since the last release. Keep the old shape, or add these entries with a reason and type "break" to ${name}.`).toEqual([]);
  await expect(seal.current).toMatchFileSnapshot(await filePath(seal.file));
}
