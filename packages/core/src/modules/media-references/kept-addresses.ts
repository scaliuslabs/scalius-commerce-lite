// A category keeps its picture as an address (`categories.image_url`), not as a media id: any https address is
// allowed there. For one of the store's own files that text is the file's published address, so it follows what the
// file gets later: written by the category's save (publishedFileAddressSql) and by the file's (refreshKeptAddresses),
// and read with shownAddress.
import { categories, media } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import { MEDIA_GROUNDS, mediaVariantObjectKey, withoutMediaGround } from "@scalius/shared/media-variants";
import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { currentPublicMediaBase, storedAddressUrl } from "../../integrations/storage";
import { filesObjectKeyOfUrl, uploadKeyOfPath } from "./files-image";
import { publishedMediaObjectKey } from "./presentation";

/** The select column of a picture kept as an address: every reader of one names it with this, never the bare column. */
export function shownAddress(column: SQLWrapper) {
  return sql`${column}`.mapWith((address: string): string | null => storedAddressUrl(address));
}

/**
 * The value a write stores for a picture chosen by its address: for one of the store's own files the address that file
 * is published at in the moment of the write, ground's mark included; any other address as it came.
 */
export function publishedFileAddressSql(url: string): string | SQL<string> {
  const base = currentPublicMediaBase();
  // Without a media address a file's address is its bare key.
  const objectKey = base ? filesObjectKeyOfUrl(url) : uploadKeyOfPath(withoutMediaGround(url));
  if (objectKey === null) return url;
  return sql<string>`coalesce((SELECT ${base ? `${base}/` : ""} || ${publishedMediaObjectKey()} FROM ${media} WHERE ${media.objectKey} = ${objectKey}), ${url})`;
}

/**
 * After a file's renditions or its ground are saved: the categories whose picture it is keep its published address of
 * now. Their revision stays: nobody edited them.
 */
export async function refreshKeptAddresses(db: Database, objectKey: string, variantWidth: number): Promise<void> {
  const sized = mediaVariantObjectKey(objectKey, variantWidth);
  const before = sql`substr(${categories.imageUrl}, 1, instr(${categories.imageUrl}, ${objectKey}) - 1)`;
  const kept = sql`substr(${categories.imageUrl}, instr(${categories.imageUrl}, ${objectKey}))`;
  const published = sql<string>`(SELECT ${publishedMediaObjectKey()} FROM ${media} WHERE ${media.objectKey} = ${objectKey})`;
  const forms = [objectKey, sized, ...MEDIA_GROUNDS.map((ground) => `${sized}#${ground}`)];
  const outdated = sql`instr(${categories.imageUrl}, ${objectKey}) > 0
    AND ${kept} IN (${sql.join(forms.map((form) => sql`${form}`), sql`, `)}) AND ${kept} <> ${published}`;
  // Asked first: a write to the table, even of no row, tells every open dashboard that the categories changed.
  if (!await db.select({ id: categories.id }).from(categories).where(outdated).limit(1).get()) return;
  await db.update(categories).set({ imageUrl: sql`${before} || ${published}` }).where(outdated);
}
