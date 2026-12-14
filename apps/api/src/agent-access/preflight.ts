// Business rules an agent's gated write is checked against before anyone is
// asked to approve it. The route's schema already refuses a malformed request
// before approval (route-validation.ts); these are the refusals that need the
// stored record: a refund of an order nobody paid, cash recorded the wrong
// way, a product discount on a product with options. Without them the
// merchant approves, the call then fails, and the approval is spent.
//
// Each check only reads, and the operation keeps its own check when it runs
// (the record can change in between): a preflight says "this would be
// refused" early, it never decides what runs.

import { and, eq, isNull } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { PaymentMethod, PaymentStatus, orders, productVariants } from "@scalius/database/schema";
import { ValidationError } from "@scalius/core/errors";
import { RECORDED_PAYMENT_METHOD } from "@scalius/shared/payment-terms";
import type { AgentOperationInput } from "./dispatch-error";

/** Where cash on delivery is recorded: the order's COD action `collected`. */
export const COD_COLLECT_OPERATION = "dashboard.orders.cod_update";

/** A refusal that names the operation that does what the caller tried (agent hints list it). */
export function recordedElsewhere(what: string, operations: readonly string[]) {
  return { reason: "recorded_elsewhere", what, operations: [...operations] };
}

type Preflight = (db: Database, input: AgentOperationInput) => Promise<void>;

function bodyOf(input: AgentOperationInput): Record<string, unknown> {
  return typeof input.body === "object" && input.body !== null && !Array.isArray(input.body) ? input.body as Record<string, unknown> : {};
}

function pathId(input: AgentOperationInput): string | null {
  const id = input.path?.id;
  return typeof id === "string" && id.length > 0 ? id : null;
}

async function readOrder(db: Database, id: string) {
  return db.select({
    status: orders.status,
    paymentStatus: orders.paymentStatus,
    paymentMethod: orders.paymentMethod,
    paymentTermsDays: orders.paymentTermsDays,
  }).from(orders).where(eq(orders.id, id)).get();
}

const isCod = (method: string | null | undefined) => method === PaymentMethod.COD;

const PREFLIGHTS: Readonly<Record<string, Preflight>> = {
  // refund-service.ts: an unpaid order has nothing to refund.
  "dashboard.orders.refund": async (db, input) => {
    const id = pathId(input);
    const order = id ? await readOrder(db, id) : null;
    if (!order) return;
    if (order.paymentStatus === PaymentStatus.UNPAID || order.paymentStatus === PaymentStatus.FAILED) {
      throw new ValidationError(
        isCod(order.paymentMethod)
          ? "Order has no payments to refund: its cash on delivery is not recorded as collected yet."
          : "Order has no payments to refund.",
        isCod(order.paymentMethod) ? recordedElsewhere("Cash collected on delivery", [COD_COLLECT_OPERATION]) : undefined,
      );
    }
  },
  // recorded-payment.ts: payments are recorded here only for invoice orders and orders paid as placed.
  "dashboard.resources.payments.create": async (db, input) => {
    const id = pathId(input);
    const order = id ? await readOrder(db, id) : null;
    if (!order) return;
    if (order.paymentTermsDays === null && order.paymentMethod !== RECORDED_PAYMENT_METHOD) {
      throw new ValidationError(
        "Payments are recorded here only for invoice (net terms) orders and orders paid as they were placed. Cash on delivery is recorded as collected cash on the order.",
        isCod(order.paymentMethod) ? recordedElsewhere("Cash collected on delivery", [COD_COLLECT_OPERATION]) : undefined,
      );
    }
  },
  // ledger.ts: a parcel's cash comes back with the rider, after it is sent.
  "dashboard.orders.fulfillment_create": async (_db, input) => {
    const body = bodyOf(input);
    if (body.kind === "ship" && body.cashReceivedMinor !== undefined) {
      throw new ValidationError(
        "Record the cash when the rider brings it back: send the parcel without cashReceivedMinor, then record the collected cash on the order.",
        { field: "cashReceivedMinor", ...recordedElsewhere("Cash collected on delivery", [COD_COLLECT_OPERATION]) },
      );
    }
  },
  // semantic-sections.ts: a product with options keeps no product discount.
  "dashboard.products.update_section": async (db, input) => {
    const body = bodyOf(input);
    const patch = typeof body.patch === "object" && body.patch !== null ? body.patch as Record<string, unknown> : {};
    if (body.section !== "base" && input.path?.section !== "base") return;
    const discounted = (Number(patch.discountPercentage) || 0) > 0 || (Number(patch.discountAmount) || 0) > 0;
    const id = pathId(input);
    if (!discounted || !id) return;
    const option = await db.select({ id: productVariants.id }).from(productVariants).where(and(
      eq(productVariants.productId, id),
      eq(productVariants.isDefault, false),
      isNull(productVariants.deletedAt),
    )).limit(1).get();
    if (option) {
      throw new ValidationError(
        "A product with options has no product discount. Give each variant its own compare-at price instead.",
        { field: "patch.discountAmount" },
      );
    }
  },
};

/** Throws the refusal the operation would give after approval, when the stored record already says so. */
export async function agentBusinessPreflight(db: Database, operationId: string, input: AgentOperationInput): Promise<void> {
  const check = PREFLIGHTS[operationId];
  if (check) await check(db, input);
}

/** The operations checked against stored records before approval (tests list them). */
export const PREFLIGHT_OPERATION_IDS: readonly string[] = Object.keys(PREFLIGHTS);
