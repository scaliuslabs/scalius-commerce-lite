// Keyset pages of a database resource list (audit L9): `cursor` + `limit` +
// `updatedSince` in, `{ <plural>, nextCursor }` out, in (updatedAt, id)
// order so a sync walks every change once without offsets or counts. A page
// stops early before its JSON passes the response budget, so a list always
// fits an app or agent result. The page's rows (or ids) are read first, then
// what each answers, in one batched read.
import { z } from "@hono/zod-openapi";
import { and, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { encodeListCursorOrNull, type CursorValue, type ListCursor, type ListCursorShape } from "@scalius/shared/pagination";
import { keysetCondition, readListCursor, type KeysetOrder } from "@scalius/core/utils/keyset";
import type { Database } from "@scalius/database/client";
import { settledBefore } from "@scalius/database/settled-writes";
import { UPDATED_SINCE, updatedSinceWords } from "./updated-since-gaps";

/** A page stops before its JSON passes this (an app or agent result is 64 KiB). */
const PAGE_BYTE_BUDGET = 56 * 1024;
const DEFAULT_PAGE = 20;
const MAX_PAGE = 50;

/** `cursor`, `limit` (at most `max`, `fallback` when omitted) and `updatedSince` query fields; `list`: one whose promise or gap is known (updated-since-gaps.ts). */
export function resourcePageQueryWith(max: number, fallback: number, list?: Parameters<typeof updatedSinceWords>[0]) {
  return {
    cursor: z.string().max(1024).optional().openapi({ description: "The `nextCursor` of the page before; leave it out for the first page." }),
    limit: z.coerce.number().int().min(1).max(max).default(fallback)
      .openapi({ description: "At most this many records; a page may hold fewer to stay within the response budget." }),
    updatedSince: z.string().datetime({ offset: true }).optional()
      .openapi({ description: list ? updatedSinceWords(list) : UPDATED_SINCE }),
  };
}

export const resourcePageQuery = resourcePageQueryWith(MAX_PAGE, DEFAULT_PAGE);
/** The same, of a list whose promise or gap is known. */
export const resourcePageQueryOf = (list: Parameters<typeof updatedSinceWords>[0]) => resourcePageQueryWith(MAX_PAGE, DEFAULT_PAGE, list);

/** Whole seconds since the epoch of an ISO 8601 time (timestamps are stored in seconds). */
export function epochSeconds(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}

/** A resource's `updatedAt` (an ISO string or a timestamp column's Date) in the cursor's whole seconds. */
export function updatedSeconds(updatedAt: string | Date | null): number {
  if (updatedAt instanceof Date) return Math.floor(updatedAt.getTime() / 1000);
  return updatedAt ? epochSeconds(updatedAt) : 0;
}

/** Ascending (updatedAt, id): the order of every resource list; `desc` for one a person reads, newest change first. */
export function updatedOrder(column: SQLWrapper, id: SQLWrapper, direction: KeysetOrder["direction"] = "asc"): KeysetOrder {
  return { column, id, direction };
}

/** The page a list was asked for. */
interface PageQuery { cursor?: string; limit: number; ids?: string }
/**
 * What an app may follow by `updatedSince` says the column it follows; a list
 * that takes no `updatedSince` has none. So a query that carries one cannot be
 * handed to a page that would not hear of it.
 */
type Followed =
  | { query: PageQuery & { updatedSince?: string }; db: Database; updated: SQLWrapper }
  | { query: PageQuery & { updatedSince?: undefined }; db?: undefined; updated?: undefined };

/**
 * The rows a follower may be shown: changed at or after `updatedSince`, and only
 * once nothing can be written behind them any more (`settledBefore`). The one
 * place of every list that takes `updatedSince`. Rows asked for by id are no
 * walk: they come at once.
 */
async function followedRows(followed: Followed): Promise<SQL[]> {
  const { query, db, updated } = followed;
  if (!db || query.updatedSince === undefined) return [];
  const since = sql`${updated} >= ${epochSeconds(query.updatedSince)}`;
  return query.ids === undefined ? [since, sql`${updated} < ${await settledBefore(db)}`] : [since];
}

/**
 * One page of rows in a keyset order the caller defines: `after` is the rows
 * past a decoded cursor of `shape`, `position` a row's place in that order
 * (its sort values and its unique tiebreaker), `key` what names one record in
 * a row and in its item alike.
 *
 * The next cursor is always a row's place as this page found it. A record
 * that changed between the two reads moves to a later page, never the cursor
 * with it, so no record between is skipped; one deleted between them is left
 * out of the page and still counts as read. A follower is not shown the one
 * that changed: its new time is past what is held back, and the next sync
 * would begin there, behind other changes nobody was told of. It comes with
 * them.
 */
export async function keysetRowsPage<Row, Item>(options: Followed & {
  shape: ListCursorShape;
  after: (cursor: ListCursor) => SQL;
  where: SQL[];
  rows: (where: SQL | undefined, limit: number) => Promise<Row[]>;
  load: (rows: Row[]) => Promise<Item[]> | Item[];
  position: (row: Row) => { values: CursorValue[]; id: string };
  key: { row: (row: Row) => string; item: (item: Item) => string };
}): Promise<{ items: Item[]; nextCursor: string | null }> {
  const { cursor, limit } = options.query;
  const follows = options.updated !== undefined && options.query.updatedSince !== undefined && options.query.ids === undefined;
  const where = [...options.where, ...await followedRows(options)];
  if (cursor) where.push(options.after(readListCursor(cursor, options.shape)));
  const found = await options.rows(where.length > 0 ? and(...where) : undefined, limit + 1);
  const rows = found.slice(0, limit);
  const loaded = rows.length > 0 ? await options.load(rows) : [];
  const timeOf = new Map(follows ? rows.map((row) => [options.key.row(row), Number(options.position(row).values[0])]) : []);
  const items = follows
    ? loaded.filter((item) => updatedSeconds((item as { updatedAt: string | Date | null }).updatedAt) <= timeOf.get(options.key.item(item))!)
    : loaded;
  const kept: Item[] = [];
  let bytes = 0;
  const encoder = new TextEncoder();
  for (const item of items) {
    const size = encoder.encode(JSON.stringify(item)).byteLength + 1;
    if (kept.length > 0 && bytes + size > PAGE_BYTE_BUDGET) break;
    kept.push(item);
    bytes += size;
  }
  const lastKey = kept.length < items.length ? options.key.item(kept.at(-1)!) : null;
  const last = lastKey !== null ? rows.find((row) => options.key.row(row) === lastKey) : found.length > rows.length ? rows.at(-1) : undefined;
  return {
    items: kept,
    nextCursor: last
      ? encodeListCursorOrNull({ sort: options.shape.sort, direction: options.shape.direction, ...options.position(last) })
      : null,
  };
}

/** What a resource list reads of each row first: its id, and its place in the order in whole seconds. */
export type ResourceRowFields = { id: SQL<string>; updatedAt: SQL<number> };

export function resourceRowFields(order: KeysetOrder): ResourceRowFields {
  return { id: sql<string>`${order.id}`, updatedAt: sql<number>`${order.column}`.mapWith(Number) };
}

/** One page of a resource list in (updatedAt, id) order (see the file comment): its ids, then their resources. */
export async function resourcePage<T extends { id: string }>(
  options: {
    order: KeysetOrder;
    db: Database;
    query: PageQuery & { updatedSince?: string };
    where: SQL[];
    ids: (fields: ResourceRowFields, where: SQL | undefined, limit: number) => Promise<{ id: string; updatedAt: number }[]>;
    load: (ids: string[]) => Promise<T[]>;
  },
): Promise<{ items: T[]; nextCursor: string | null }> {
  const fields = resourceRowFields(options.order);
  return keysetRowsPage({
    shape: { sort: "updatedAt", direction: options.order.direction, kinds: ["number"] },
    after: (cursor) => keysetCondition(options.order, cursor),
    query: options.query,
    db: options.db,
    updated: options.order.column,
    where: options.where,
    rows: (where, limit) => options.ids(fields, where, limit),
    load: (rows) => options.load(rows.map((row) => row.id)),
    position: (row) => ({ values: [row.updatedAt], id: row.id }),
    key: { row: (row) => row.id, item: (item) => item.id },
  });
}
