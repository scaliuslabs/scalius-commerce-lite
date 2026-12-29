// What a new address does to an order's delivery charge, as every order edit
// answers it: the details edit, the amendment preview and the app API.
import { deliveryDaysSchema } from "../../../schemas/delivery-promise";
import { z } from "@hono/zod-openapi";
import { DELIVERY_CHARGE_LOCKS } from "@scalius/core/modules/orders";
import { minorMoney } from "@scalius/shared/money-field";

const amount = (description: string) => minorMoney(z.number().int().nonnegative(), "order").openapi({ description });

export const deliveryChangeSchema = z.object({
    currencyCode: z.string().openapi({ description: "The order's currency, of every amount here." }),
    currentMinor: amount("The delivery charge the order has."),
    currentMethodName: z.string().nullable().openapi({ description: "Its delivery method; null for a charge set by hand." }),
    offered: z.object({
        methodId: z.string(),
        methodName: z.string(),
        methodDescription: z.string().nullable(),
        deliveryDays: deliveryDaysSchema.nullable(),
        baseMinor: amount("The fee before its free-delivery amount."),
        amountMinor: amount("What checkout charges the order's items at the new address."),
    }).nullable().openapi({ description: "The new address's delivery method and charge; null when no method serves it." }),
}).openapi({ description: "Set when the address belongs to another delivery method than the order's; null otherwise." });

export const orderDeliveryChangeSchema = deliveryChangeSchema.extend({
    applied: z.boolean().openapi({ description: "Whether this edit moved the order to the offered charge." }),
    locked: z.enum(DELIVERY_CHARGE_LOCKS).nullable().openapi({ description: "Why the order's total can't change although its address can: an issued invoice, a deposit, a refund or return, a card payment held and not charged, a payment running now, tax a tax app worked out, a discount that pays for the delivery, or a total cash on delivery can't collect." }),
    after: z.object({
        totalAmountMinor: amount("The order's total with the offered charge."),
        balanceDueMinor: amount("What the customer then still owes."),
        giveBackMinor: amount("What was paid beyond the new total: the store's to give back. Refund it marked `goodwill`: it is for no item."),
    }).nullable().openapi({ description: "The order's money with the offered charge; null when it can't be taken." }),
});
