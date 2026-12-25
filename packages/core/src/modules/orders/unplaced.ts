// An online checkout that ends before its payment was never an order. Its row
// reads `cancelled` like a placed order that was cancelled, so the write that
// ends it, the cleanup's or staff's, also puts it away (`deleted_at`): the
// order list and every count leave it out, and it stands among the abandoned
// checkouts.
import { abandonedCheckouts, orders } from "@scalius/database/schema";
import { sql, type SQL } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { qualifiedColumn } from "../../utils/qualified-column";
import { lateMoneyToReturnSql } from "../payments";

/** `deleted_at` of a checkout that ends unpaid. Money that came late and staff must return keeps it in view. */
export function putAwaySql(): SQL {
    return sql`CASE WHEN ${lateMoneyToReturnSql(qualifiedColumn(orders.id))} THEN NULL ELSE unixepoch() END`;
}

/**
 * Its row among the abandoned checkouts, as the order stood before it ended.
 * One staff ended (`byStaff`) is noted as abandoned already, so it is never
 * announced (`checkout.abandoned`): no app reminds a buyer of what staff cancelled.
 */
export function abandonedCheckoutInsert(db: Database, order: typeof orders.$inferSelect, { byStaff = false } = {}) {
    return db.insert(abandonedCheckouts).values({
        id: `ab_ch_sys_${order.id}`,
        checkoutId: order.id,
        customerPhone: order.customerPhone,
        checkoutData: JSON.stringify(order),
        createdAt: order.createdAt || new Date(),
        updatedAt: order.updatedAt || new Date(),
        ...(byStaff ? { abandonedAt: new Date() } : {}),
    }).onConflictDoNothing();
}
