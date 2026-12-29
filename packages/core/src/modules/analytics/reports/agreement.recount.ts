// Test-only: the merchant's numbers counted a second way. It reads the raw
// rows and adds them up in plain TypeScript from the definitions in
// ../README.md, sharing no SQL and no formula with the readers, so a mistake
// in either side shows as a difference. An address's zone is checkout's own rule.
import { normalizeDeliveryDestination } from "../../delivery";
import { resolveDestinationZoneId } from "../../delivery/browser";
import { analyticsBuckets, type AnalyticsGranularity, type AnalyticsRange } from "@scalius/shared/analytics-period";
import { dateTimeFormatter } from "@scalius/shared/locale-format";

type Row = Record<string, string | number | null>;
const num = (value: unknown) => Number(value ?? 0);
const str = (value: unknown) => value === null || value === undefined ? "" : String(value);

export interface SourceRows {
  orders: Row[]; items: Row[]; payments: Row[]; withheld: Row[]; disputes: Row[]; returnLines: Row[]; refunds: Row[]; refundLines: Row[]; allocations: Row[]; cod: Row[]; shipments: Row[];
  products: Row[]; variants: Row[]; categories: Row[]; collections: Row[]; methods: Row[]; zoneLocations: Row[]; zoneRegions: Row[]; zones: Row[]; locations: Row[]; levels: Row[];
  giftCards: Row[]; giftCardMoves: Row[]; abandoned: Row[]; taxClasses: Row[]; customers: Row[]; charges: Row[];
}

const QUERIES: Record<keyof SourceRows, string> = {
  orders: "SELECT * FROM orders", items: "SELECT * FROM order_items", payments: "SELECT * FROM order_payments", refunds: "SELECT * FROM order_refunds", refundLines: "SELECT * FROM order_refund_lines", disputes: "SELECT * FROM payment_disputes",
  returnLines: "SELECT l.order_id, l.order_item_id, l.approved_quantity, l.received_quantity, l.damaged_quantity, r.status FROM order_return_lines l JOIN order_returns r ON r.id = l.return_id",
  withheld: "SELECT * FROM order_withheld_units",
  allocations: "SELECT * FROM order_discount_allocations", cod: "SELECT * FROM cod_tracking", shipments: "SELECT * FROM delivery_shipments",
  products: "SELECT * FROM products", variants: "SELECT * FROM product_variants", categories: "SELECT * FROM categories", collections: "SELECT id, config FROM collections",
  methods: "SELECT id, zone_id FROM shipping_methods", zoneLocations: "SELECT * FROM delivery_zone_locations", zoneRegions: "SELECT * FROM delivery_zone_regions", zones: "SELECT id, name FROM delivery_zones",
  locations: "SELECT id, name, is_default FROM inventory_locations", levels: "SELECT * FROM inventory_levels",
  giftCards: "SELECT * FROM gift_cards", giftCardMoves: "SELECT * FROM gift_card_transactions", abandoned: "SELECT id, customer_phone, created_at, updated_at FROM abandoned_checkouts",
  taxClasses: "SELECT order_item_id, tax_class_name FROM order_item_tax_snapshots", customers: "SELECT id, name, phone, created_at FROM customers", charges: "SELECT * FROM order_charges",
};

export async function readSourceRows(all: <T>(query: string) => Promise<T[]>): Promise<SourceRows> {
  const rows = {} as SourceRows;
  for (const [name, query] of Object.entries(QUERIES)) rows[name as keyof SourceRows] = await all<Row>(query);
  return rows;
}

export interface Measures {
  orders: number; gross_sales: number; discounts: number; returns: number; net_sales: number; shipping: number; charges: number; taxes: number; total_sales: number; net_items_sold: number;
  average_order_value: number;
}
export interface Line {
  id: string; orderId: string; product: string; variant: string | null; name: string; label: string; quantity: number; units: number; kept: number; gross: number; disc: number; returns: number; tax: number; cost: number | null; taxClass: string;
}
export interface Counted {
  row: Row; id: string; at: number; day: string; identity: string; zone: string; zoneLabel: string; location: string; cod: boolean; collected: boolean; reversed: boolean;
  /** Money given back beside (or, below zero, kept from) the returned goods and the units refunds name: it belongs to no line. */
  beside: number;
  /** What it took off the taxes, below zero. */
  besideTax: number;
  gross: number; disc: number; returns: number; shipping: number; shippingTax: number; charges: number; chargeTax: number; taxes: number; units: number; total: number; lines: Line[];
}

/** Half away from zero, on amounts that are whole numbers of minor units. */
const half = (value: number) => Math.sign(value) * Math.round(Math.abs(value));
const DECIMALS: Record<string, number> = { JPY: 0, KWD: 3 };

const metadataOf = (payment: Row) => JSON.parse(str(payment.metadata) || "{}") as { sourcePaymentId?: string; latePayment?: { counts?: string } };

export class Recount {
  readonly orders: Counted[];
  private readonly dayOf: (at: number) => string;
  private readonly aside: Set<string>;
  constructor(readonly rows: SourceRows, readonly currency: string, timeZone: string) {
    const format = dateTimeFormatter("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
    this.dayOf = (at) => format.format(new Date(at * 1000));
    this.aside = new Set(rows.payments.filter((entry) => metadataOf(entry).latePayment?.counts === "no").map((entry) => str(entry.id)));
    this.orders = rows.orders.filter((row) => row.deleted_at === null).map((row) => this.count(row));
  }

  day(at: number): string { return this.dayOf(at); }

  /** A payment set aside as it came (never its order's money), or the refund of one. */
  setAside(payment: Row): boolean {
    return this.aside.has(str(payment.id)) || this.aside.has(metadataOf(payment).sourcePaymentId ?? "");
  }

  /** Minor units of the order's currency in the shop's, at the order's locked rate. */
  toShop(row: Row, minor: number): number {
    if (row.currency_code === row.shop_currency) return minor;
    // The databases' own double, factor and rate first: on an exact half another order of the same product lands beside it.
    return half(minor * (Number(row.fx_rate) * 10 ** ((DECIMALS[str(row.shop_currency)] ?? 2) - num(row.currency_decimal_places))));
  }

  private count(row: Row): Counted {
    const { rows } = this;
    const id = str(row.id);
    const mine = (list: Row[]) => list.filter((entry) => entry.order_id === id);
    const reversed = ["returned", "refunded"].includes(str(row.status));
    const inclusive = num(row.prices_include_tax) === 1;
    const lines: Line[] = [];
    let allDiscount = 0;
    let allTax = 0;
    for (const item of mine(rows.items).sort((a, b) => str(a.id) < str(b.id) ? -1 : 1)) {
      const disc = this.toShop(row, num(item.discount_amount_minor));
      const tax = this.toShop(row, num(item.tax_amount_minor));
      allDiscount += disc;
      allTax += tax;
      if (item.fulfillment_type === "gift_card") continue;
      const quantity = num(item.quantity);
      const accepted = mine(rows.returnLines).filter((line) => line.order_item_id === item.id && ["approved", "receiving", "completed"].includes(str(line.status)))
        .reduce((sum, line) => sum + num(line.approved_quantity), 0);
      const back = reversed ? quantity : Math.min(quantity, accepted);
      const gross = this.toShop(row, num(item.line_subtotal_minor) - (inclusive ? num(item.tax_amount_minor) : 0));
      lines.push({
        id: str(item.id), orderId: id, product: str(item.product_id), variant: item.variant_id === null ? null : str(item.variant_id), name: str(item.product_name), label: str(item.variant_label),
        quantity, units: quantity - back, kept: this.kept(row, item), gross, disc, returns: Math.trunc((gross - disc) * back / quantity), tax: tax - Math.trunc(tax * back / quantity),
        cost: item.unit_cost_minor === null ? null : num(item.unit_cost_minor), taxClass: str(rows.taxClasses.find((entry) => entry.order_item_id === item.id)?.tax_class_name),
      });
    }
    const sum = (of: (line: Line) => number) => lines.reduce((total, line) => total + of(line), 0);
    const goods = sum((line) => line.gross - line.disc);
    const keptTax = sum((line) => line.tax);
    const orderTax = this.toShop(row, num(row.tax_amount_minor));
    // The apps' charges and their tax, each summed in the order's currency, then converted.
    const chargeTax = this.toShop(row, mine(rows.charges).reduce((total, charge) => total + num(charge.tax_minor), 0));
    const chargesMade = this.toShop(row, mine(rows.charges).reduce((total, charge) => total + num(charge.amount_minor), 0)) - (inclusive ? chargeTax : 0);
    const shippingTax = orderTax - allTax - chargeTax;
    const charged = this.toShop(row, num(row.shipping_amount_minor)) - (this.toShop(row, num(row.discount_amount_minor)) - allDiscount) - (inclusive ? shippingTax : 0);
    // Its total, less what its payments left the store with (money set aside was never its) and what it still owes.
    const money = mine(rows.payments).filter((entry) => !this.setAside(entry));
    const held = money.reduce((total, entry) => total + (entry.payment_type === "refund" ? (entry.status === "refunded" ? -num(entry.amount_minor) : 0) : entry.status === "succeeded" ? num(entry.amount_minor) : 0), 0)
      - mine(rows.disputes).filter((entry) => entry.funds === "withdrawn").reduce((total, entry) => total + num(entry.counted_minor), 0);
    // Money its refunds paid back for the gift cards they name is no sale's.
    const cards = mine(rows.refunds).filter((refund) => ["refunded", "partial"].includes(str(refund.status))).reduce((total, refund) => total + Math.min(num(refund.amount_minor),
      rows.refundLines.filter((line) => line.refund_id === refund.id).reduce((sum, line) => {
        const item = rows.items.find((entry) => entry.id === line.order_item_id)!;
        return item.fulfillment_type === "gift_card" ? sum + Math.floor(num(line.quantity) * (num(item.line_subtotal_minor) - num(item.discount_amount_minor)) / num(item.quantity)) : sum;
      }, 0)), 0);
    const back = Math.max(0, num(row.total_amount_minor) - num(row.balance_due_minor) - held);
    const given = this.toShop(row, Math.max(0, back - cards));
    // What went back: a reversed order everything; else the money, off the returned goods' tax, the goods, the delivery, then the taxes left; no money yet: the goods.
    let returns = sum((line) => line.returns);
    let shipping = reversed ? 0 : charged;
    let charges = reversed ? 0 : chargesMade;
    let taxes = keptTax + (reversed ? 0 : shippingTax + chargeTax);
    const taxed = taxes;
    if (!reversed && given > 0) {
      const offGoods = given - (allTax - keptTax);
      returns = Math.max(0, Math.min(offGoods, goods));
      shipping -= Math.max(0, Math.min(offGoods - goods, Math.max(0, charged)));
      const offCharges = offGoods - Math.max(0, goods) - Math.max(0, charged);
      charges -= Math.max(0, Math.min(offCharges, chargesMade));
      taxes -= Math.max(0, Math.min(offCharges - chargesMade, taxes));
    }
    // What a refund gave back for units it names is those lines', shared by what the units not back yet were worth where it is less.
    const named = lines.map((line) => {
      const units = Math.min(line.quantity, mine(rows.refundLines).filter((entry) => entry.order_item_id === line.id
        && ["refunded", "partial"].includes(str(rows.refunds.find((refund) => refund.id === entry.refund_id)?.status))).reduce((total, entry) => total + num(entry.quantity), 0));
      return { line, worth: Math.max(0, Math.trunc((line.gross - line.disc) * units / line.quantity) - line.returns) };
    }).filter(({ worth }) => worth > 0);
    const beside = returns - sum((line) => line.returns);
    const whole = named.reduce((total, { worth }) => total + worth, 0);
    if (beside > 0) {
      let upto = 0;
      for (const { line, worth } of named) {
        line.returns += beside >= whole ? worth : half((upto + worth) * (beside / whole)) - half(upto * (beside / whole));
        upto += worth;
      }
    }
    const gross = sum((line) => line.gross);
    const disc = sum((line) => line.disc);
    const method = row.shipping_method_id === null ? null : rows.methods.find((entry) => entry.id === row.shipping_method_id);
    const placeZone = () => resolveDestinationZoneId(
      normalizeDeliveryDestination({ countryCode: str(row.shipping_country_code) || null, area: str(row.area), zone: str(row.zone), city: str(row.city), adminArea: str(row.shipping_admin_area), postalCode: str(row.shipping_postal_code) }),
      {
        locations: rows.zoneLocations.map((entry) => ({ id: str(entry.location_id), deliveryZoneId: str(entry.zone_id) })),
        regions: rows.zoneRegions.map((entry) => ({ zoneId: str(entry.zone_id), countryCode: str(entry.country_code), adminArea: str(entry.admin_area) || null, postalPrefix: str(entry.postal_prefix) || null })),
      },
    );
    const zoneId = num(row.requires_shipping) === 0 ? "__no_delivery" : row.shipping_method_kind === "pickup" ? "__pickup"
      : method ? str(method.zone_id) || "__everywhere_else" : placeZone() ?? "__unknown";
    const at = num(row.created_at);
    return {
      row, id, at, day: this.dayOf(at), identity: row.customer_id === null ? `o:${id}` : `c:${str(row.customer_id)}`,
      zone: zoneId, zoneLabel: str(rows.zones.find((entry) => entry.id === zoneId)?.name),
      location: str(row.fulfillment_location_id) || str(rows.locations.find((entry) => num(entry.is_default) === 1)?.id),
      cod: row.payment_method === "cod", collected: mine(rows.cod).some((entry) => entry.cod_status === "collected"), reversed,
      beside: returns - sum((line) => line.returns), besideTax: taxes - taxed, gross, disc, returns, shipping, shippingTax: reversed ? 0 : shippingTax, charges, chargeTax: reversed ? 0 : chargeTax, taxes, units: sum((line) => line.units), total: gross - disc - returns + shipping + charges + taxes, lines,
    };
  }

  /** Units that cost the store something: a sold one does unless it is back on the shelf, or never left. */
  private kept(order: Row, item: Row): number {
    const sum = (rows: Row[], of: (row: Row) => number) => rows.filter((row) => row.order_item_id === item.id).reduce((total, row) => total + of(row), 0);
    const live = this.rows.returnLines.filter((line) => !["cancelled", "rejected"].includes(str(line.status)));
    const [back, damaged] = [sum(live, (line) => num(line.received_quantity)), sum(live, (line) => num(line.damaged_quantity))];
    const sent = num(item.fulfilled_quantity);
    const gone = Math.max(0, sent - (back - damaged));
    if (["returned", "refunded"].includes(str(order.status))) return gone;
    const refunds = this.rows.refundLines.map((line) => ({ line, refund: this.rows.refunds.find((refund) => refund.id === line.refund_id)! })).filter(({ line, refund }) => line.order_item_id === item.id && refund.status !== "failed");
    const total = (of: (entry: (typeof refunds)[number]) => number) => refunds.reduce((units, entry) => units + of(entry), 0);
    // A price reduction leaves its units on the order, until all the money is back.
    const off = Math.min(num(item.quantity), total(({ line, refund }) => num(refund.price_reduction) === 1 && order.payment_status !== "refunded" ? num(line.back_quantity) : num(line.quantity)));
    const keptBack = off - Math.min(back, total(({ line }) => num(line.back_quantity))) + sum(this.rows.withheld, (row) => num(row.quantity));
    return gone + Math.max(0, num(item.quantity) - sent - Math.max(0, keptBack));
  }

  /** Orders placed on the range's store days. */
  placed(range: AnalyticsRange): Counted[] {
    return this.orders.filter((order) => order.day >= range.from && order.day <= range.to);
  }
  sales(range: AnalyticsRange): Counted[] { return this.placed(range).filter((order) => this.isSale(order) && order.row.shop_currency === this.currency); }
  isSale(order: Counted): boolean { return !["incomplete", "cancelled"].includes(str(order.row.status)); }

  measures(orders: readonly Counted[]): Measures {
    const sum = (of: (order: Counted) => number) => orders.reduce((total, order) => total + of(order), 0);
    const gross = sum((order) => order.gross);
    const disc = sum((order) => order.disc);
    return {
      orders: orders.length, gross_sales: gross, discounts: disc, returns: sum((order) => order.returns), net_sales: sum((order) => order.gross - order.disc - order.returns),
      shipping: sum((order) => order.shipping), charges: sum((order) => order.charges), taxes: sum((order) => order.taxes), total_sales: sum((order) => order.total), net_items_sold: sum((order) => order.units),
      average_order_value: orders.length ? Math.round((gross - disc) / orders.length) : 0,
    };
  }

  lineMeasures(lines: readonly Line[]) {
    const sum = (of: (line: Line) => number) => lines.reduce((total, line) => total + of(line), 0);
    return {
      orders: new Set(lines.map((line) => line.orderId)).size, net_items_sold: sum((line) => line.units), gross_sales: sum((line) => line.gross), discounts: sum((line) => line.disc),
      returns: sum((line) => line.returns), net_sales: sum((line) => line.gross - line.disc - line.returns),
    };
  }

  /** The bucket (its first day) of an order. */
  bucket(order: { day: string }, range: AnalyticsRange, granularity: AnalyticsGranularity, weekStart: 0 | 1 | 2 | 3 | 4 | 5 | 6): string {
    return analyticsBuckets(range, granularity, weekStart).find((bucket) => order.day >= bucket.from && order.day <= bucket.to)!.key;
  }

  /** Whether a customer's sales order (any store currency) came before this one, or before the range began. */
  hadOrderBefore(identity: string, before: { at: number; id: string }): boolean {
    return this.orders.some((order) => order.identity === identity && this.isSale(order) && (order.at < before.at || (order.at === before.at && order.id < before.id)));
  }

  /** Confirmed refunds of the range's placed orders, by payment method. */
  payments(range: AnalyticsRange) {
    const orders = new Map(this.placed(range).filter((order) => order.row.shop_currency === this.currency).map((order) => [order.id, order]));
    return this.rows.payments.flatMap((payment) => {
      const order = orders.get(str(payment.order_id));
      return order ? [{ order, refund: payment.payment_type === "refund", method: str(payment.payment_method), status: str(payment.status), minor: num(payment.amount_minor), amount: this.toShop(order.row, num(payment.amount_minor)) }] : [];
    });
  }
}

/** Groups by a key. */
export function groups<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const found = new Map<string, T[]>();
  for (const item of items) found.set(key(item), [...found.get(key(item)) ?? [], item]);
  return found;
}
