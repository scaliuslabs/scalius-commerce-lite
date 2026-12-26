// A charge of an order as every page, document and message reads it: a cash
// fee, a gift box, a tip an app added (`checkout.charges`). A row of its own
// under the app's title, never part of the goods or the delivery.

export interface OrderCharge {
  appId: string;
  /** The app's own name for it. */
  key: string;
  /** What the buyer read. */
  title: string;
  /** In the order's currency, as charged: with its tax where prices include tax. */
  amountMinor: number;
  taxMinor: number;
  /** What the buyer pays for it: its amount, and its tax where prices exclude tax. What a refund of it gives back. */
  totalMinor: number;
  taxable: boolean;
  /** All of it went back. */
  refunded: boolean;
  /** What of `totalMinor` went back, or is on its way: a part of it when a part of its refund failed. */
  refundedMinor: number;
}

/** The rows under the delivery: each charge's title and amount, as every summary draws them. */
export function orderChargeRows(charges: ReadonlyArray<Pick<OrderCharge, "title" | "amountMinor">> | null | undefined, money: (minor: number) => string): Array<{ label: string; value: string }> {
  return (charges ?? []).map((charge) => ({ label: charge.title, value: money(charge.amountMinor) }));
}

export const chargesTotalMinor = (charges: ReadonlyArray<Pick<OrderCharge, "amountMinor">> | null | undefined): number =>
  (charges ?? []).reduce((sum, charge) => sum + charge.amountMinor, 0);
