import { media } from "@scalius/database/schema";
import { holdNamed, isBatchGuardError, type Database } from "@scalius/database/client";
import { sql, type SQL } from "drizzle-orm";

export const MEDIA_REFERENCE_DELETING_MESSAGE =
  "The selected media is being deleted. Choose another image and try again.";

export function isMediaReferenceDeletingGuardError(error: unknown): boolean {
  return isBatchGuardError(error, "MEDIA_REFERENCE_DELETING");
}

/** A write's texts as one value to search; a line break is in no object key, and a database refuses a NUL. */
const searched = (texts: ReadonlyArray<string | null | undefined>) => texts.filter(Boolean).join("\n");

/** Reject a URL-bearing write once its referenced media object is being deleted. */
export function noDeletingMediaReferences(...texts: Array<string | null | undefined>): SQL | undefined {
  const value = searched(texts);
  // Media object keys are generated under this namespace.
  if (!value.includes("media/")) return undefined;
  return sql`NOT EXISTS (
    SELECT 1 FROM ${media}
    WHERE ${media.status} IN ('deleting', 'deleted')
      AND instr(${value}, ${media.objectKey}) > 0
  )`;
}

/**
 * For the batch that asks it, before the question. A text names its files by
 * their address, and a file is claimed for deletion once no text names it: the two
 * have no row in common, so they meet on this one.
 */
export const holdMediaReferences = (db: Database) => holdNamed(db, "media");

export async function hasDeletingMediaReference(
  db: Database,
  ...texts: Array<string | null | undefined>
): Promise<boolean> {
  const value = searched(texts);
  if (!value.includes("media/")) return false;
  const row = await db
    .select({ id: media.id })
    .from(media)
    .where(sql`${media.status} IN ('deleting', 'deleted') AND instr(${value}, ${media.objectKey}) > 0`)
    .limit(1)
    .get();
  return Boolean(row);
}
