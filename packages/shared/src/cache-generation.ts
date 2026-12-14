/**
 * Worker version metadata (`"version_metadata": { "binding":
 * "CF_VERSION_METADATA" }` in each Worker's Wrangler config).
 *
 * Every public API and storefront cache key carries the Worker version, so a
 * cached response never outlives the code that produced it: a deploy (or a
 * restart or reload of `wrangler dev`, which assigns a fresh id every time)
 * starts from an empty cache, with no purge. The id is the same in every
 * isolate of a version, so entries are still shared across isolates and
 * requests. Data changes are the dependency proofs' business
 * (`@scalius/shared/cache-frontier`).
 */
export interface WorkerVersionMetadataEnv {
  CF_VERSION_METADATA?: { id?: unknown; tag?: unknown } | null;
}

const WORKER_VERSION_PATTERN = /^[0-9A-Za-z-]{1,64}$/;

/**
 * The running Worker version id, or `null` when the binding is missing (then
 * nothing is cached: an unversioned key could serve another build's payload).
 */
export function readWorkerVersion(env: WorkerVersionMetadataEnv | null | undefined): string | null {
  const id = env?.CF_VERSION_METADATA?.id;
  return typeof id === "string" && WORKER_VERSION_PATTERN.test(id) ? id : null;
}

const WORKER_COMMIT_PATTERN = /^[0-9a-f]{7,40}(?:-dirty)?$/;

/**
 * The commit the running Worker version was deployed from: its version tag,
 * which scripts/deploy.mjs sets to the short commit (`-dirty` appended when
 * the tree had changes). Null for an untagged version (`wrangler dev`, a
 * deploy that bypassed the script, or a version Cloudflare created without
 * one) and for any tag that is not a commit.
 */
export function readWorkerCommit(env: WorkerVersionMetadataEnv | null | undefined): string | null {
  const tag = env?.CF_VERSION_METADATA?.tag;
  return typeof tag === "string" && WORKER_COMMIT_PATTERN.test(tag) ? tag : null;
}
