// What each order earned (`order_margins.list`): its sales, costs, courier
// charges and payment fees, in the store's currency.
//
// Sales and costs are the Profit by product report's own SQL over the page's
// orders (`salesOrdersOfCte`, `costedLinesCtes`), never a second rule: summed
// over a period's orders they are the report's totals. What couriers and
// payment providers charged is beside them, read from the parcels and the
// payments. One statement a page.
import { sql, type SQL } from "drizzle-orm";
import { deliveryShipments, orderPayments, orders, PaymentRecordStatus, ShipmentStatus } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { convertMinorAtRate, convertMinorBackAtRate, isFxRate } from "@scalius/shared/money-chain";
import { keysetOrderBy, type KeysetOrder } from "../../../utils/keyset";
import { placedAtSql } from "../../order-kernel";
import { onlinePaymentMethodCondition } from "../../payments";
import { costedLinesCtes, salesOrdersOfCte } from "./sales-sql";

interface OrderMarginLine {
  orderItemId: string;
  productId: string;
  variantId: string | null;
  quantity: number;
  returnedQuantity: number;
  /** Units that cost the store something: `unitCostMinor` each. */
  unitsKept: number;
  /** After its discount and its returned units; without tax. */
  netSalesMinor: number;
  unitCostMinor: number | null;
}

export interface OrderMargin {
  orderId: string;
  orderNumber: number | null;
  placedAt: string | null;
  updatedAt: string;
  counted: boolean;
  currency: string;
  netSalesMinor: number;
  shippingMinor: number;
  /** What apps charged beside goods and delivery. */
  chargesMinor: number;
  taxMinor: number;
  /** All the order brought in, without tax. A profit is worked out from this, never from its parts. */
  revenueMinor: number;
  costMinor: number;
  unitsKept: number;
  unitsCosted: number;
  courierChargeMinor: number | null;
  paymentFeesMinor: number | null;
  lines: OrderMarginLine[];
}

/** The walk of `updatedSince`: least recently changed first. */
export const ORDER_MARGINS_ORDER: KeysetOrder = { column: orders.updatedAt, id: orders.id, direction: "asc" };

/**
 * A walk hands out an order only once the second it changed in is over, and
 * the write of that second visible. Its cursor stands at a second and an id:
 * another order changed in that same second, or in a write that took a moment
 * to commit (PostgreSQL), would land behind it and be missed for good.
 */
const SETTLE_SECONDS = 5;
export function orderMarginsSettled(): SQL {
  return sql`${orders.updatedAt} < unixepoch() - ${sql.raw(String(SETTLE_SECONDS))}`;
}

/** The charges for an order's parcels, null where the courier named none. No parcel: a booking the courier refused, or one that was called off. */
function parcelChargesSql(): SQL {
  return sql`(SELECT json_group_array(parcel.courier_charge_minor) FROM ${deliveryShipments} AS parcel
    WHERE parcel.order_id = page.order_id AND parcel.status <> ${ShipmentStatus.CANCELLED}
      AND NOT (parcel.status = ${ShipmentStatus.FAILED} AND parcel.external_id IS NULL))`;
}

/** What each provider that took money of the order said it kept. Cash, money recorded by hand and gift cards pass no provider. */
function providerFeesSql(): SQL {
  return sql`(SELECT json_group_array(json_array(paid.settlement_fee_minor, paid.settlement_currency, paid.settlement_rate)) FROM ${orderPayments} AS paid
    WHERE paid.order_id = page.order_id AND paid.payment_type <> 'refund'
      AND paid.status IN (${PaymentRecordStatus.SUCCEEDED}, ${PaymentRecordStatus.REFUNDED}) AND ${onlinePaymentMethodCondition(sql`paid.payment_method`)})`;
}

const FIELDS = [
  "order_id", "order_number", "placed_at", "updated_at", "currency_code", "decimal_places", "shop_currency", "fx_rate", "parcels", "fees",
  "counted", "net_sales", "shipping", "charges", "taxes",
  "line_id", "product_id", "variant_id", "quantity", "returned_qty", "line_net", "unit_cost", "kept",
] as const;
type MarginRow = Record<(typeof FIELDS)[number], string | number | null>;

const text = (value: unknown) => value === null || value === undefined ? null : String(value);
const num = (value: unknown) => Number(value ?? 0);
const iso = (seconds: unknown) => new Date(num(seconds) * 1000).toISOString();
/** A sum, or null when one part of it is not known. */
const sumKnown = (parts: ReadonlyArray<number | null>) => parts.reduce<number | null>((sum, part) => sum === null || part === null ? null : sum + part, 0);

/** The margins of the live orders `where` selects, in `ORDER_MARGINS_ORDER`, at most `limit`. */
export async function readOrderMargins(db: Database, where: SQL | undefined, limit: number): Promise<OrderMargin[]> {
  const columns = Object.fromEntries(FIELDS.map((name) => [name, sql`q.${sql.raw(name)}`])) as Record<(typeof FIELDS)[number], SQL<string | number | null>>;
  const rows: MarginRow[] = await db.select(columns).from(sql`(
    with page as materialized (
      select ${orders.id} as order_id, ${orders.orderNumber} as order_number, ${placedAtSql()} as placed_at, ${orders.updatedAt} as updated_at,
        ${orders.currencyCode} as currency_code, ${orders.currencyDecimalPlaces} as decimal_places, ${orders.shopCurrency} as shop_currency, ${orders.fxRate} as fx_rate
      from ${orders} where ${where ?? sql`1 = 1`}
      order by ${sql.join(keysetOrderBy(ORDER_MARGINS_ORDER), sql`, `)} limit ${limit}
    ),
    told as materialized (select page.*, ${parcelChargesSql()} as parcels, ${providerFeesSql()} as fees from page),
    ${salesOrdersOfCte(sql`page cross join analytics_order_facts f where f.order_id = page.order_id and f.order_count = 1`, { costs: true })},
    ${costedLinesCtes()}
    select told.*, case when so.id is null then 0 else 1 end as counted,
      so.gross - so.disc - so.returns as net_sales, so.shipping, so.charges, so.taxes,
      lv.line_id, lv.product_id, lv.variant_id, lv.quantity, lv.returned_qty, lv.gross - lv.disc - lv.returns as line_net, lv.unit_cost, lv.kept
    from told left join so on so.id = told.order_id left join lv on lv.order_id = told.order_id
  ) as q`).orderBy(sql.raw("q.updated_at, q.order_id, q.line_id"));

  const margins = new Map<string, OrderMargin>();
  for (const row of rows) {
    const orderId = String(row.order_id);
    let margin = margins.get(orderId);
    if (!margin) {
      margin = {
        orderId,
        orderNumber: row.order_number === null ? null : Number(row.order_number),
        placedAt: row.placed_at === null ? null : iso(row.placed_at),
        updatedAt: iso(row.updated_at),
        counted: num(row.counted) === 1,
        currency: String(row.shop_currency),
        netSalesMinor: num(row.net_sales),
        shippingMinor: num(row.shipping),
        chargesMinor: num(row.charges),
        taxMinor: num(row.taxes),
        revenueMinor: num(row.net_sales) + num(row.shipping) + num(row.charges),
        costMinor: 0,
        unitsKept: 0,
        unitsCosted: 0,
        ...chargesOf(row),
        lines: [],
      };
      margins.set(orderId, margin);
    }
    if (row.line_id === null) continue;
    const unitCostMinor = row.unit_cost === null ? null : Number(row.unit_cost);
    const kept = num(row.kept);
    margin.unitsKept += kept;
    if (unitCostMinor !== null) {
      margin.costMinor += unitCostMinor * kept;
      margin.unitsCosted += kept;
    }
    margin.lines.push({
      orderItemId: String(row.line_id), productId: String(row.product_id), variantId: text(row.variant_id),
      quantity: num(row.quantity), returnedQuantity: num(row.returned_qty), unitsKept: kept, netSalesMinor: num(row.line_net), unitCostMinor,
    });
  }
  return [...margins.values()];
}

/**
 * What couriers and providers charged, in the store's currency. A courier
 * names its charge in the order's currency, which reaches the store's at the
 * order's locked rate, as every amount of the order does. A provider names its
 * fee in the settlement's: the settlement's own rate leads back to the
 * order's currency. A fee with no usable rate is not known.
 */
function chargesOf(row: MarginRow): Pick<OrderMargin, "courierChargeMinor" | "paymentFeesMinor"> {
  const currency = String(row.currency_code);
  const shop = String(row.shop_currency);
  const rate = text(row.fx_rate);
  const places = num(row.decimal_places);
  const toShop = (minor: number) => currency === shop ? minor : isFxRate(rate) ? convertMinorAtRate(minor, rate, places, getDecimalPlaces(shop)) : null;
  const parcels = JSON.parse(String(row.parcels ?? "[]")) as Array<number | null>;
  const fees = JSON.parse(String(row.fees ?? "[]")) as Array<[fee: number | null, currency: string, rate: string]>;
  return {
    courierChargeMinor: sumKnown(parcels.map((charge) => charge === null ? null : toShop(charge))),
    paymentFeesMinor: sumKnown(fees.map(([fee, settled, settledRate]) => {
      if (fee === null || settled === shop) return fee;
      if (settled === currency) return toShop(fee);
      return isFxRate(settledRate) ? toShop(convertMinorBackAtRate(fee, settledRate, getDecimalPlaces(settled), places)) : null;
    })),
  };
}
