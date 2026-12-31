// A category keeps its picture as an address (`categories.image_url`), not as a media id: any https address is
// allowed there. For one of the store's own files that text is the file's published address, so it follows what the
// file gets later: written by the category's save (publishedFileAddressSql) and by the file's (refreshKeptAddresses),
// and read with shownAddress.
import { categories, media } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import { mediaVariantObjectKey, withoutMediaMark } from "@scalius/shared/media-variants";
import { and, eq, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { currentPublicMediaBase, storedAddressUrl } from "../../integrations/storage";
import { filesObjectKeyOfUrl, uploadKeyOfPath } from "./files-image";
import { publishedMediaObjectKey } from "./presentation";

/** The select column of a picture kept as an address: every reader of one names it with this, never the bare column. */
export function shownAddress(column: SQLWrapper) {
  return sql`${column}`.mapWith((address: string): string | null => storedAddressUrl(address));
}

/**
 * The value a write stores for a picture chosen by its address: for one of the store's own files the address that file
 * is published at in the moment of the write, mark included; any other address as it came.
 */
export function publishedFileAddressSql(url: string): string | SQL<string> {
  const base = currentPublicMediaBase();
  // Without a media address a file's address is its bare key.
  const objectKey = base ? filesObjectKeyOfUrl(url) : uploadKeyOfPath(withoutMediaMark(url));
  if (objectKey === null) return url;
  return sql<string>`coalesce((SELECT ${base ? `${base}/` : ""} || ${publishedMediaObjectKey()} FROM ${media} WHERE ${media.objectKey} = ${objectKey}), ${url})`;
}

/**
 * After a file's renditions, its ground or its focus point are saved: the categories whose picture it is keep its published address of
 * now. Their revision stays: nobody edited them. Read first, since a write to the table, even of no row, tells every
 * open dashboard that the categories changed.
 */
export async function refreshKeptAddresses(db: Database, objectKey: string, variantWidth: number): Promise<void> {
  const shown = await db.select({ id: categories.id, address: categories.imageUrl }).from(categories)
    .where(sql`instr(${categories.imageUrl}, ${objectKey}) > 0`).all();
  if (shown.length === 0) return;
  const file = await db.select({ published: publishedMediaObjectKey() }).from(media).where(eq(media.objectKey, objectKey)).get();
  if (!file?.published) return;
  const sized = mediaVariantObjectKey(objectKey, variantWidth);
  for (const { id, address } of shown) {
    const start = address!.indexOf(objectKey);
    const kept = address!.slice(start);
    if (kept === file.published || ![objectKey, sized].includes(withoutMediaMark(kept))) continue;
    await db.update(categories).set({ imageUrl: `${address!.slice(0, start)}${file.published}` })
      .where(and(eq(categories.id, id), eq(categories.imageUrl, address!)));
  }
}
