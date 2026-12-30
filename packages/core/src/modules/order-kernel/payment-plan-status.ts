import { and, eq, gt, sql, type SQL } from "drizzle-orm";
import { PaymentPlanStatus, paymentPlans } from "@scalius/database/schema";

/**
 * A plan that still says how the order is paid. An app's deposit, once paid,
 * says nothing more: the rest is the order's plain balance, cash only when its
 * method is (staff switched it), so no plan is read then. Nor is one that is
 * done although nobody paid its deposit: the order comes to no more than that
 * now, and is asked for as one plain sum. It binds no value of
 * its own: the order list reads it beside a full page of ids, D1's 100 binds.
 */
const planInForce = sql`NOT (${paymentPlans.status} = ${sql.raw(`'${PaymentPlanStatus.COMPLETED}'`)} AND (COALESCE(${paymentPlans.rest}, '') = 'later' OR ${paymentPlans.depositPaidAt} IS NULL))`;

/** `planInForce` of a plan read, or about to be written: its status, null when it says nothing. */
export const planStatusInForce = (plan: Pick<typeof paymentPlans.$inferSelect, "status" | "rest" | "depositPaidAt"> | null) =>
    plan && !(plan.status === PaymentPlanStatus.COMPLETED && (plan.rest === "later" || plan.depositPaidAt === null)) ? plan.status : null;

/** An order's payment plan in force. */
export const orderPlanInForce = (orderId: string) => and(eq(paymentPlans.orderId, orderId), planInForce);

/** The order's status under its plan in force (a deposit online, the rest in cash or later), null without one: its id bound, or the outer row's qualified column. */
export function orderPaymentPlanStatusSql(orderId: string | SQL): SQL<string | null> {
    return sql<string | null>`(SELECT ${paymentPlans.status} FROM ${paymentPlans} WHERE ${paymentPlans.orderId} = ${orderId} AND ${planInForce})`;
}

/** An order's plan that splits it in two, for its pages: one whose app asked for all of it has no second part. */
export const orderSplitPlan = (orderId: string) => and(eq(paymentPlans.orderId, orderId), gt(paymentPlans.balanceDueMinor, 0));

/** What a plan becomes once its deposit is paid: it waits for cash at the door, or it is done and the rest is the order's plain balance. */
export const planAfterDepositSql = () =>
    sql<string>`CASE WHEN ${paymentPlans.rest} = 'later' THEN ${PaymentPlanStatus.COMPLETED} ELSE ${PaymentPlanStatus.DEPOSIT_PAID} END`;
