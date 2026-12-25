// Test-only: the ordinary order here, delivered before it is paid in full (cash at the door, half paid, the rest by a
// link later), through the store's own writes, on SQLite (return-owed.d1.test.ts) and PostgreSQL
// (return-owed.postgres-native.test.ts).
import { expect } from "vitest";
import type { Database } from "@scalius/database/client";
import { AppError } from "@scalius/core/errors";
import { ProviderError } from "@scalius/shared/plugins/providers";
import { isOrderOver } from "@scalius/shared/order-due";
import { refundedOfTotalMinor } from "@scalius/shared/order-summary-rows";
import { FAKE_GATEWAY_ID } from "../../payments/gateways/testing";
import { recordOrderPayment } from "../../payments/recorded-payment";
import { processRefund } from "../../payments/refund-service";
import { gateway, REFUNDED_UNITS_STORE, refundedUnitsOrder, send, sendBack } from "../../fulfilment/refunded-units.scenario";
import { getOrderDetails } from "./detail";
import { listOrders } from "./list";
import { keepOwedRefund } from "./refund-kept";

export const OWING_ORDERS_STORE = `${REFUNDED_UNITS_STORE}
  INSERT INTO delivery_zones (id, name) VALUES ('dz_bd', 'Bangladesh');
  INSERT INTO shipping_methods (id, name, fee_minor, kind, zone_id) VALUES ('m_ship', 'Standard', 6000, 'delivery', 'dz_bd');`;
const DELIVERY = 6_000;
/** What was taken off each line, so that a unit costs no whole poisha. */
const OFF = 4_000;
const SKUS = ["kurta", "mug"] as const;
type Units = Partial<Record<(typeof SKUS)[number], number>>;

/**
 * The rule in words: what the buyer should have paid in the end is what was
 * ordered, less what came back, less gifts, less delivery given back, and what
 * staff kept. Paid less than that is due; paid more goes back. An order that was
 * paid in full once is never asked again for money given back.
 */
class Account {
  /** But for what staff kept. */
  private shouldHavePaid: number;
  private kept = 0;
  private deliveryLeft = DELIVERY;
  readonly back: Units = {};
  private readonly named: Units = {};
  private stillToCome: number;
  constructor(private readonly ordered: Units, public paid: number) {
    this.shouldHavePaid = DELIVERY + SKUS.reduce((sum, sku) => sum + this.worth(sku, ordered[sku] ?? 0), 0);
    this.stillToCome = this.shouldHavePaid - paid;
  }
  private worth(sku: (typeof SKUS)[number], units: number): number {
    const of = this.ordered[sku] ?? 0;
    return of === 0 ? 0 : Math.floor((of * 50_000 - OFF) * units / of);
  }
  get due(): number { return this.stillToCome <= 0 ? 0 : Math.max(0, this.shouldHavePaid + this.kept - this.paid); }
  /** Gifts and delivery given back never make it more than was paid. */
  get owed(): number { return Math.max(0, this.paid - Math.max(0, this.shouldHavePaid) - this.kept); }
  get delivery(): number { return this.deliveryLeft; }
  pay(minor: number): void { this.paid += minor; this.stillToCome -= minor; }
  private get price(): number {
    return SKUS.reduce((sum, sku) => sum + this.worth(sku, this.back[sku] ?? 0) - this.worth(sku, this.named[sku] ?? 0), 0);
  }
  /** Whether delivery given back beside all that is owed is just that. */
  takesDelivery(minor: number): boolean { return minor <= this.deliveryLeft && this.owed >= this.price; }
  /** Naming the units back that no refund named yet, or none. It is their money, whether it was owed or not; what is beyond their price and all that was owed is delivery. */
  refund(minor: number, namesUnits: boolean): void {
    this.tried = null;
    const { price } = this;
    const delivery = namesUnits ? Math.min(this.deliveryLeft, Math.max(0, minor - Math.max(price, this.owed))) : 0;
    if (namesUnits) Object.assign(this.named, this.back);
    this.paid -= minor;
    this.shouldHavePaid -= delivery;
    this.deliveryLeft -= delivery;
  }
  gift(minor: number): void { this.tried = null; this.paid -= minor; this.shouldHavePaid -= minor; }
  /** What staff decided to give back that did not go: only their last word counts. */
  tried: { minor: number; gesture: boolean } | null = null;
  /** All that goes back: a try for what is owed is the same money, a gesture comes on top. */
  get toReturn(): number {
    if (!this.tried) return this.owed;
    return Math.min(this.paid, this.tried.gesture ? this.owed + this.tried.minor : Math.max(this.owed, this.tried.minor));
  }
  keep(): void { this.kept += this.owed; this.tried = null; }
  sendBack(units: Units): void {
    for (const sku of SKUS) {
      const before = this.back[sku] ?? 0;
      this.back[sku] = before + (units[sku] ?? 0);
      this.shouldHavePaid -= this.worth(sku, this.back[sku]!) - this.worth(sku, before);
    }
  }
}

export async function assertOwingOrdersWalk(db: Database, open: (sql: string) => Promise<unknown>, input: { seed: number; orders: number; steps: number }): Promise<Record<string, number>> {
  let state = input.seed;
  const random = (below: number) => {
    state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9 >>> 0;
    return state % below;
  };
  const done: Record<string, number> = {};
  for (let n = 0; n < input.orders; n += 1) {
    const id = `owing_${input.seed}_${n}`;
    const ordered: Units = { kurta: 2 + random(3), ...(random(3) ? { mug: 1 + random(3) } : {}) };
    const lines = SKUS.filter((sku) => ordered[sku]);
    const total = DELIVERY + lines.reduce((sum, sku) => sum + ordered[sku]! * 50_000 - OFF, 0);
    // Nothing before the door, a small advance, or half.
    const advance = [0, 10_000, Math.floor(total / 200) * 100][random(3)]!;
    await open(refundedUnitsOrder(id, ordered));
    await open(`UPDATE order_items SET discount_amount_minor = ${OFF} WHERE order_id = '${id}'`);
    await open(advance === 0 ? `DELETE FROM order_payments WHERE order_id = '${id}'` : `UPDATE order_payments SET amount_minor = ${advance} WHERE order_id = '${id}'`);
    await open(`UPDATE orders SET shipping_method_id = 'm_ship', discount_amount_minor = ${OFF * lines.length}, total_amount_minor = ${total}, payment_method = '${random(2) ? "cod" : FAKE_GATEWAY_ID}',
      paid_amount_minor = ${advance}, balance_due_minor = ${total - advance}, payment_status = '${advance === 0 ? "unpaid" : "partial"}' WHERE id = '${id}'`);
    await send(db, id);
    // The rider says so, whatever is still to pay.
    await open(`UPDATE orders SET status = 'delivered' WHERE id = '${id}'`);
    const account = new Account(ordered, advance);
    const log = [`${JSON.stringify(ordered)}, ${advance} paid`];
    for (let step = 0; step < input.steps; step += 1) {
      // Nobody does two of these in one second.
      await open(`UPDATE order_refunds SET created_at = created_at - 10, updated_at = updated_at - 10 WHERE order_id = '${id}'; UPDATE order_events SET created_at = created_at - 10 WHERE order_id = '${id}'`);
      const now = (await getOrderDetails(db, id))!;
      const of = (sku: string) => now.items.find((item) => item.id === `${id}_${sku}`)!;
      /** The units the refund window suggests. */
      const suggested = lines.flatMap((sku) => (of(sku).returnOwedQuantity ?? 0) > 0 ? [{ orderItemId: `${id}_${sku}`, quantity: of(sku).returnOwedQuantity! }] : []);
      const refund = (amountMinor: number, more: { lines?: typeof suggested; goodwill?: true }) => processRefund(db, {
        orderId: id, amountMinor, reason: "x", requestKey: crypto.randomUUID(), manualSettlementConfirmed: true, ...more,
      }, undefined, gateway.providers);
      /** The provider declines the call: whatever was not sent before it stays, and is what staff wished for. */
      const declined = async (amountMinor: number, more: { lines?: typeof suggested; goodwill?: true }) => {
        gateway.state.refundError = new ProviderError("declined", "The refund window has closed.", { code: "window_closed" });
        await refund(amountMinor, more).catch((error: unknown) => { if (!(error instanceof AppError || error instanceof ProviderError)) throw error; });
        const called = gateway.state.refundError === null;
        gateway.state.refundError = null;
        const went = paid - Math.round((await getOrderDetails(db, id))!.paidAmount * 100);
        if (went > 0) { if (more.goodwill) account.gift(went); else account.refund(went, more.lines !== undefined); }
        if (went > 0 && went < amountMinor) done.inPart = (done.inPart ?? 0) + 1;
        account.tried = went < amountMinor ? { minor: amountMinor - went, gesture: more.goodwill === true } : null;
        return `${went} of ${amountMinor}${called ? "" : ", by hand"}`;
      };
      const pay = async (amountMinor: number) => {
        const { paymentId } = await recordOrderPayment(db, { orderId: id, amountMinor, via: "bank_transfer", recordedBy: "staff", requestKey: crypto.randomUUID() });
        // Half of them by a payment link: the money sits with a provider, which can decline to give it back.
        if (random(2)) await open(`UPDATE order_payments SET payment_method = '${FAKE_GATEWAY_ID}', provider_ref = 'gw_${paymentId}', provider_secondary_ref = 'txn_${paymentId}', metadata = NULL WHERE id = '${paymentId}'`);
        account.pay(amountMinor);
        return amountMinor;
      };
      const { due, owed, paid, delivery } = account;
      const moves: Record<string, () => Promise<unknown>> = {
        payPart: async () => due > 20_000 && now.status === "delivered" ? pay(100 * (1 + random(Math.floor(due / 100) - 1))) : "skip",
        payRest: async () => due > 0 && now.status === "delivered" ? pay(due) : "skip",
        async sendBack() {
          const units: Units = Object.fromEntries(lines.map((sku) => [sku, random(Math.min(2, ordered[sku]! - (account.back[sku] ?? 0)) + 1)] as const).filter(([, count]) => count > 0));
          if (Object.keys(units).length === 0) return "skip";
          await sendBack(db, id, units);
          account.sendBack(units);
          return units;
        },
        /** All the page says is owed, for the units it suggests. */
        async refundOwed() {
          if (owed === 0) return "skip";
          await refund(owed, suggested.length > 0 ? { lines: suggested } : {});
          account.refund(owed, suggested.length > 0);
          return owed;
        },
        /** Less than that: a fee. */
        async refundLess() {
          if (owed <= 5_000 || suggested.length === 0) return "skip";
          await refund(owed - 5_000, { lines: suggested });
          account.refund(owed - 5_000, true);
          return owed - 5_000;
        },
        async refundWithDelivery() {
          if (owed === 0 || delivery === 0 || suggested.length === 0 || owed + delivery > paid) return "skip";
          // The window offers it only when it is not asked again.
          if (now.returnDeliveryShare) {
            done.offered = (done.offered ?? 0) + 1;
            expect(account.takesDelivery(delivery), log.join(" | ")).toBe(true);
          }
          await refund(owed + delivery, { lines: suggested });
          account.refund(owed + delivery, true);
          return `${owed} and ${delivery}`;
        },
        /** For units back that only lowered what is due: that much is due again. */
        async refundWhileDue() {
          if (due === 0 || paid <= 10_000 || suggested.length === 0) return "skip";
          await refund(9_000, { lines: suggested });
          account.refund(9_000, true);
          return 9_000;
        },
        declinedOwed: async () => owed === 0 ? "skip" : declined(owed, suggested.length > 0 ? { lines: suggested } : {}),
        declinedLess: async () => owed <= 5_000 || suggested.length === 0 ? "skip" : declined(owed - 5_000, { lines: suggested }),
        declinedGesture: async () => paid <= 3_000 ? "skip" : declined(3_000, { goodwill: true }),
        async keepRest() {
          if (owed === 0 && account.toReturn === 0) return "skip";
          await keepOwedRefund(db, id, null);
          account.keep();
          return owed;
        },
        async goodwill() {
          if (paid <= 2_000) return "skip";
          await refund(2_000, { goodwill: true });
          account.gift(2_000);
          return 2_000;
        },
      };
      const names = owed > 0 ? ["refundOwed", "refundLess", "refundLess", "refundWithDelivery", "refundWithDelivery", "declinedOwed", "declinedOwed", "declinedLess", "declinedGesture", "keepRest", "goodwill", "sendBack"]
        : due > 0 ? ["payPart", "payRest", "refundWhileDue", "refundWhileDue", "sendBack", "sendBack", "goodwill"] : ["sendBack", "sendBack", "sendBack", "goodwill", "declinedGesture", "keepRest"];
      const name = names[random(names.length)]!;
      let detail: unknown;
      try {
        detail = await moves[name]!();
      } catch (error) {
        if (!(error instanceof AppError)) throw new Error(`${id} ${name} after ${log.join(" | ")}: ${(error as Error).stack}`);
        detail = `refused: ${error.message}`;
      }
      const at = `${log.join(" | ")} | ${name} ${typeof detail === "string" ? detail : JSON.stringify(detail)}`;
      if (detail === "skip") continue;
      log.push(at.slice(log.join(" | ").length + 3));
      if (typeof detail === "string" && detail.startsWith("refused")) throw new Error(`${id}: ${at}`);
      done[name] = (done[name] ?? 0) + 1;
      const after = (await getOrderDetails(db, id))!;
      const says = { due: Math.round(after.balanceDue * 100), owed: Math.round(after.refundDue * 100), beyond: Math.round((after.overpaid ?? 0) * 100), paid: Math.round(after.paidAmount * 100), toReturn: Math.round(after.moneyToReturn! * 100) };
      // All its money back ends an order: nothing is asked any more.
      const ended = after.paymentStatus === "refunded";
      const over = isOrderOver(after);
      expect(says, `${id}: ${at}`).toEqual({ due: over ? 0 : account.due, owed: account.owed, beyond: 0, paid: account.paid, toReturn: account.toReturn });
      // The rows under the total add up to it, on an order that is over too.
      const refundedMinor = refundedOfTotalMinor({ status: after.status, paymentStatus: after.paymentStatus, totalAmountMinor: Math.round(after.totalAmount * 100), paidAmountMinor: says.paid, balanceDueMinor: says.due, returnedMinor: Math.round(after.returnedNotCharged! * 100), refundedMinor: Math.round(after.refundedAmount * 100) });
      if (says.paid <= after.totalAmount * 100) expect(says.paid + says.due + Math.round(after.returnedNotCharged! * 100) + refundedMinor, `rows, ${id}: ${at}`).toBe(Math.round(after.totalAmount * 100));
      const [listed] = (await listOrders(db, { ids: [id], view: "money_to_return" })).orders;
      expect(Math.round((listed?.moneyToReturn ?? 0) * 100), `listed, ${id}: ${at}`).toBe(account.toReturn);
      if (ended) break;
    }
  }
  return done;
}
