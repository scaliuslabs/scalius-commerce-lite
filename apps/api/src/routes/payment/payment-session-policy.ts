import { eq } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { OrderStatus, PaymentPlanStatus, PaymentStatus, paymentPlans } from "@scalius/database/schema";
import { checkoutDocument, currencyDocument } from "@scalius/core/modules/settings";
import { orderDue, orderPaymentFlow, readOrderPaymentCountry } from "@scalius/core/modules/checkout";
import { getUnpayableOrderReason, type PayableOrderState } from "@scalius/core/modules/payments";
import {
    resolveOrderCurrencySnapshot,
    type OrderCurrencySnapshot,
} from "@scalius/core/modules/payments/browser";
import { normalizeSupportedCurrencyCode } from "@scalius/shared/currency";
import { allowsCashOnDelivery, type FulfillmentType } from "@scalius/shared/fulfilment";
import { fromMinor, toMinor } from "@scalius/shared/money";
import { ValidationError } from "../../utils/api-error";
import type { CheckoutFlowSettings } from "./payment-method-allowlist";

export type PaymentSessionType = "full" | "deposit" | "balance";

/** Order money is integer minor units of the order's own currency. */
export interface PaymentSessionOrder {
  id: string;
  totalAmountMinor: number;
  currencyCode: string;
  currencyDecimalPlaces: number;
  status: string;
  paymentStatus: string;
  paidAmountMinor: number;
  balanceDueMinor: number;
  deletedAt?: unknown | null;
  /**
   * The order's line types. A deposit plan's rest is cash on delivery, so a
   * plan-less order takes the store's deposit only when cash fits every line
   * (`allowsCashOnDelivery`): one with a download or a gift card pays in full.
   */
  fulfillmentTypes: readonly FulfillmentType[];
}

export interface RequestedPaymentSession {
  paymentType?: PaymentSessionType;
  /** Decimal major units, as sent over HTTP. */
  depositAmount?: number;
}

/**
 * How what a deposit leaves is paid: the store's own advance in cash where the
 * order is handed over, a deposit an app asked for `later`, never at the door.
 */
export const DEPOSIT_RESTS = ["on_delivery", "at_pickup", "at_service", "later"] as const;
export type DepositRest = (typeof DEPOSIT_RESTS)[number];

/** Where an order's cash is handed over, by its lines. */
const cashHandover = (types: readonly FulfillmentType[]): DepositRest =>
  types.includes("pickup") ? "at_pickup" : types.includes("ship") ? "on_delivery" : "at_service";

/** Amounts are minor units; `chargeAmount`/`depositAmount` are the decimal HTTP views. */
export type PaymentSessionPolicy =
  | {
      paymentType: "deposit";
      chargeAmount: number;
      chargeAmountMinor: number;
      orderTotalMinor: number;
      depositAmount: number;
      depositAmountMinor: number;
      balanceDueMinor: number;
      rest: DepositRest;
      requiresPlanCreation: boolean;
    }
  | {
      paymentType: "balance";
      chargeAmount: number;
      chargeAmountMinor: number;
    }
  | {
      paymentType: "full";
      chargeAmount: number;
      chargeAmountMinor: number;
    };

function assertPositiveMinor(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) <= 0) {
    throw new ValidationError(`${label} must be greater than zero`);
  }
  return Number(value);
}

function decimalToOrderMinor(amount: number, currency: OrderCurrencySnapshot, label: string): number {
  try {
    return toMinor(amount, currency.decimalPlaces);
  } catch {
    throw new ValidationError(`${label} is invalid`);
  }
}

type PartialPaymentSettings = Pick<CheckoutFlowSettings, "partialPaymentEnabled" | "partialPaymentAmount">;

async function getPaymentPlan(db: Database, orderId: string) {
  return db
    .select({
      totalAmountMinor: paymentPlans.totalAmountMinor,
      depositAmountMinor: paymentPlans.depositAmountMinor,
      balanceDueMinor: paymentPlans.balanceDueMinor,
      status: paymentPlans.status,
      rest: paymentPlans.rest,
    })
    .from(paymentPlans)
    .where(eq(paymentPlans.orderId, orderId))
    .get();
}

export function assertPaymentSessionOrderPayable(order: PayableOrderState): void {
  const unpayableReason = getUnpayableOrderReason(order);
  if (unpayableReason) {
    throw new ValidationError(unpayableReason);
  }
}

/**
 * What the order owes now, as the one payment a session may take: its plan's
 * deposit, a balance (the plan's, or whatever is left of a part-paid order),
 * the store's deposit (an unfinished checkout only: a placed order's terms
 * are its own), or all of it.
 */
async function paymentOwed(
  db: Database,
  order: PaymentSessionOrder,
  currency: OrderCurrencySnapshot,
  readSettings: () => Promise<PartialPaymentSettings | null>,
  readCurrentCurrencyCode: (() => Promise<string>) | undefined,
): Promise<{ owed: PaymentSessionPolicy; planned: boolean }> {
  const present = (minor: number) => fromMinor(minor, currency.decimalPlaces);
  const orderTotalMinor = assertPositiveMinor(order.totalAmountMinor, "Order total");
  const paidAmountMinor = Number(order.paidAmountMinor ?? 0);
  const balance = (minor: number): PaymentSessionPolicy => ({ paymentType: "balance", chargeAmount: present(minor), chargeAmountMinor: minor });
  const deposit = (depositMinor: number, rest: DepositRest, requiresPlanCreation: boolean): PaymentSessionPolicy => ({
    paymentType: "deposit",
    chargeAmount: present(depositMinor),
    chargeAmountMinor: depositMinor,
    orderTotalMinor,
    depositAmount: present(depositMinor),
    depositAmountMinor: depositMinor,
    balanceDueMinor: orderTotalMinor - depositMinor,
    rest,
    requiresPlanCreation,
  });

  const saved = await getPaymentPlan(db, order.id);
  if (saved?.status === PaymentPlanStatus.CANCELLED) throw new ValidationError("Partial payment plan is cancelled");
  // A completed plan has nothing left to say: what the order still owes is a plain balance.
  const plan = saved?.status === PaymentPlanStatus.COMPLETED ? null : saved;
  if (plan) {
    const planTotal = assertPositiveMinor(plan.totalAmountMinor, "Payment plan total");
    const planDeposit = assertPositiveMinor(plan.depositAmountMinor, "Payment plan deposit");
    const planBalance = assertPositiveMinor(plan.balanceDueMinor, "Payment plan balance");
    if (planTotal !== orderTotalMinor || planDeposit + planBalance !== orderTotalMinor) {
      throw new ValidationError("Partial payment plan does not match the immutable order total");
    }
    if (plan.status === PaymentPlanStatus.PENDING) {
      if (paidAmountMinor > 0) throw new ValidationError("Order already has a partial payment; use a balance payment");
      return { owed: deposit(planDeposit, plan.rest ?? cashHandover(order.fulfillmentTypes), false), planned: true };
    }
    return { owed: balance(assertPositiveMinor(order.balanceDueMinor, "Balance due")), planned: true };
  }

  if (paidAmountMinor > 0) {
    const balanceDueMinor = assertPositiveMinor(order.balanceDueMinor, "Balance due");
    if (order.paymentStatus !== PaymentStatus.PARTIAL) throw new ValidationError("No partial payment has been recorded for this order");
    return { owed: balance(balanceDueMinor), planned: false };
  }

  // Checkout made no deposit plan for an order cash can't settle: it pays in full. So does one whose app asked for all of it (its plan is done).
  const settings = !saved && order.status === OrderStatus.INCOMPLETE && allowsCashOnDelivery(order.fulfillmentTypes) ? await readSettings() : null;
  if (settings?.partialPaymentEnabled) {
    const configured = Number(settings.partialPaymentAmount ?? 0);
    if (!Number.isFinite(configured) || configured < 0) throw new ValidationError("Configured deposit amount is invalid");
    if (configured > 0) {
      // The setting has no currency of its own: it belongs to the store's current one.
      const currentCode = normalizeSupportedCurrencyCode(readCurrentCurrencyCode ? await readCurrentCurrencyCode() : null);
      if (!currentCode) {
        throw new ValidationError(
          "Partial-payment settings use a different currency than this order. Restore matching currency settings or repair the order with a verified saved payment plan.",
        );
      }
      // The quote's and the order's own rule: what they said is due now is what the payment asks.
      const due = orderDue({
        flow: orderPaymentFlow({ ...settings, partialPaymentEnabled: true, partialPaymentAmount: configured }, {
          currencyCode: currency.code,
          shopCurrencyCode: currentCode,
          paymentCountryCode: await readOrderPaymentCountry(db, order.id),
        }),
        currencyCode: currency.code,
        totalMinor: orderTotalMinor,
        cashFits: true,
      });
      if (due.type === "deposit") return { owed: deposit(due.nowMinor, cashHandover(order.fulfillmentTypes), true), planned: true };
    }
  }
  const dueMinor = assertPositiveMinor(order.balanceDueMinor, "Balance due");
  return { owed: { paymentType: "full", chargeAmount: present(dueMinor), chargeAmountMinor: dueMinor }, planned: false };
}

export async function loadCurrentCurrencyCode(db: Database): Promise<string> {
  const stored = await currencyDocument.readDetailed(db);
  const code = stored.stored ? normalizeSupportedCurrencyCode(stored.value.currencyCode) : null;
  if (!code) {
    throw new ValidationError(
      "Current store currency settings are incomplete. Save the currency settings before applying them to an order payment.",
    );
  }
  return code;
}

/**
 * What a message asks the buyer for: what the payment page asks now
 * (`paymentOwed`), and what is left after it: for the order's cash, or `inCash: false` for a later payment.
 */
export async function orderAsksFor(db: Database, order: PaymentSessionOrder): Promise<{ nowMinor: number; laterMinor: number; inCash: boolean }> {
  const { owed } = await paymentOwed(db, order, resolveOrderCurrencySnapshot(order), () => checkoutDocument.read(db), () => loadCurrentCurrencyCode(db));
  return owed.paymentType === "deposit"
    ? { nowMinor: owed.chargeAmountMinor, laterMinor: owed.balanceDueMinor, inCash: owed.rest !== "later" }
    : { nowMinor: owed.chargeAmountMinor, laterMinor: 0, inCash: true };
}

/**
 * The payment a session takes: what the order owes (`paymentOwed`), or why
 * what was asked for is not it. A request only confirms: "full" also means
 * "all I owe" on a part-paid order with no plan (checkout asks for it when
 * gift cards paid some).
 */
export async function resolvePaymentSessionPolicy(
  db: Database,
  order: PaymentSessionOrder,
  requested: RequestedPaymentSession,
  checkoutFlowSettings?: PartialPaymentSettings | null,
  currencySource?: OrderCurrencySnapshot,
  getCurrentCurrencyCode?: () => Promise<string>,
): Promise<PaymentSessionPolicy> {
  const currency = currencySource ?? resolveOrderCurrencySnapshot(order);
  const { owed, planned } = await paymentOwed(db, order, currency,
    async () => checkoutFlowSettings === undefined ? checkoutDocument.read(db) : checkoutFlowSettings, getCurrentCurrencyCode);
  const asked = requested.paymentType ?? (requested.depositAmount !== undefined ? "deposit" : owed.paymentType);
  if (asked !== owed.paymentType && (planned || asked !== "full" || owed.paymentType !== "balance")) {
    throw new ValidationError(
      owed.paymentType === "balance" ? "Order has an outstanding balance; use a balance payment"
        : owed.paymentType === "deposit" ? "This order takes a deposit first; use a deposit payment."
          : asked === "deposit" ? "Partial payment is not enabled for checkout" : "No partial payment has been recorded for this order",
    );
  }
  if (requested.depositAmount !== undefined && (
    owed.paymentType !== "deposit" || decimalToOrderMinor(requested.depositAmount, currency, "Deposit amount") !== owed.depositAmountMinor
  )) {
    throw new ValidationError(owed.paymentType === "deposit"
      ? "Deposit amount must match the order's deposit"
      : "depositAmount is only accepted for deposit payments");
  }
  return owed;
}
