// The writes that keep an old storefront address leading to its new one
// (`url_redirects`, products/url-redirects.ts), for the batch of the record
// whose handle changes: a product, category, brand, page or article.
import { urlRedirects } from "@scalius/database/schema";
import { safeBatch, type Database } from "@scalius/database/client";
import { and, eq, ne, sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { nanoid } from "nanoid";

export const newRedirectId = () => `rdr_${nanoid(16)}`;

/** The columns every change of a redirect sets: its revision advances once. */
export const advancedRedirect = () => ({ revision: sql`${urlRedirects.revision} + 1`, updatedAt: sql`unixepoch()` });

/** Adds `fromPath` -> `toPath`, or re-points the redirect from `fromPath` (its revision advances only when its target moves). */
export function upsertRedirect(db: Database, fromPath: string, toPath: string, landed: SQL = sql`1 = 1`): BatchItem<"sqlite"> {
  return db.insert(urlRedirects)
    // Every column in the table's own order, as Drizzle names them in the insert.
    .select(sql`SELECT ${newRedirectId()}, ${fromPath}, ${toPath}, 1, unixepoch(), unixepoch() WHERE ${landed}`)
    .onConflictDoUpdate({ target: urlRedirects.fromPath, set: { toPath, ...advancedRedirect() }, setWhere: ne(urlRedirects.toPath, toPath) });
}

/**
 * The statements that make `fromPath` lead to `toPath`, for the caller's own
 * batch: the new address stops redirecting (it is a page again), every
 * redirect that led to the old address now leads to the new one, then the old
 * address leads to the new one. Order matters: A -> B then B -> A leaves only
 * B -> A, never a loop. With `landed` they write only when it holds: a
 * conditional UPDATE earlier in the batch that changed no row renamed nothing.
 */
export function buildUrlRedirectStatements(db: Database, fromPath: string, toPath: string, landed?: SQL): BatchItem<"sqlite">[] {
  if (fromPath === toPath) return [];
  return [
    db.delete(urlRedirects).where(and(eq(urlRedirects.fromPath, toPath), landed)),
    db.update(urlRedirects).set({ toPath, ...advancedRedirect() }).where(and(eq(urlRedirects.toPath, fromPath), landed)),
    upsertRedirect(db, fromPath, toPath, landed),
  ];
}

/**
 * Runs a record's conditional UPDATE (its `returning()` row, or undefined)
 * with the redirects its new address needs, in one batch; alone when its
 * address stays.
 */
export async function updateWithRedirects<Row>(
  db: Database,
  update: { get(): Promise<Row | undefined> },
  redirects: readonly BatchItem<"sqlite">[],
  /** What the update asks about other rows, held (`holdRows`). */
  holds: readonly BatchItem<"sqlite">[] = [],
): Promise<Row | undefined> {
  if (redirects.length + holds.length === 0) return update.get();
  const results = await safeBatch(db, [...holds, update, ...redirects] as never) as unknown as Row[][];
  return results[holds.length]![0];
}
