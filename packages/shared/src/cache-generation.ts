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
  CF_VERSION_METADATA?: { id?: unknown } | null;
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
