import { AppError, NotFoundError } from "./api-error";
import type { Database } from "@scalius/database/client";
import {
  isOrderReceiptToken,
  readEndedCheckout,
  validateOrderReceiptProof,
} from "@scalius/core/modules/orders";

/** Receipt proof is authorised by the relational database alone. */
export async function validateReceiptToken(
  db: Database,
  orderId: string,
  token: string | undefined,
): Promise<void> {
  if (!isOrderReceiptToken(token)) {
    throw new NotFoundError("Order receipt not found");
  }
  const result = await validateOrderReceiptProof(db, { orderId, token });
  if (!result) {
    throw new NotFoundError("Order receipt not found");
  }
}

/**
 * Refuses an order its proven reader cannot open: `checkout_ended` with its
 * number and what became of the money when it is a checkout that ended unpaid
 * (`readEndedCheckout`), plainly not found otherwise.
 */
export async function refuseClosedOrder(db: Database, orderId: string, message: string): Promise<never> {
  const ended = await readEndedCheckout(db, orderId);
  if (ended) throw new AppError(404, "checkout_ended", "This checkout ended before it was paid.", { ...ended });
  throw new NotFoundError(message);
}
