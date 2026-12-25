import { sql } from "drizzle-orm";
import type { Database } from "./types";

/**
 * PostgreSQL 12 to 18 compile a query to machine code when they price it above 100,000. The facet
 * counts and the reports group by expressions, which it prices thousands of times too high: compiling
 * took 1 to 5 s of a product search or a filtered category that runs in a tenth of a second.
 *
 * Kept by the database, not sent by the Worker: a pooler resets a session's settings and may refuse
 * them at connection. A role that does not own the database sets it for itself. New connections get it.
 */
export const POSTGRES_JIT_OFF_SQL = `DO $scalius_jit$ BEGIN
  EXECUTE format('ALTER DATABASE %I SET jit = off', current_database());
EXCEPTION WHEN insufficient_privilege THEN
  EXECUTE format('ALTER ROLE %I IN DATABASE %I SET jit = off', current_user, current_database());
END $scalius_jit$`;

/** Whether this store's connections still compile queries: a server or a restored copy may turn it on again. */
export async function readPostgresJit(db: Database): Promise<"on" | "off"> {
  const [row] = await db.all<{ jit: string } | [string]>(sql`SELECT current_setting('jit') AS jit`);
  return (Array.isArray(row) ? row[0] : row?.jit) === "off" ? "off" : "on";
}
