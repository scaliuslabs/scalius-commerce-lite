import { CACHE_FRONTIER_CHECK_PATH, CACHE_FRONTIER_PATH } from "./cache-frontier";

const DATABASE_MIGRATION_RETRY_AFTER_SECONDS = 60;
export const DATABASE_MIGRATION_CODE = "database_migration_in_progress";

const ALLOWED_API_PROBE_PATHS = new Set([
  "/api/v1/health",
  "/api/v1/readyz",
  "/api/v1/meta",
]);

export interface DatabaseMigrationFreezeEnvironment {
  DATABASE_MIGRATION_FREEZE?: unknown;
}

export interface DatabaseMigrationFreezeResponseOptions {
  allowApiProbes?: boolean;
}

export function isDatabaseMigrationFrozen(
  env: DatabaseMigrationFreezeEnvironment,
): boolean {
  const value = String(env.DATABASE_MIGRATION_FREEZE ?? "")
    .trim()
    .toLowerCase();
  return value === "1" || value === "true" || value === "on";
}

/** What a write entry point throws while frozen: the same refusal the HTTP answer names. */
export class DatabaseMigrationFrozenError extends Error {
  readonly code = DATABASE_MIGRATION_CODE;
  constructor() {
    super("Commerce data migration is in progress. Please retry shortly.");
    this.name = "DatabaseMigrationFrozenError";
  }
}

/**
 * The guard of every Worker entry point that can write commerce data and is
 * not an HTTP request (those answer with `createDatabaseMigrationFreezeResponse`):
 * an RPC entry point throws, a scheduled one returns early.
 */
export function assertDatabaseWritable(env: DatabaseMigrationFreezeEnvironment): void {
  if (isDatabaseMigrationFrozen(env)) throw new DatabaseMigrationFrozenError();
}

/** Where the storefront Worker reads the store's photos (R2, no database). */
export const API_MEDIA_PREFIX = "/api/v1/media/";

/**
 * The probes, and what keeps the storefront's stored pages up while the store is closed: "did anything change?" and
 * the pages' photos. None of them writes.
 */
function isAllowedApiProbe(request: Request): boolean {
  const { pathname } = new URL(request.url);
  if (request.method === "POST") return pathname === CACHE_FRONTIER_CHECK_PATH;
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  return ALLOWED_API_PROBE_PATHS.has(pathname) || pathname === CACHE_FRONTIER_PATH || pathname.startsWith(API_MEDIA_PREFIX);
}

/**
 * Fail closed while the migration operator takes and verifies a database
 * snapshot.
 * API health/readiness probes may remain available so cutover can prove the
 * selected provider before buyer and merchant traffic is released.
 */
export function createDatabaseMigrationFreezeResponse(
  request: Request,
  env: DatabaseMigrationFreezeEnvironment,
  options: DatabaseMigrationFreezeResponseOptions = {},
): Response | null {
  if (!isDatabaseMigrationFrozen(env)) return null;
  if (options.allowApiProbes && isAllowedApiProbe(request)) return null;

  return Response.json({
    success: false,
    error: "Commerce data migration is in progress. Please retry shortly.",
    code: DATABASE_MIGRATION_CODE,
  }, {
    status: 503,
    headers: {
      "Cache-Control": "no-store",
      "Retry-After": String(DATABASE_MIGRATION_RETRY_AFTER_SECONDS),
    },
  });
}

export { DATABASE_MIGRATION_RETRY_AFTER_SECONDS };
