// Who may do what is checked and written in one step. A check reads what the
// caller and the people it touches may do; the write comes after it, and
// another change in between would make the check worthless. So every change
// counts one row up, and a write's batch refuses when the count moved since
// its check read it: the check then runs once more on what is true now.
import { eq, sql } from "drizzle-orm";
import { buildBatchGuard, isBatchGuardError, type Database } from "@scalius/database/client";
import { systemKv } from "@scalius/database/schema";
import { ConflictError } from "@scalius/core/errors";

const REVISION_KEY = "staff-access:revision";
const MOVED = "STAFF_ACCESS_MOVED";
const ATTEMPTS = 3;

/** The statements that open the write's one batch: the refusal, and the count. */
export type AccessStep = readonly unknown[];

/**
 * The count alone, for a write that asks nobody: the identity provider's
 * handoff and the code's own roles. It opens their batch, so a change checked
 * before them is refused.
 */
export function accessMoved(db: Database) {
  return db.insert(systemKv).values({ key: REVISION_KEY, value: "1" })
    .onConflictDoUpdate({ target: systemKv.key, set: { value: sql`CAST(CAST(${systemKv.value} AS INTEGER) + 1 AS TEXT)` } });
}

/**
 * Runs `change`: it checks, then writes everything in one batch that begins
 * with `step`. Nothing is written when access moved in between, so `change`
 * runs again; it must do nothing else that lasts before its batch.
 */
export async function inAccessStep<T>(db: Database, change: (step: AccessStep) => Promise<T>): Promise<T> {
  const stored = sql`coalesce((SELECT ${systemKv.value} FROM ${systemKv} WHERE ${systemKv.key} = ${REVISION_KEY}), '0')`;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const revision = (await db.select({ value: systemKv.value }).from(systemKv).where(eq(systemKv.key, REVISION_KEY)).get())?.value ?? "0";
    try {
      return await change([
        buildBatchGuard(db, sql`${stored} = ${revision}`, MOVED),
        accessMoved(db),
      ]);
    } catch (error) {
      if (!isBatchGuardError(error, MOVED)) throw error;
    }
  }
  throw new ConflictError("Staff access is being changed by someone else right now. Try again.");
}
