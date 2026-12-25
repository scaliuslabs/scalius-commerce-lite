// The D1 database's size, kept once a day beside the retention job's position
// (`maintenance/order-history`, its `sizes`), which that job reads and writes
// anyway: the pace Home and Settings read "until when there is room" from.
import { getDatabaseProviderForClient, type Database } from "@scalius/database/client";
import { databaseRoom, readD1DatabaseStorage, withTodaysSize, type DatabaseRoom, type DatabaseSizes } from "@scalius/core/modules/platform";
import { readMaintenanceCursor } from "./cursor";

const d1Of = (db: Database, env: Env) => getDatabaseProviderForClient(db) === "d1" && env.DB ? env.DB : null;

function savedSizes(cursor: Record<string, string>): DatabaseSizes {
  try {
    return JSON.parse(cursor.sizes ?? "{}") as DatabaseSizes;
  } catch {
    return {};
  }
}

/** The saved sizes with today's in, to save with the position; null on Turso and PostgreSQL, where nothing is asked. */
export async function databaseSizesToday(db: Database, env: Env, cursor: Record<string, string>, now: number): Promise<string | null> {
  const binding = d1Of(db, env);
  if (!binding) return null;
  const storage = await readD1DatabaseStorage(binding);
  return JSON.stringify(storage ? withTodaysSize(savedSizes(cursor), storage.usedBytes, now) : savedSizes(cursor));
}

/** The size now and until when there is room; null on Turso and PostgreSQL, or when D1 reports no size. */
export async function readDatabaseRoom(db: Database, env: Env, now = Date.now()): Promise<DatabaseRoom | null> {
  const binding = d1Of(db, env);
  if (!binding) return null;
  const [storage, saved] = await Promise.all([readD1DatabaseStorage(binding), readMaintenanceCursor(db, "order-history")]);
  return storage && databaseRoom(storage, savedSizes(saved.value), now);
}
