// Everything an edit of a placed order is decided on, read in one batch: its
// lines with what already happened to their units, the discounts and tax they
// froze, its delivery, its payments and what else asks for its money.
import { and, asc, eq, notInArray, sql } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import {
    codTracking, currentLineEntries, deliveryShipments, digitalLicenceKeys, giftCards, orderFulfillmentLines, orderFulfillments, orderItems, orderItemTaxSnapshots,
    orderItemWarranties, orderRefundLines, orderRefunds, orderReturnLines, orderReturns, orders, orderTaxSnapshots, orderWithheldUnits, paymentPlans, productVariants, warrantyClaims,
} from "@scalius/database/schema";
import { SETTLED_SHIPMENT_STATUSES } from "@scalius/shared/shipment-state";
import { readOrderLineBundle } from "@scalius/shared/line-properties";
import { NotFoundError } from "../../../errors";
import { qualifiedColumn } from "../../../utils/qualified-column";
import {
    discountPartsOf, discountPartStatements, isPastOrderSql, loweredUnitsSql, selectOrderCharges, unitsLeftSql, type DiscountPart, type SelectedOrderCharge,
} from "../../order-kernel";
import { openProviderSessionCondition, paymentLedgerTotalsSql, type PaymentLedgerTotals } from "../../payments";
import type { TaxComponentSnapshot } from "../../tax";
import type { OrderItemsLockReason } from "../types";
import type { LineMoney } from "./changed-order-money";
import { orderItemsLockSql } from "./shared";

type OrderRow = typeof orders.$inferSelect;
type ItemRow = typeof orderItems.$inferSelect;

/** Why a line keeps some of its units whatever an edit asks, the first that holds. */
export const LINE_FLOOR_REASONS = [
    /** Units in a parcel, with a rider or with the buyer. */
    "handed_over",
    /** A licence key, a download or a gift card of it is given out. */
    "issued",
    /** Units a refund paid back, or withheld. */
    "refunded",
    /** Units still to send whose price a refund lowered. */
    "price_lowered",
    /** Nothing holds its units, but a record of the order names it (a refund that failed, a return called off). */
    "on_record",
] as const;
export type LineFloorReason = (typeof LINE_FLOOR_REASONS)[number];

/** Where a line's rates come from, as its snapshot keeps it. */
export interface LineTaxFacts { classId: string | null; className: string | null; regionId: string | null; countryCode: string | null }

/** A line as an edit finds it. */
export interface EditableLine {
    id: string;
    row: Pick<ItemRow, "productId" | "variantId" | "productName" | "variantLabel" | "buyerText" | "productImageMediaId" | "inventoryTracked" | "fulfillmentType" | "propertiesPriceMinor" | "baseUnitPriceMinor" | "warrantyRevisionId">;
    /** Its buyer's answers and what was frozen beside them, as they say now. */
    entries: string | null;
    money: LineMoney;
    tax: LineTaxFacts;
    /** The recorded discounts on it, as they are now. What its discount has beyond them the staff gave. */
    parts: DiscountPart[];
    handedOver: number;
    refunded: number;
    /** The fewest units it may have. */
    floor: number;
    floorReason: LineFloorReason | null;
    /** Units a refund or a return put a value on: they keep it. */
    valuedUnits: number;
    /** Sold while its SKU was not counted, and it is now: more units of it come off the shelf, its own never did. */
    countedSince: boolean;
    /** The store kit it was sold in: its lines change together, in whole kits. */
    kit: { id: string; title: string; perUnit: number } | null;
    /** An app's bundle it was sold in. */
    bundle: { id: string; title: string } | null;
}

interface FrozenShipping {
    taxClassId?: string | null;
    taxClassName?: string | null;
    discountMinor: number;
    components: TaxComponentSnapshot[];
}

export interface EditableOrder {
    row: OrderRow;
    lock: OrderItemsLockReason | null;
    /** Entered for another shop's past sale: it takes no stock. */
    past: boolean;
    lines: EditableLine[];
    tax: {
        snapshot: Pick<typeof orderTaxSnapshots.$inferSelect, "providerId" | "providerCalculationId" | "addressSource" | "taxExempt" | "taxExemptionId" | "pricesIncludeTax" | "displayLabel">;
        /** The frozen rates, as the snapshot's JSON holds them. */
        rates: Record<string, unknown> & { shipping?: FrozenShipping; charges?: Array<Record<string, unknown> & { appId: string; key: string; components: TaxComponentSnapshot[] }> };
    } | null;
    shippingParts: DiscountPart[];
    charges: SelectedOrderCharge[];
    ledger: PaymentLedgerTotals;
    plan: typeof paymentPlans.$inferSelect | null;
    /** Its cash record, while it has one. */
    cash: { status: string } | null;
    /** A payment page the buyer could still pay the old total on. */
    openPaymentPage: boolean;
    /** Its open parcels, each with the cash its carrier was told to collect where that was recorded. */
    parcelsOut: Array<{ shipmentId: string; courierName: string | null; amountMinor: number | null }>;
}

const lineId = () => qualifiedColumn(orderItems.id);
const sumOver = (amount: ReturnType<typeof sql>) => sql<number>`COALESCE(${amount}, 0)`.mapWith(Number);

/** `orderId`'s facts, whatever its state: `lock` says whether its items may change. */
export async function readEditableOrder(db: Database, orderId: string): Promise<EditableOrder> {
    const named = sql`(SELECT CAST(SUM(${orderRefundLines.quantity}) AS BIGINT) FROM ${orderRefundLines} INNER JOIN ${orderRefunds} ON ${qualifiedColumn(orderRefunds.id)} = ${qualifiedColumn(orderRefundLines.refundId)}
        WHERE ${qualifiedColumn(orderRefundLines.orderItemId)} = ${lineId()} AND ${qualifiedColumn(orderRefunds.status)} <> 'failed')`;
    const back = sql`(SELECT CAST(SUM(${orderReturnLines.receivedQuantity}) AS BIGINT) FROM ${orderReturnLines} INNER JOIN ${orderReturns} ON ${qualifiedColumn(orderReturns.id)} = ${qualifiedColumn(orderReturnLines.returnId)}
        WHERE ${qualifiedColumn(orderReturnLines.orderItemId)} = ${lineId()} AND ${qualifiedColumn(orderReturns.status)} NOT IN ('cancelled', 'rejected'))`;
    const keys = sql`(SELECT count(*) FROM ${digitalLicenceKeys} WHERE ${qualifiedColumn(digitalLicenceKeys.orderItemId)} = ${lineId()})`;
    const names = (table: ReturnType<typeof sql>, column: ReturnType<typeof sql>) => sql`EXISTS (SELECT 1 FROM ${table} WHERE ${column} = ${lineId()})`;
    const [rows, lineRows, taxRows, allocations, appFacts, charges, plans, cash, parcels] = await db.batch([
        db.select().from(orders).where(eq(orders.id, orderId)).limit(1),
        db.select({
            id: orderItems.id, productId: orderItems.productId, variantId: orderItems.variantId, productName: orderItems.productName, variantLabel: orderItems.variantLabel,
            buyerText: orderItems.buyerText, productImageMediaId: orderItems.productImageMediaId, inventoryTracked: orderItems.inventoryTracked,
            fulfillmentType: orderItems.fulfillmentType, propertiesPriceMinor: orderItems.propertiesPriceMinor, baseUnitPriceMinor: orderItems.baseUnitPriceMinor,
            warrantyRevisionId: orderItems.warrantyRevisionId, entries: currentLineEntries,
            quantity: orderItems.quantity, unitPriceMinor: orderItems.unitPriceMinor, discountMinor: orderItems.discountAmountMinor, taxMinor: orderItems.taxAmountMinor,
            handedOver: orderItems.fulfilledQuantity, left: unitsLeftSql(), lowered: loweredUnitsSql(), named: sumOver(named), back: sumOver(back), keys: sumOver(keys),
            // What its row can't go without: every record that names it, but a called-off parcel's, which an edit clears.
            onRecord: sql<number>`(CASE WHEN ${names(sql`${orderRefundLines}`, qualifiedColumn(orderRefundLines.orderItemId))} OR ${names(sql`${orderReturnLines}`, qualifiedColumn(orderReturnLines.orderItemId))}
                OR ${names(sql`${orderWithheldUnits}`, qualifiedColumn(orderWithheldUnits.orderItemId))} OR ${names(sql`${giftCards}`, qualifiedColumn(giftCards.sourceOrderItemId))}
                OR ${names(sql`${warrantyClaims}`, qualifiedColumn(warrantyClaims.orderItemId))}
                OR EXISTS (SELECT 1 FROM ${orderItemWarranties} WHERE ${qualifiedColumn(orderItemWarranties.orderItemId)} = ${lineId()} AND (${qualifiedColumn(orderItemWarranties.voidedAt)} IS NULL OR ${qualifiedColumn(orderItemWarranties.appId)} IS NOT NULL))
                OR EXISTS (SELECT 1 FROM ${orderFulfillmentLines} INNER JOIN ${orderFulfillments} ON ${qualifiedColumn(orderFulfillments.id)} = ${qualifiedColumn(orderFulfillmentLines.fulfillmentId)}
                  WHERE ${qualifiedColumn(orderFulfillmentLines.orderItemId)} = ${lineId()} AND ${qualifiedColumn(orderFulfillments.status)} = 'active')
              THEN 1 ELSE 0 END)`.mapWith(Number),
            tracksNow: sql<number>`COALESCE((SELECT ${qualifiedColumn(productVariants.trackInventory)} FROM ${productVariants} WHERE ${qualifiedColumn(productVariants.id)} = ${qualifiedColumn(orderItems.variantId)}), 0)`.mapWith(Number),
            taxClassId: orderItemTaxSnapshots.taxClassId, taxClassName: orderItemTaxSnapshots.taxClassName, taxRegionId: orderItemTaxSnapshots.taxRegionId, taxCountryCode: orderItemTaxSnapshots.countryCode, rates: orderItemTaxSnapshots.rateSnapshot,
        }).from(orderItems).leftJoin(orderItemTaxSnapshots, eq(orderItemTaxSnapshots.orderItemId, orderItems.id))
            .where(eq(orderItems.orderId, orderId)).orderBy(asc(orderItems.createdAt), asc(orderItems.id)),
        db.select({
            providerId: orderTaxSnapshots.providerId, providerCalculationId: orderTaxSnapshots.providerCalculationId, addressSource: orderTaxSnapshots.addressSource,
            taxExempt: orderTaxSnapshots.taxExempt, taxExemptionId: orderTaxSnapshots.taxExemptionId, pricesIncludeTax: orderTaxSnapshots.pricesIncludeTax,
            displayLabel: orderTaxSnapshots.displayLabel, rateSnapshot: orderTaxSnapshots.rateSnapshot,
        }).from(orderTaxSnapshots).where(eq(orderTaxSnapshots.orderId, orderId)),
        ...discountPartStatements(db, orderId),
        selectOrderCharges(db, [orderId]),
        db.select().from(paymentPlans).where(eq(paymentPlans.orderId, orderId)),
        db.select({
            lock: orderItemsLockSql(sql`${orderId}`), past: isPastOrderSql().mapWith(Number), openPaymentPage: sql<number>`${openProviderSessionCondition(sql`${orderId}`)}`.mapWith(Number),
            cashStatus: sql<string | null>`(SELECT ${codTracking.codStatus} FROM ${codTracking} WHERE ${codTracking.orderId} = ${orderId})`,
            ...paymentLedgerTotalsSql(orderId),
        }).from(orders).where(eq(orders.id, orderId)),
        db.select({ shipmentId: deliveryShipments.id, courierName: deliveryShipments.courierName, amountMinor: deliveryShipments.shipmentAmountMinor }).from(deliveryShipments)
            .where(and(eq(deliveryShipments.orderId, orderId), notInArray(deliveryShipments.status, [...SETTLED_SHIPMENT_STATUSES])))
            .orderBy(asc(deliveryShipments.createdAt)),
    ]);
    const row = rows[0];
    const facts = cash[0];
    if (!row || row.deletedAt || !facts) throw new NotFoundError("Order not found");
    const parts = discountPartsOf([allocations, appFacts]);
    const { lock, past, openPaymentPage, cashStatus, ...ledger } = facts;
    const taxRow = taxRows[0];
    return {
        row, lock, past: past === 1, ledger, charges,
        openPaymentPage: openPaymentPage === 1,
        cash: cashStatus === null ? null : { status: cashStatus },
        lines: lineRows.map((line) => editableLine(line, parts, past === 1)),
        tax: taxRow ? { snapshot: { ...taxRow }, rates: JSON.parse(taxRow.rateSnapshot) as NonNullable<EditableOrder["tax"]>["rates"] } : null,
        shippingParts: parts.filter((part) => part.orderItemId === null),
        plan: plans[0] ?? null,
        parcelsOut: parcels,
    };
}

type LineRow = Pick<ItemRow, "id" | "quantity" | "unitPriceMinor"> & EditableLine["row"] & {
    entries: string | null; discountMinor: number; taxMinor: number; handedOver: number; left: number; lowered: number; named: number; back: number; keys: number; onRecord: number; tracksNow: number;
    taxClassId: string | null; taxClassName: string | null; taxRegionId: string | null; taxCountryCode: string | null; rates: string | null;
};

function editableLine(line: LineRow, parts: readonly DiscountPart[], past: boolean): EditableLine {
    const { id, quantity, unitPriceMinor, discountMinor, taxMinor, entries, handedOver, left, lowered, named, back, keys, onRecord, tracksNow, taxClassId, taxClassName, taxRegionId, taxCountryCode, rates, ...row } = line;
    // Units that may go: those still to send, but for the ones a refund made cheaper, which the buyer keeps at that price.
    const free = Math.max(0, Math.min(left - lowered, quantity - keys));
    const floor = Math.max(quantity - free, onRecord === 1 || keys > 0 ? 1 : 0);
    const refunded = Math.max(0, quantity - handedOver - left);
    const bundle = readOrderLineBundle(entries, quantity);
    return {
        id, row, entries, handedOver, refunded, floor,
        floorReason: floor === 0 ? null : handedOver > 0 ? "handed_over" : keys > 0 ? "issued" : refunded > 0 ? "refunded" : lowered > 0 ? "price_lowered" : "on_record",
        money: { quantity, unitPriceMinor, discountMinor, taxMinor, components: rates ? JSON.parse(rates) as TaxComponentSnapshot[] : [] },
        tax: { classId: taxClassId, className: taxClassName, regionId: taxRegionId, countryCode: taxCountryCode },
        parts: parts.filter((part) => part.orderItemId === id),
        valuedUnits: Math.min(quantity, named + back),
        countedSince: !past && !row.inventoryTracked && tracksNow === 1,
        kit: bundle?.kind === "kit" && bundle.perUnit ? { id: bundle.id, title: bundle.title, perUnit: bundle.perUnit } : null,
        bundle: bundle && bundle.kind !== "kit" ? { id: bundle.id, title: bundle.title } : null,
    };
}
