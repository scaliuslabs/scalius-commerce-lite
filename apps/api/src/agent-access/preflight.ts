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
import { PaymentMethod, PaymentRecordStatus, PaymentStatus, giftCards, orderPayments, orders, productVariants, promotions } from "@scalius/database/schema";
import { ValidationError } from "@scalius/core/errors";
import { canProcessOrderCodAction, type OrderCodAction } from "@scalius/shared/order-state";
import { RECORDED_PAYMENT_METHOD } from "@scalius/shared/payment-terms";
import { getDecimalPlaces } from "@scalius/shared/currency";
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
    requiresShipping: orders.requiresShipping,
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
  // lifecycle.ts assertOrderCodActionAllowed: cash is recorded once the parcel is with the courier.
  "dashboard.orders.cod_update": async (db, input) => {
    const action = bodyOf(input).action;
    const id = pathId(input);
    if (!id || (action !== "collected" && action !== "failed" && action !== "returned")) return;
    const order = await readOrder(db, id);
    if (!order || canProcessOrderCodAction(order.status, action as OrderCodAction, { requiresShipping: order.requiresShipping })) return;
    throw new ValidationError(
      action === "collected"
        ? order.requiresShipping === false
          ? "Confirm the order before recording the cash."
          : "Cash can be recorded once the order is sent with a courier."
        : action === "failed"
          ? "A failed delivery can be recorded only while the order is with the courier."
          : "Only an order that was sent can be marked returned.",
      { field: "action", status: order.status },
    );
  },
  // promotions.lifecycle.ts activatePromotion: what can be read without its usage.
  "dashboard.discounts.activate": async (db, input) => {
    const id = pathId(input);
    if (!id) return;
    const promotion = await db.select({ status: promotions.status, endsAt: promotions.endsAt }).from(promotions).where(eq(promotions.id, id)).get();
    if (!promotion) return;
    if (promotion.status === "archived") throw new ValidationError("Archived discounts can't be turned on.");
    if (promotion.status === "active") throw new ValidationError("This discount is already active.");
    const endsAt = promotion.endsAt instanceof Date ? promotion.endsAt.getTime() : typeof promotion.endsAt === "number" ? promotion.endsAt * 1000 : null;
    if (endsAt !== null && endsAt <= Date.now()) {
      throw new ValidationError("Its end date has passed. Set a later end date to turn it on.", { field: "endsAt" });
    }
  },
  // gift-cards/admin.ts adjustGiftCardBalance: a balance never goes below zero.
  "dashboard.gift_cards.adjust": async (db, input) => {
    const id = input.path?.giftCardId;
    const amount = Number(bodyOf(input).amount);
    if (typeof id !== "string" || !Number.isFinite(amount) || amount >= 0) return;
    await refuseBelowZero(db, id, (minor, decimals) => minor / 10 ** decimals + amount);
  },
  "dashboard.resources.gift_cards.adjust": async (db, input) => {
    const id = pathId(input);
    const amountMinor = Number(bodyOf(input).amountMinor);
    if (!id || !Number.isSafeInteger(amountMinor) || amountMinor >= 0) return;
    await refuseBelowZero(db, id, (minor, decimals) => (minor + amountMinor) / 10 ** decimals);
  },
  // saved-method-charges.ts: only an authorized payment is captured or voided.
  "dashboard.resources.payments.capture": async (db, input) => {
    const status = await paymentStatus(db, input);
    if (status && status !== PaymentRecordStatus.AUTHORIZED && status !== PaymentRecordStatus.SUCCEEDED) {
      throw new ValidationError("Only an authorized payment can be captured.", { status });
    }
  },
  "dashboard.resources.payments.void": async (db, input) => {
    const status = await paymentStatus(db, input);
    if (status === PaymentRecordStatus.SUCCEEDED) {
      throw new ValidationError("Only an authorized payment can be voided; refund a captured one.", { status });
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

async function refuseBelowZero(db: Database, id: string, after: (balanceMinor: number, decimals: number) => number): Promise<void> {
  const card = await db.select({ balanceMinor: giftCards.balanceMinor, currency: giftCards.currencyCode }).from(giftCards).where(eq(giftCards.id, id)).get();
  if (!card) return;
  const decimals = getDecimalPlaces(card.currency);
  if (after(card.balanceMinor, decimals) < -1e-9) {
    throw new ValidationError("A gift card balance can't go below zero.", {
      field: "amount",
      balance: (card.balanceMinor / 10 ** decimals).toFixed(decimals),
      currency: card.currency,
    });
  }
}

async function paymentStatus(db: Database, input: AgentOperationInput): Promise<string | null> {
  const id = pathId(input);
  if (!id) return null;
  const row = await db.select({ status: orderPayments.status }).from(orderPayments).where(eq(orderPayments.id, id)).get();
  return row?.status ?? null;
}

/** Throws the refusal the operation would give after approval, when the stored record already says so. */
export async function agentBusinessPreflight(db: Database, operationId: string, input: AgentOperationInput): Promise<void> {
  const check = PREFLIGHTS[operationId];
  if (check) await check(db, input);
}

/** The operations checked against stored records before approval (tests list them). */
export const PREFLIGHT_OPERATION_IDS: readonly string[] = Object.keys(PREFLIGHTS);
