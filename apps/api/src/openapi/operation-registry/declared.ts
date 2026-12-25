// Every declared operation (define.ts). Only the route files, the contract
// generator and agent-access/prepare.ts (lazily) import this list; the admin
// boundary reads the generated index (declared-index.ts).
import { declaredOperationIndexRow, type DeclaredOperation, type DeclaredOperationIndexRow } from "./define";
import { APP_REFUND, ORDER_REFUND } from "./operations/refunds";
import { PAYMENT_LINK_GET, PAYMENT_LINK_SEND, PAYMENT_LINK_TURN_OFF } from "./operations/payment-links";
import { RECORD_PAYMENT } from "./operations/payments";
import { GIFT_CARD_ADJUST } from "./operations/gift-cards";

/* eslint-disable @typescript-eslint/no-explicit-any -- each declaration keeps its own route and input types. */
export const DECLARED_OPERATIONS: readonly DeclaredOperation<any, any>[] = [
  ORDER_REFUND,
  APP_REFUND,
  RECORD_PAYMENT,
  PAYMENT_LINK_GET,
  PAYMENT_LINK_SEND,
  PAYMENT_LINK_TURN_OFF,
  GIFT_CARD_ADJUST,
];
/* eslint-enable @typescript-eslint/no-explicit-any */

/** The index the generator writes (generated/declared-operations.gen.ts). */
export function declaredOperationIndex(): DeclaredOperationIndexRow[] {
  return DECLARED_OPERATIONS.map(declaredOperationIndexRow);
}
