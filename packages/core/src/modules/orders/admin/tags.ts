// An order's tags (0298): staff's and apps' labels, written as a customer's are
// (`normalizeCustomerTag`), at most 50 an order. Every id and tag is bound in
// one JSON value, so a request is a fixed number of statements whatever its
// size. A tag put on or taken off is `order.tags_changed`, one event a tag, by
// the table's triggers; the order's `updated_at` moves, for whoever syncs by it.
import type { Database } from "@scalius/database/client";
import { orders, orderTagLinks } from "@scalius/database/schema";
import { NotFoundError, ValidationError } from "@scalius/core/errors";
import { CUSTOMER_TAG_MAX_LENGTH, CUSTOMER_TAGS_PER_CUSTOMER_MAX, normalizeCustomerTag, normalizeCustomerTags } from "@scalius/shared/customer-marketing";
import { and, asc, eq, sql, type SQL } from "drizzle-orm";
import { inJsonArray } from "../../../utils/in-json-array";
import { qualifiedColumn } from "../../../utils/qualified-column";
import { writeOrderRows } from "../../order-kernel";

const ORDER_TAGS_MAX = CUSTOMER_TAGS_PER_CUSTOMER_MAX;
/** Orders one request tags. */
export const ORDER_TAG_BULK_MAX_ORDERS = 500;

const TAG_LENGTH = `A tag is 1 to ${CUSTOMER_TAG_MAX_LENGTH} characters.`;

function readTags(inputs: readonly string[]): string[] {
    const { tags, invalid } = normalizeCustomerTags(inputs);
    if (invalid.length > 0) throw new ValidationError(TAG_LENGTH, { invalid: invalid.slice(0, 5) });
    return tags;
}

/** Orders that have this tag, any case. */
export function orderHasTagCondition(input: string): SQL {
    const tag = normalizeCustomerTag(input);
    if (!tag) throw new ValidationError(TAG_LENGTH);
    return sql`${orders.id} IN (SELECT ${orderTagLinks.orderId} FROM ${orderTagLinks} WHERE ${orderTagLinks.tag} = ${tag})`;
}

async function existing(db: Database, orderIds: readonly string[]): Promise<string[]> {
    return (await db.select({ id: orders.id }).from(orders).where(inJsonArray(orders.id, orderIds)).orderBy(asc(orders.id)).all()).map((row) => row.id);
}

const moved = (db: Database, ids: readonly string[]) => db.update(orders).set({ updatedAt: sql`unixepoch()` }).where(inJsonArray(orders.id, ids));

/** A row for each of these orders and tags. */
function tagRows(db: Database, ids: readonly string[], tags: readonly string[], when?: SQL) {
    return db.select({
        orderId: sql<string>`${orders.id}`.as("order_id"), tag: sql<string>`tag_list.value`.as("tag"), createdAt: sql<number>`unixepoch()`.as("created_at"),
    }).from(orders).innerJoin(sql`json_each(${JSON.stringify(tags)}) AS tag_list`, sql`true`).where(and(inJsonArray(orders.id, ids), when));
}

/** Replaces one order's tags with exactly these. */
export async function setOrderTags(db: Database, orderId: string, inputs: readonly string[]): Promise<string[]> {
    const tags = readTags(inputs);
    if (tags.length > ORDER_TAGS_MAX) throw new ValidationError(`An order has at most ${ORDER_TAGS_MAX} tags.`);
    if ((await existing(db, [orderId])).length === 0) throw new NotFoundError("Order not found");
    await writeOrderRows(db, orderId, [
        db.delete(orderTagLinks).where(and(eq(orderTagLinks.orderId, orderId), sql`NOT ${inJsonArray(orderTagLinks.tag, tags)}`)),
        db.insert(orderTagLinks).select(tagRows(db, [orderId], tags)).onConflictDoNothing(),
        moved(db, [orderId]),
    ]);
    return [...tags].sort();
}

/**
 * Takes tags off and puts tags on many orders. An order whose tags would pass
 * the limit takes none of the new ones and is named; an order that does not
 * exist is named too.
 */
export async function tagOrders(db: Database, input: { orderIds: readonly string[]; add?: readonly string[]; remove?: readonly string[] }): Promise<{ orders: number; notFound: string[]; full: string[] }> {
    const add = readTags(input.add ?? []), remove = readTags(input.remove ?? []);
    if (add.length === 0 && remove.length === 0) throw new ValidationError("Add or remove at least one tag.");
    if (add.some((tag) => remove.includes(tag))) throw new ValidationError("A tag is in both add and remove.");
    const asked = [...new Set(input.orderIds)];
    const ids = await existing(db, asked);
    const found = new Set(ids);
    const counted = sql`(SELECT count(*) FROM ${orderTagLinks} AS has WHERE has.order_id = ${qualifiedColumn(orders.id)} AND has.tag NOT IN (SELECT value FROM json_each(${JSON.stringify([...add, ...remove])})))`;
    const full = add.length === 0 || ids.length === 0 ? [] : (await db.select({ id: orders.id }).from(orders)
        .where(and(inJsonArray(orders.id, ids), sql`${counted} + ${add.length} > ${ORDER_TAGS_MAX}`)).all()).map((row) => row.id);
    if (ids.length > 0) await writeOrderRows(db, ids, [
        ...(remove.length > 0 ? [db.delete(orderTagLinks).where(and(inJsonArray(orderTagLinks.orderId, ids), inJsonArray(orderTagLinks.tag, remove)))] : []),
        ...(add.length > 0 ? [db.insert(orderTagLinks).select(tagRows(db, ids, add, sql`${counted} + ${add.length} <= ${ORDER_TAGS_MAX}`)).onConflictDoNothing()] : []),
        moved(db, ids),
    ]);
    return { orders: ids.length - full.length, notFound: asked.filter((id) => !found.has(id)), full };
}
