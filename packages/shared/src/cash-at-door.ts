// The cash whoever hands an order over takes for it: a courier is told it with
// the booking, the packing slip and the parcel label say it. One sum, so the
// paper on a parcel never asks for another amount than its courier.
import { cashForDueMinor } from "./currency-policy";
import { orderDueMinor, type OrderDueFacts } from "./order-due";
import { takesCashAtDoor } from "./order-payment-methods";

/** In minor units of the order's currency; 0 when nothing is taken at the door. */
export function cashAtDoorMinor(order: OrderDueFacts & {
  balanceDueMinor: number;
  currencyCode: string;
  paymentMethod: string | null;
  paymentPlanStatus: string | null;
  paymentTermsDays: number | null;
}): number {
  return !order.paymentTermsDays && takesCashAtDoor(order) ? cashForDueMinor(orderDueMinor(order), order.currencyCode) : 0;
}
