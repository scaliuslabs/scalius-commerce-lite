import { sql, type SQL } from "drizzle-orm";
import { paymentPlans } from "@scalius/database/schema";

/** An order's payment plan status (a deposit online, the rest in cash), null without a plan: its id bound, or the outer row's qualified column. */
export function orderPaymentPlanStatusSql(orderId: string | SQL): SQL<string | null> {
    return sql<string | null>`(SELECT ${paymentPlans.status} FROM ${paymentPlans} WHERE ${paymentPlans.orderId} = ${orderId})`;
}
