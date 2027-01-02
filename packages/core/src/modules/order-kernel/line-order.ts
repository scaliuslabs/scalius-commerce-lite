// The order of an order's lines: as the buyer put them in the cart, then what
// staff added later. Lines made together share one second, so the id says it.
import { nanoid } from "nanoid";
import { asc } from "drizzle-orm";
import { orderItems } from "@scalius/database/schema";
import { timeId } from "../../utils/time-id";

/** The id of an order's new line, `position` among the lines made with it. */
export function newOrderLineId(position: number): string {
    return timeId("item", `${position.toString(36).padStart(2, "0")}${nanoid(10)}`);
}

/** Sorts a read of order lines as the order has them: every page, paper and message lists them so. */
export const orderLineOrder = () => [asc(orderItems.createdAt), asc(orderItems.id)];
