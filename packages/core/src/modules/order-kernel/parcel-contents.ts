// What a parcel carries, from the fulfilment ledger: the shipped message and
// the buyer's order tracking both name it.
import { sql, type SQL } from "drizzle-orm";
import { deliveryShipments, orderFulfillmentLines, orderFulfillments, orderItems } from "@scalius/database/schema";
import { buyerLineNames } from "./buyer-lines";
import { qualifiedColumn } from "../../utils/qualified-column";

export interface ParcelItem {
  name: string | null;
  variantLabel: string | null;
  quantity: number;
}

/**
 * A parcel's items as JSON (`readParcelItems`), in the read of its
 * `delivery_shipments` row; null when it carries everything the order ships,
 * and so is the order itself. A parcel that came back still says what it held.
 */
export function parcelItemsSql(): SQL<string | null> {
  const units = (line: string) => sql`COALESCE((
      SELECT SUM(sent.quantity) FROM ${orderFulfillmentLines} AS sent
      WHERE sent.fulfillment_id = (
        SELECT handover.id FROM ${orderFulfillments} AS handover
        WHERE handover.order_id = ${qualifiedColumn(deliveryShipments.orderId)} AND handover.shipment_id = ${qualifiedColumn(deliveryShipments.id)}
          AND handover.kind = 'ship'
        ORDER BY handover.status, handover.created_at DESC, handover.id DESC LIMIT 1
      ) AND sent.order_item_id = ${sql.raw(line)}.id
    ), 0)`;
  const names = buyerLineNames("line");
  return sql<string | null>`(CASE WHEN EXISTS (
    SELECT 1 FROM ${orderItems} AS whole
    WHERE whole.order_id = ${qualifiedColumn(deliveryShipments.orderId)} AND whole.fulfillment_type = 'ship' AND whole.quantity <> ${units("whole")}
  ) THEN (
    SELECT json_group_array(json_object('name', packed.name, 'variantLabel', packed.label, 'quantity', packed.units)) FROM (
      SELECT ${names.productName} AS name, ${names.variantLabel} AS label, ${units("line")} AS units FROM ${orderItems} AS line
      WHERE line.order_id = ${qualifiedColumn(deliveryShipments.orderId)}
      ORDER BY line.created_at, line.id
    ) AS packed WHERE packed.units > 0
  ) END)`;
}

/** The items `parcelItemsSql` read; none for a parcel that is the whole order. */
export function readParcelItems(json: string | null): ParcelItem[] {
  return json ? (JSON.parse(json) as ParcelItem[]).map((item) => ({ ...item, quantity: Number(item.quantity) })) : [];
}
