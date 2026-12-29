import { sql, type SQL } from "drizzle-orm";
import { PaymentPlanStatus, paymentPlans } from "@scalius/database/schema";

/** An order's payment plan status (a deposit online, the rest in cash or later), null without a plan: its id bound, or the outer row's qualified column. */
export function orderPaymentPlanStatusSql(orderId: string | SQL): SQL<string | null> {
    return sql<string | null>`(SELECT ${paymentPlans.status} FROM ${paymentPlans} WHERE ${paymentPlans.orderId} = ${orderId})`;
}

/** What a plan becomes once its deposit is paid: it waits for cash at the door, or it is done and the rest is the order's plain balance. */
export const planAfterDepositSql = () =>
    sql<string>`CASE WHEN ${paymentPlans.rest} = 'later' THEN ${PaymentPlanStatus.COMPLETED} ELSE ${PaymentPlanStatus.DEPOSIT_PAID} END`;
