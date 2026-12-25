// The D1 database's size, saved once a day (settings, `maintenance/database-size`):
// the pace Home and Settings read "until when there is room" from.
import { getDatabaseProviderForClient, type Database } from "@scalius/database/client";
import { databaseRoom, readD1DatabaseStorage, withTodaysSize, type DatabaseRoom } from "@scalius/core/modules/platform";
import { readMaintenanceCursor } from "./cursor";

const KEY = "database-size";
const d1Of = (db: Database, env: Env) => getDatabaseProviderForClient(db) === "d1" && env.DB ? env.DB : null;

export async function saveDatabaseSize(db: Database, env: Env, now: number): Promise<void> {
  const binding = d1Of(db, env);
  const storage = binding ? await readD1DatabaseStorage(binding) : null;
  if (!storage) return;
  const saved = await readMaintenanceCursor(db, KEY);
  await saved.save(withTodaysSize(saved.value, storage.usedBytes, now));
}

/** The size now and until when there is room; null on Turso and PostgreSQL, or when D1 reports no size. */
export async function readDatabaseRoom(db: Database, env: Env, now = Date.now()): Promise<DatabaseRoom | null> {
  const binding = d1Of(db, env);
  if (!binding) return null;
  const [storage, saved] = await Promise.all([readD1DatabaseStorage(binding), readMaintenanceCursor(db, KEY)]);
  return storage && databaseRoom(storage, saved.value, now);
}
