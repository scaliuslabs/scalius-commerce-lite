// Purchase orders (migration 0109): draft → ordered → partially received →
// received, or cancelled.
//
// A draft is fully editable (header and lines) and can be deleted. Once
// ordered, its lines are fixed (triggers enforce it) and its open quantity
// (ordered − received) is the SKU's incoming stock at the destination.
// Receiving books `received` ledger-v2 movements at the destination
// (stock-commands.ts) and, in the same batch, records each
// receipt line's unit cost (the cost history) and, when the merchant asks,
// moves the SKU's unit cost to the weighted average, with the units' share of
// the purchase's shipping and other costs (not its tax). Cancelling an ordered or
// partially received PO stops the rest coming; received units stay.
// Every write advances `revision` exactly once (one event each); edits and
// status changes require the revision the merchant saw.

import { and, asc, desc, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import { jsonRowInteger, jsonRowText } from "../../utils/json-row-set";
import { containsText } from "../../utils/text-match";
import { nanoid } from "nanoid";
import { z } from "zod";
import type { BatchItem } from "drizzle-orm/batch";
import { holdRow, buildBatchGuard, chunkRowsForD1, holdRows, isBatchGuardError, safeBatch, isDatabaseError, type Database } from "@scalius/database/client";
import {
  inventoryCommands,
  inventoryLocations,
  inventoryMovements,
  productVariants,
  products,
  purchaseOrderLines,
  purchaseOrderReceiptLines,
  purchaseOrders,
  suppliers,
  user as adminUsers,
  PURCHASE_ORDER_STATUSES,
  type PurchaseOrderStatus,
} from "@scalius/database/schema";
import { fromMinor, MAX_MINOR_AMOUNT } from "@scalius/shared/money";
import { allocateProportionalMinor } from "@scalius/shared/money-allocation";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { AppError, NotFoundError, ValidationError } from "@scalius/core/errors";
import { commandRefusal, commandSources } from "@scalius/shared/record-commands";
import { purchaseOrderActions, type PurchaseOrderActions, type PurchaseOrderCommand } from "@scalius/shared/record-lifecycles";
import { digitalStockError, isDigitalKind, variantOptionLabelSql } from "../products";
import { readStoreCurrency } from "../markets";
import { inventoryOperationKeySchema } from "./inventory.validation";
import { blankToNull, dateOnlySchema, optionalTextSchema, parseInventoryInput } from "./validation";
import { resolveActiveInventoryLocation } from "./locations";
import { assertActiveSupplier } from "./suppliers";
import { PURCHASE_ORDER_LIFECYCLE, PURCHASE_ORDER_MACHINE, PURCHASE_ORDER_OPEN_SQL, PURCHASE_ORDER_OPEN_STATUSES } from "./purchasing-state";
import { addedQuantitySql, commandActorName, commandActorType, commandActorUserIdSql, executeStockCommand, idsFromJsonSql, readStockCommandSkus, type CommandActorType, type StockCommandEdge } from "./stock-commands";
import { documentNumberFromQuery } from "./document-number-query";
import { UNIT_COST_MAX } from "./unit-costs";
import { spreadsheetSafeCsvCell } from "@scalius/shared/spreadsheet-csv";

export const PURCHASE_ORDER_MAX_LINES = 100;
export { PURCHASE_ORDER_MACHINE, PURCHASE_ORDER_OPEN_STATUSES };
const STALE = "purchase_order_stale";
/** The write would leave an ordered purchase order with an archived supplier. */
const SUPPLIER_ARCHIVED = "purchase_order_supplier_archived";
/** A write based on a revision that is no longer current. */
export const PURCHASE_ORDER_REVISION_CONFLICT = "purchase_order_revision_conflict";
/** A write the purchase order's status refuses (its lines once ordered, a received or cancelled order). */
export const PURCHASE_ORDER_STATE_CONFLICT = "purchase_order_state_conflict";
/** A receipt or transfer move of more units than its line still has to come. */
export const QUANTITY_EXCEEDS_OPEN = "quantity_exceeds_open";

const staleOrder = () => new AppError(409, PURCHASE_ORDER_REVISION_CONFLICT, "This purchase order changed. Reload to see the latest.");
const orderState = (message: string, details?: unknown) => new AppError(409, PURCHASE_ORDER_STATE_CONFLICT, message, details);
const NUMBER_START = 1000;

// ─────────────────────────────────────────
// Inputs
// ─────────────────────────────────────────

/** An amount of the purchase, in minor units of its currency; `assertCosts` bounds it by that currency. */
const costMinorSchema = z.number().int().min(0).max(MAX_MINOR_AMOUNT);

/** The largest cost kept, in minor units of a currency with `places` decimals. */
export const unitCostLimitMinor = (places: number) => Math.min(MAX_MINOR_AMOUNT, UNIT_COST_MAX * 10 ** places);

export const purchaseOrderLineInputSchema = z.object({
  variantId: z.string().trim().min(1).max(100),
  quantity: z.number().int().min(1).max(1_000_000),
  unitCostMinor: costMinorSchema,
});

const headerShape = {
  supplierId: z.string().trim().min(1).max(100).nullable().optional(),
  /** Where the goods arrive; the default location when omitted on create. */
  destinationLocationId: z.string().trim().min(1).max(100).optional(),
  expectedOn: dateOnlySchema.nullable().optional(),
  reference: optionalTextSchema(100),
  notes: optionalTextSchema(2000),
  shippingMinor: costMinorSchema.optional(),
  otherCostsMinor: costMinorSchema.optional(),
  taxMinor: costMinorSchema.optional(),
};

export const createPurchaseOrderSchema = z.object({
  ...headerShape,
  lines: z.array(purchaseOrderLineInputSchema).max(PURCHASE_ORDER_MAX_LINES).optional(),
});
export type CreatePurchaseOrderInput = z.input<typeof createPurchaseOrderSchema>;

export const updatePurchaseOrderSchema = z.object({
  ...headerShape,
  /** Replaces every line (drafts only). Omit to keep the lines. */
  lines: z.array(purchaseOrderLineInputSchema).max(PURCHASE_ORDER_MAX_LINES).optional(),
  expectedRevision: z.number().int().min(1),
});
export type UpdatePurchaseOrderInput = z.input<typeof updatePurchaseOrderSchema>;

export const receivePurchaseOrderSchema = z.object({
  operationKey: inventoryOperationKeySchema,
  lines: z.array(z.object({
    lineId: z.string().trim().min(1).max(100),
    quantity: z.number().int().min(1).max(1_000_000),
  })).min(1).max(PURCHASE_ORDER_MAX_LINES),
  /** Move each received SKU's cost to the weighted average of its on-hand units and these, shipping and other costs included. */
  updateCost: z.boolean().optional().default(false),
  /** Take units beyond the ordered quantity too; without it they refuse the receipt (409 `quantity_exceeds_open`). */
  acceptExtra: z.boolean().optional().default(false),
  /** The revision the units were counted against: another receipt since refuses (409), so two people never book one delivery twice. */
  expectedRevision: z.number().int().min(1).optional(),
});
export type ReceivePurchaseOrderInput = z.input<typeof receivePurchaseOrderSchema>;

export const listPurchaseOrdersQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  status: z.enum([...PURCHASE_ORDER_STATUSES, "open", "all"]).optional().default("all"),
  supplierId: z.string().trim().min(1).max(100).optional(),
  locationId: z.string().trim().min(1).max(100).optional(),
  page: z.coerce.number().int().min(1).max(10_000).optional().default(1),
  limit: z.coerce.number().int().min(1).max(100).optional().default(50),
});
export type ListPurchaseOrdersQuery = z.input<typeof listPurchaseOrdersQuerySchema>;

// ─────────────────────────────────────────
// Read models
// ─────────────────────────────────────────

export interface PurchaseOrderSummary {
  id: string;
  number: number;
  displayNumber: string;
  status: PurchaseOrderStatus;
  supplier: { id: string; name: string } | null;
  destination: { id: string; name: string };
  expectedOn: string | null;
  reference: string | null;
  currency: string;
  quantity: number;
  /** Every unit that arrived, extra ones included: take what is still to come from `openQuantity`. */
  receivedQuantity: number;
  /** Units still to come, summed by line: extra units of one product hide none of another. */
  openQuantity: number;
  /** Every line's quantity at its unit cost. */
  subtotalMinor: number;
  /** The subtotal with shipping, other costs and tax. */
  totalMinor: number;
  revision: number;
  orderedAt: Date | null;
  receivedAt: Date | null;
  cancelledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  /** What may be done to it now: each command available, or blocked with its reason. */
  actions: PurchaseOrderActions;
}

export interface PurchaseOrderLineView {
  id: string;
  variantId: string;
  productId: string;
  productName: string | null;
  sku: string;
  barcode: string | null;
  optionLabel: string | null;
  /** The SKU was removed from its product (it cannot be received until restored). */
  retired: boolean;
  quantity: number;
  /** Every unit that arrived, those beyond the ordered quantity included. */
  receivedQuantity: number;
  /** Units still to come. */
  openQuantity: number;
  unitCostMinor: number;
  /** The SKU's unit cost now (null when it has none). */
  currentCostMinor: number | null;
}

export interface PurchaseOrderReceiptView {
  operationKey: string;
  createdAt: Date;
  actorName: string;
  /** Which kind of actor `actorName` names (an app's is its id). */
  actorType: CommandActorType;
  lines: Array<{
    lineId: string;
    variantId: string;
    sku: string;
    quantity: number;
    unitCostMinor: number;
    costBeforeMinor: number | null;
    costAfterMinor: number | null;
    costUpdated: boolean;
  }>;
}

export interface PurchaseOrderDetail extends PurchaseOrderSummary {
  supplierId: string | null;
  supplier: { id: string; name: string; status: string; phone: string | null; email: string | null; contactName: string | null } | null;
  destinationLocationId: string;
  destination: { id: string; name: string; code: string; status: string };
  notes: string | null;
  shippingMinor: number;
  otherCostsMinor: number;
  taxMinor: number;
  createdBy: string | null;
  lines: PurchaseOrderLineView[];
  receipts: PurchaseOrderReceiptView[];
}

export function formatPurchaseOrderNumber(number: number): string {
  return `PO${number}`;
}

/** Every unit of a line that arrived: those the order waited for and those beyond it. */
export const arrivedQuantitySql = sql<number>`${purchaseOrderLines.receivedQuantity} + ${purchaseOrderLines.extraQuantity}`.mapWith(Number);

// Correlated on the outer purchase order, qualified explicitly: drizzle
// renders a single-table select's columns without their table name.
const OUTER_PO_ID = sql.raw('"purchase_orders"."id"');
const lineAggregate = (expression: string) =>
  sql<number>`(SELECT COALESCE(${sql.raw(expression)}, 0) FROM ${purchaseOrderLines} AS po_line WHERE po_line.purchase_order_id = ${OUTER_PO_ID})`;
const lineTotalsSql = {
  lineCount: lineAggregate("count(*)"),
  quantity: lineAggregate("SUM(po_line.quantity)"),
  receivedQuantity: lineAggregate("SUM(po_line.received_quantity + po_line.extra_quantity)"),
  openQuantity: lineAggregate("SUM(po_line.quantity - po_line.received_quantity)"),
  subtotalMinor: lineAggregate("SUM(po_line.quantity * po_line.unit_cost_minor)"),
  // Open lines whose SKU is still live: a receipt refuses a retired SKU's line.
  openLiveLines: sql<number>`(SELECT count(*) FROM ${purchaseOrderLines} AS live_line
    JOIN ${productVariants} AS live_sku ON live_sku.id = live_line.variant_id
    WHERE live_line.purchase_order_id = ${OUTER_PO_ID} AND live_line.quantity > live_line.received_quantity AND live_sku.deleted_at IS NULL)`.as("po_open_live_lines"),
};

const headerFields = {
  id: purchaseOrders.id,
  number: purchaseOrders.number,
  status: purchaseOrders.status,
  supplierId: purchaseOrders.supplierId,
  // Joined columns get their own names: a batched select maps result
  // columns by name, and two `name` columns would collide.
  supplierName: sql<string | null>`${suppliers.name}`.as("po_supplier_name"),
  destinationId: purchaseOrders.destinationLocationId,
  destinationName: sql<string | null>`${inventoryLocations.name}`.as("po_destination_name"),
  // The joined rows' states decide the actions, read with the row (no query per purchase order).
  supplierStatus: sql<string | null>`${suppliers.status}`.as("po_supplier_status"),
  destinationStatus: sql<string | null>`${inventoryLocations.status}`.as("po_destination_status"),
  expectedOn: purchaseOrders.expectedOn,
  reference: purchaseOrders.reference,
  currencyCode: purchaseOrders.currencyCode,
  shippingMinor: purchaseOrders.shippingMinor,
  otherCostsMinor: purchaseOrders.otherCostsMinor,
  taxMinor: purchaseOrders.taxMinor,
  revision: purchaseOrders.revision,
  orderedAt: purchaseOrders.orderedAt,
  receivedAt: purchaseOrders.receivedAt,
  cancelledAt: purchaseOrders.cancelledAt,
  createdAt: purchaseOrders.createdAt,
  updatedAt: purchaseOrders.updatedAt,
  ...lineTotalsSql,
};

type HeaderRow = {
  id: string; number: number; status: PurchaseOrderStatus; supplierId: string | null; supplierName: string | null;
  destinationId: string; destinationName: string | null; supplierStatus: string | null; destinationStatus: string | null;
  expectedOn: string | null; reference: string | null; currencyCode: string; shippingMinor: number; otherCostsMinor: number; taxMinor: number; revision: number;
  orderedAt: Date | null; receivedAt: Date | null; cancelledAt: Date | null; createdAt: Date; updatedAt: Date;
  lineCount: number; quantity: number; receivedQuantity: number; openQuantity: number; subtotalMinor: number; openLiveLines: number;
};

function summaryFrom(row: HeaderRow): PurchaseOrderSummary {
  const subtotalMinor = Number(row.subtotalMinor);
  return {
    id: row.id,
    number: row.number,
    displayNumber: formatPurchaseOrderNumber(row.number),
    status: row.status,
    supplier: row.supplierId ? { id: row.supplierId, name: row.supplierName ?? "" } : null,
    destination: { id: row.destinationId, name: row.destinationName ?? "" },
    expectedOn: row.expectedOn,
    reference: row.reference,
    currency: row.currencyCode,
    quantity: Number(row.quantity),
    receivedQuantity: Number(row.receivedQuantity),
    openQuantity: Number(row.openQuantity),
    subtotalMinor,
    totalMinor: subtotalMinor + row.shippingMinor + row.otherCostsMinor + row.taxMinor,
    revision: row.revision,
    orderedAt: row.orderedAt,
    receivedAt: row.receivedAt,
    cancelledAt: row.cancelledAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    actions: purchaseOrderActions({
      status: row.status,
      lineCount: Number(row.lineCount),
      openLiveLines: Number(row.openLiveLines),
      destinationActive: (row.destinationStatus ?? "active") === "active",
      supplierActive: row.supplierId === null || (row.supplierStatus ?? "active") === "active",
    }),
  };
}

export async function listPurchaseOrders(db: Database, query: ListPurchaseOrdersQuery = {}) {
  const { q, status, supplierId, locationId, page, limit } = parseInventoryInput(listPurchaseOrdersQuerySchema, query, "Invalid purchase order");
  const conditions: SQL[] = [];
  if (status === "open") conditions.push(inArray(purchaseOrders.status, [...PURCHASE_ORDER_OPEN_STATUSES]));
  else if (status !== "all") conditions.push(eq(purchaseOrders.status, status));
  if (supplierId) conditions.push(eq(purchaseOrders.supplierId, supplierId));
  if (locationId) conditions.push(eq(purchaseOrders.destinationLocationId, locationId));
  if (q) {
    // `PO1001`, `#1001` or `1001` searches by number.
    const number = documentNumberFromQuery(q, "po");
    conditions.push(or(
      ...(number !== null ? [eq(purchaseOrders.number, number)] : []),
      containsText(purchaseOrders.reference, q),
      containsText(suppliers.name, q),
      sql`EXISTS (
        SELECT 1 FROM ${purchaseOrderLines} AS search_line
        JOIN ${productVariants} AS search_sku ON search_sku.id = search_line.variant_id
        WHERE search_line.purchase_order_id = ${OUTER_PO_ID}
          AND (${containsText(sql`search_sku.sku`, q)} OR ${containsText(sql`search_sku.barcode`, q)})
      )`,
    )!);
  }
  const where = conditions.length > 0 ? and(...conditions) : undefined;
  const [rows, counts] = await db.batch([
    db.select(headerFields)
      .from(purchaseOrders)
      .leftJoin(suppliers, eq(suppliers.id, purchaseOrders.supplierId))
      .leftJoin(inventoryLocations, eq(inventoryLocations.id, purchaseOrders.destinationLocationId))
      .where(where)
      .orderBy(desc(purchaseOrders.createdAt), desc(purchaseOrders.number))
      .limit(limit)
      .offset((page - 1) * limit),
    db.select({ total: sql<number>`count(*)` })
      .from(purchaseOrders)
      .leftJoin(suppliers, eq(suppliers.id, purchaseOrders.supplierId))
      .where(where),
  ]);
  const total = Number(counts[0]?.total ?? 0);
  return {
    purchaseOrders: (rows as HeaderRow[]).map(summaryFrom),
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
}

export async function getPurchaseOrder(db: Database, id: string): Promise<PurchaseOrderDetail> {
  const [headers, lineRows, receiptRows] = await db.batch([
    db.select({
      ...headerFields,
      notes: purchaseOrders.notes,
      createdBy: purchaseOrders.createdBy,
      supplierPhone: sql<string | null>`${suppliers.phone}`.as("po_supplier_phone"),
      supplierEmail: sql<string | null>`${suppliers.email}`.as("po_supplier_email"),
      supplierContact: sql<string | null>`${suppliers.contactName}`.as("po_supplier_contact"),
      destinationCode: sql<string | null>`${inventoryLocations.code}`.as("po_destination_code"),
    })
      .from(purchaseOrders)
      .leftJoin(suppliers, eq(suppliers.id, purchaseOrders.supplierId))
      .leftJoin(inventoryLocations, eq(inventoryLocations.id, purchaseOrders.destinationLocationId))
      .where(eq(purchaseOrders.id, id)),
    db.select({
      id: purchaseOrderLines.id,
      variantId: purchaseOrderLines.variantId,
      quantity: purchaseOrderLines.quantity,
      receivedQuantity: arrivedQuantitySql.as("po_line_arrived"),
      openQuantity: sql<number>`${purchaseOrderLines.quantity} - ${purchaseOrderLines.receivedQuantity}`.mapWith(Number).as("po_line_open"),
      unitCostMinor: purchaseOrderLines.unitCostMinor,
      productId: productVariants.productId,
      productName: products.name,
      sku: productVariants.sku,
      barcode: productVariants.barcode,
      currentCostMinor: productVariants.costMinor,
      deletedAt: productVariants.deletedAt,
      optionLabel: variantOptionLabelSql(productVariants.id),
    })
      .from(purchaseOrderLines)
      .innerJoin(productVariants, eq(productVariants.id, purchaseOrderLines.variantId))
      .leftJoin(products, eq(products.id, productVariants.productId))
      .where(eq(purchaseOrderLines.purchaseOrderId, id))
      .orderBy(asc(purchaseOrderLines.position), asc(purchaseOrderLines.id)),
    db.select({
      operationKey: purchaseOrderReceiptLines.operationKey,
      lineId: purchaseOrderReceiptLines.purchaseOrderLineId,
      variantId: purchaseOrderReceiptLines.variantId,
      sku: productVariants.sku,
      quantity: purchaseOrderReceiptLines.quantity,
      unitCostMinor: purchaseOrderReceiptLines.unitCostMinor,
      costBeforeMinor: purchaseOrderReceiptLines.costBeforeMinor,
      costAfterMinor: purchaseOrderReceiptLines.costAfterMinor,
      costUpdated: purchaseOrderReceiptLines.costUpdated,
      createdAt: inventoryCommands.createdAt,
      createdBy: inventoryCommands.createdBy,
      actorName: adminUsers.name,
    })
      .from(purchaseOrderReceiptLines)
      .innerJoin(inventoryCommands, eq(inventoryCommands.operationKey, purchaseOrderReceiptLines.operationKey))
      .innerJoin(productVariants, eq(productVariants.id, purchaseOrderReceiptLines.variantId))
      .innerJoin(purchaseOrderLines, eq(purchaseOrderLines.id, purchaseOrderReceiptLines.purchaseOrderLineId))
      .leftJoin(adminUsers, eq(adminUsers.id, commandActorUserIdSql()))
      .where(eq(purchaseOrderReceiptLines.purchaseOrderId, id))
      .orderBy(asc(inventoryCommands.subjectRevision), asc(purchaseOrderLines.position), asc(purchaseOrderReceiptLines.id)),
  ]);
  const header = headers[0];
  if (!header) throw new NotFoundError("Purchase order not found");

  const receipts: PurchaseOrderReceiptView[] = [];
  for (const row of receiptRows) {
    let receipt = receipts.find((candidate) => candidate.operationKey === row.operationKey);
    if (!receipt) {
      receipt = {
        operationKey: row.operationKey,
        createdAt: row.createdAt,
        actorName: commandActorName(row.createdBy, row.actorName),
        actorType: commandActorType(row.createdBy, row.actorName),
        lines: [],
      };
      receipts.push(receipt);
    }
    receipt.lines.push({
      lineId: row.lineId,
      variantId: row.variantId,
      sku: row.sku,
      quantity: row.quantity,
      unitCostMinor: row.unitCostMinor,
      costBeforeMinor: row.costBeforeMinor,
      costAfterMinor: row.costAfterMinor,
      costUpdated: Boolean(row.costUpdated),
    });
  }

  return {
    ...summaryFrom(header as HeaderRow),
    supplierId: header.supplierId,
    supplier: header.supplierId
      ? {
        id: header.supplierId,
        name: header.supplierName ?? "",
        status: header.supplierStatus ?? "active",
        phone: header.supplierPhone ?? null,
        email: header.supplierEmail ?? null,
        contactName: header.supplierContact ?? null,
      }
      : null,
    destinationLocationId: header.destinationId,
    destination: {
      id: header.destinationId,
      name: header.destinationName ?? "",
      code: header.destinationCode ?? "",
      status: header.destinationStatus ?? "active",
    },
    notes: header.notes,
    shippingMinor: header.shippingMinor,
    otherCostsMinor: header.otherCostsMinor,
    taxMinor: header.taxMinor,
    createdBy: header.createdBy,
    lines: lineRows.map(({ deletedAt, ...line }) => ({ ...line, retired: deletedAt !== null })),
    receipts,
  };
}

// ─────────────────────────────────────────
// Writes
// ─────────────────────────────────────────

type PlannedLine = z.output<typeof purchaseOrderLineInputSchema>;

/** Refuses a cost above what is kept for the purchase order's currency, naming the field. */
function assertCosts(input: { shippingMinor?: number; otherCostsMinor?: number; taxMinor?: number; lines?: readonly PlannedLine[] }, currencyCode: string): void {
  const limit = unitCostLimitMinor(getDecimalPlaces(currencyCode));
  const paths = [
    ...(["shippingMinor", "otherCostsMinor", "taxMinor"] as const).filter((field) => (input[field] ?? 0) > limit).map((field) => [field]),
    ...(input.lines ?? []).flatMap((line, index) => line.unitCostMinor > limit ? [["lines", index, "unitCostMinor"]] : []),
  ];
  if (paths.length === 0) return;
  throw new ValidationError(`A cost is over the most the store keeps (${limit} minor units of ${currencyCode}).`, {
    issues: paths.map((path) => ({ path, code: "too_big", maximum: limit, message: `At most ${limit} minor units of ${currencyCode}.` })),
  });
}

/** Validates draft lines: live physical SKUs, each once, at most 100. */
async function assertLines(db: Database, lines: readonly PlannedLine[]): Promise<void> {
  if (lines.length > PURCHASE_ORDER_MAX_LINES) {
    throw new ValidationError(`A purchase order holds at most ${PURCHASE_ORDER_MAX_LINES} SKUs.`);
  }
  if (new Set(lines.map((line) => line.variantId)).size !== lines.length) {
    throw new ValidationError("Each SKU appears once on a purchase order; change its quantity instead.");
  }
  const skus = await readStockCommandSkus(db, lines.map((line) => line.variantId));
  for (const [index, line] of lines.entries()) {
    const sku = skus.get(line.variantId);
    if (!sku || sku.deletedAt) throw new ValidationError("A SKU on this purchase order no longer exists.");
    // A digital SKU's stock is its licence keys: it is never bought into stock.
    if (isDigitalKind(sku.fulfillmentKind)) {
      throw digitalStockError({ field: `lines.${index}.variantId`, sku: sku.sku, variantId: sku.id });
    }
    if (sku.fulfillmentKind !== "physical") {
      throw new ValidationError(`SKU ${sku.sku} is not a physical item, so it is not bought into stock.`);
    }
  }
}

function lineInserts(db: Database, purchaseOrderId: string, lines: readonly PlannedLine[]): BatchItem<"sqlite">[] {
  const rows = lines.map((line, position) => ({
    id: `pol_${nanoid(16)}`,
    purchaseOrderId,
    variantId: line.variantId,
    position,
    quantity: line.quantity,
    receivedQuantity: 0,
    extraQuantity: 0,
    unitCostMinor: line.unitCostMinor,
    createdAt: sql`unixepoch()`,
    updatedAt: sql`unixepoch()`,
  }));
  // Eight bound values a row: the two times are SQL.
  return chunkRowsForD1(rows, 8).map((chunk) => db.insert(purchaseOrderLines).values(chunk) as unknown as BatchItem<"sqlite">);
}

function subjectGuard(db: Database, id: string, revision: number, statuses: readonly PurchaseOrderStatus[]): BatchItem<"sqlite"> {
  return buildBatchGuard(db, sql`EXISTS (
    SELECT 1 FROM ${purchaseOrders}
    WHERE ${purchaseOrders.id} = ${id}
      AND ${purchaseOrders.revision} = ${revision}
      AND ${inArray(purchaseOrders.status, [...statuses])}
  )`, STALE);
}

/**
 * Runs after a write in its batch: an open order never names an archived
 * supplier. `archiveSupplier` checks the other side in its own update, so
 * the two never both commit.
 */
function activeSupplierGuard(db: Database, id: string): BatchItem<"sqlite">[] {
  return [holdRow(db, suppliers, sql`${suppliers.id} = (SELECT ${purchaseOrders.supplierId} FROM ${purchaseOrders} WHERE ${purchaseOrders.id} = ${id})`), buildBatchGuard(db, sql`NOT EXISTS (
    SELECT 1 FROM ${purchaseOrders} AS guarded_po
    JOIN ${suppliers} AS guarded_supplier ON guarded_supplier.id = guarded_po.supplier_id
    WHERE guarded_po.id = ${id}
      AND guarded_po.status IN (${PURCHASE_ORDER_OPEN_SQL})
      AND guarded_supplier.status <> 'active'
  )`, SUPPLIER_ARCHIVED)];
}

function headerSelect(db: Database, id: string) {
  return db.select({
    id: purchaseOrders.id,
    number: purchaseOrders.number,
    status: purchaseOrders.status,
    revision: purchaseOrders.revision,
    destinationLocationId: purchaseOrders.destinationLocationId,
    supplierId: purchaseOrders.supplierId,
    currencyCode: purchaseOrders.currencyCode,
    shippingMinor: purchaseOrders.shippingMinor,
    otherCostsMinor: purchaseOrders.otherCostsMinor,
  }).from(purchaseOrders).where(eq(purchaseOrders.id, id));
}

function found<T>([row]: readonly T[]): T {
  if (!row) throw new NotFoundError("Purchase order not found");
  return row;
}

const readHeader = async (db: Database, id: string) => found(await headerSelect(db, id).all());

const STATUS_WORDS: Record<PurchaseOrderStatus, string> = {
  draft: "a draft",
  ordered: "ordered",
  partially_received: "partially received",
  received: "received",
  cancelled: "cancelled",
};

/** The states a command is taken in; its writer's WHERE names them. */
const sourcesOf = (command: PurchaseOrderCommand) => commandSources(PURCHASE_ORDER_LIFECYCLE, command);

/** Refuses a command the purchase order's state does not take, naming the commands open from there. */
function assertCommand(header: { number: number; status: PurchaseOrderStatus }, command: PurchaseOrderCommand, action: string): void {
  if (sourcesOf(command).includes(header.status)) return;
  throw orderState(
    `${formatPurchaseOrderNumber(header.number)} is ${STATUS_WORDS[header.status]}, so it can't be ${action}.`,
    commandRefusal(PURCHASE_ORDER_LIFECYCLE, header.status, command),
  );
}

function assertRevision(header: { revision: number }, expected: number): void {
  if (header.revision !== expected) throw staleOrder();
}

async function runGuarded(db: Database, statements: BatchItem<"sqlite">[]): Promise<void> {
  try {
    await safeBatch(db, statements as never);
  } catch (error) {
    if (isBatchGuardError(error, STALE)) throw staleOrder();
    if (isBatchGuardError(error, SUPPLIER_ARCHIVED)) {
      throw new ValidationError("This purchase order's supplier is archived. Choose an active supplier.");
    }
    if (isBatchGuardError(error, "PURCHASE_ORDER_LINES_LOCKED")) {
      throw orderState("An ordered purchase order's lines can't change.");
    }
    throw error;
  }
}

function isNumberConflict(error: unknown): boolean {
  return isDatabaseError(error, "unique", ["purchase_orders_number_unique", "purchase_orders.number"]);
}

export async function createPurchaseOrder(
  db: Database,
  input: CreatePurchaseOrderInput,
  actorId?: string | null,
): Promise<PurchaseOrderDetail> {
  const data = parseInventoryInput(createPurchaseOrderSchema, input, "Invalid purchase order");
  const currency = await readStoreCurrency(db);
  const destination = await resolveActiveInventoryLocation(db, data.destinationLocationId);
  if (data.supplierId) await assertActiveSupplier(db, data.supplierId);
  assertCosts(data, currency.code);
  const lines = data.lines ?? [];
  await assertLines(db, lines);
  const id = `po_${nanoid(16)}`;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await safeBatch(db, [
        db.insert(purchaseOrders).values({
          id,
          number: sql`(SELECT COALESCE(MAX(${purchaseOrders.number}), ${NUMBER_START}) + 1 FROM ${purchaseOrders})`,
          supplierId: data.supplierId ?? null,
          destinationLocationId: destination.id,
          status: "draft",
          expectedOn: data.expectedOn ?? null,
          reference: blankToNull(data.reference),
          notes: blankToNull(data.notes),
          currencyCode: currency.code,
          shippingMinor: data.shippingMinor ?? 0,
          otherCostsMinor: data.otherCostsMinor ?? 0,
          taxMinor: data.taxMinor ?? 0,
          revision: 1,
          createdBy: actorId ?? null,
          createdAt: sql`unixepoch()`,
          updatedAt: sql`unixepoch()`,
        }),
        ...lineInserts(db, id, lines),
      ] as never);
      break;
    } catch (error) {
      // Two drafts created at once drew the same number: draw again.
      if (attempt < 3 && isNumberConflict(error)) continue;
      throw error;
    }
  }
  return getPurchaseOrder(db, id);
}

/**
 * Edits a purchase order at the revision the merchant saw. A draft takes any
 * change, lines included (they are replaced); once ordered only the
 * supplier, expected date, reference, notes and the cost totals change.
 */
export async function updatePurchaseOrder(
  db: Database,
  id: string,
  input: UpdatePurchaseOrderInput,
): Promise<PurchaseOrderDetail> {
  const data = parseInventoryInput(updatePurchaseOrderSchema, input, "Invalid purchase order");
  const header = await readHeader(db, id);
  assertRevision(header, data.expectedRevision);
  assertCommand(header, "update", "edited");
  const isDraft = header.status === "draft";
  if (!isDraft && data.lines !== undefined) throw orderState("An ordered purchase order's lines can't change.");
  if (!isDraft && data.destinationLocationId !== undefined && data.destinationLocationId !== header.destinationLocationId) {
    throw orderState("An ordered purchase order's destination can't change.");
  }
  assertCosts(data, header.currencyCode);
  const destination = data.destinationLocationId !== undefined && data.destinationLocationId !== header.destinationLocationId
    ? await resolveActiveInventoryLocation(db, data.destinationLocationId)
    : null;
  if (data.supplierId && data.supplierId !== header.supplierId) await assertActiveSupplier(db, data.supplierId);
  if (data.lines) await assertLines(db, data.lines);

  await runGuarded(db, [
    subjectGuard(db, id, data.expectedRevision, isDraft ? ["draft"] : PURCHASE_ORDER_OPEN_STATUSES),
    db.update(purchaseOrders).set({
      ...(data.supplierId !== undefined ? { supplierId: data.supplierId } : {}),
      ...(destination ? { destinationLocationId: destination.id } : {}),
      ...(data.expectedOn !== undefined ? { expectedOn: data.expectedOn } : {}),
      ...(data.reference !== undefined ? { reference: blankToNull(data.reference) } : {}),
      ...(data.notes !== undefined ? { notes: blankToNull(data.notes) } : {}),
      ...(data.shippingMinor !== undefined ? { shippingMinor: data.shippingMinor } : {}),
      ...(data.otherCostsMinor !== undefined ? { otherCostsMinor: data.otherCostsMinor } : {}),
      ...(data.taxMinor !== undefined ? { taxMinor: data.taxMinor } : {}),
      revision: sql`${purchaseOrders.revision} + 1`,
      updatedAt: sql`unixepoch()`,
    }).where(and(eq(purchaseOrders.id, id), eq(purchaseOrders.revision, data.expectedRevision))),
    ...(data.lines
      ? [db.delete(purchaseOrderLines).where(eq(purchaseOrderLines.purchaseOrderId, id)), ...lineInserts(db, id, data.lines)]
      : []),
    ...activeSupplierGuard(db, id),
  ]);
  return getPurchaseOrder(db, id);
}

/** Draft → ordered: its lines become incoming stock at the destination. */
export async function markPurchaseOrderOrdered(db: Database, id: string, expectedRevision: number): Promise<PurchaseOrderDetail> {
  const header = await readHeader(db, id);
  const move = PURCHASE_ORDER_MACHINE.moves.order;
  if (header.status === move.to && header.revision === expectedRevision + 1) return getPurchaseOrder(db, id);
  assertRevision(header, expectedRevision);
  assertCommand(header, "mark_ordered", "marked as ordered");
  await resolveActiveInventoryLocation(db, header.destinationLocationId);
  const lineCount = await db.select({ n: sql<number>`count(*)` }).from(purchaseOrderLines)
    .where(eq(purchaseOrderLines.purchaseOrderId, id)).get();
  if (Number(lineCount?.n ?? 0) === 0) throw new ValidationError("Add at least one product before ordering.");
  await runGuarded(db, [
    subjectGuard(db, id, expectedRevision, move.from),
    db.update(purchaseOrders).set({
      status: move.to,
      orderedAt: sql`unixepoch()`,
      revision: sql`${purchaseOrders.revision} + 1`,
      updatedAt: sql`unixepoch()`,
    }).where(and(eq(purchaseOrders.id, id), eq(purchaseOrders.revision, expectedRevision), inArray(purchaseOrders.status, [...move.from]))),
    ...activeSupplierGuard(db, id),
  ]);
  return getPurchaseOrder(db, id);
}

/** Stops what is still to come: an order nothing of which arrived ends as cancelled, one part of which did as received. */
export async function cancelPurchaseOrder(db: Database, id: string, expectedRevision: number): Promise<PurchaseOrderDetail> {
  const header = await readHeader(db, id);
  const move = PURCHASE_ORDER_MACHINE.moves[header.status === "partially_received" ? "cancel_rest" : "cancel"];
  // A repeat answers the order as the first one left it.
  if (header.status === "cancelled" || header.status === "received") {
    const order = await getPurchaseOrder(db, id);
    if (order.openQuantity > 0) return order;
  }
  assertRevision(header, expectedRevision);
  assertCommand(header, "cancel", "cancelled");
  await runGuarded(db, [
    subjectGuard(db, id, expectedRevision, move.from),
    db.update(purchaseOrders).set({
      status: move.to,
      ...(move.to === "received" ? { receivedAt: sql`unixepoch()` } : { cancelledAt: sql`unixepoch()` }),
      revision: sql`${purchaseOrders.revision} + 1`,
      updatedAt: sql`unixepoch()`,
    }).where(and(eq(purchaseOrders.id, id), eq(purchaseOrders.revision, expectedRevision), inArray(purchaseOrders.status, [...move.from]))),
  ]);
  return getPurchaseOrder(db, id);
}

/** Deletes a draft (an ordered PO is cancelled instead, keeping its history). */
export async function deletePurchaseOrder(db: Database, id: string, expectedRevision: number): Promise<{ id: string; deleted: true }> {
  const header = await readHeader(db, id);
  assertRevision(header, expectedRevision);
  assertCommand(header, "delete", "deleted (cancel it instead)");
  await runGuarded(db, [
    subjectGuard(db, id, expectedRevision, sourcesOf("delete")),
    db.delete(purchaseOrders).where(and(eq(purchaseOrders.id, id), eq(purchaseOrders.revision, expectedRevision))),
  ]);
  return { id, deleted: true };
}

// ─────────────────────────────────────────
// Receiving
// ─────────────────────────────────────────

/** What a receipt booked: stored with its operation key and replayed on an exact retry. */
export interface PurchaseOrderReceiptResult {
  purchaseOrderId: string;
  number: number;
  status: PurchaseOrderStatus;
  revision: number;
  locationId: string;
  currencyCode: string;
  costUpdated: boolean;
  lines: Array<{
    lineId: string;
    variantId: string;
    sku: string;
    quantity: number;
    movementId: string;
    unitCostMinor: number;
    costBeforeMinor: number | null;
    costAfterMinor: number | null;
    stockAfter: number;
  }>;
}

/**
 * What the arriving units bring of the purchase's shipping and other costs:
 * spread over the lines by their value (by units when the goods cost nothing),
 * then over each line's units, the last unit settling the rounding. Units that
 * arrived before keep the cost they were received at, so a cost entered late
 * never lands whole on the rest.
 */
export function receiptChargesMinor(
  lines: readonly { id: string; quantity: number; receivedQuantity: number; unitCostMinor: number }[],
  chargesMinor: number,
  arriving: ReadonlyMap<string, number>,
): Map<string, number> {
  const values = lines.map((line) => BigInt(line.quantity) * BigInt(line.unitCostMinor));
  const shares = allocateProportionalMinor(
    chargesMinor,
    values.some((value) => value > 0n) ? values : lines.map((line) => BigInt(line.quantity)),
  );
  return new Map(lines.map((line, index) => {
    const upTo = (units: number) => (BigInt(shares[index]!) * BigInt(units)) / BigInt(line.quantity);
    return [line.id, Number(upTo(line.receivedQuantity + (arriving.get(line.id) ?? 0)) - upTo(line.receivedQuantity))];
  }));
}

/**
 * The receipt lines of a purchase order, each with its SKU's unit cost before
 * and after: with `updateCost` the weighted moving average, the units the
 * store owns at the cost they have (on hand, and shipped on a transfer still
 * under way) plus the received ones at their unit cost and the charges they
 * bring (an amount for all of them), rounded once, half up, to a whole minor
 * unit. Without a known cost, or with nothing owned, the receipt alone sets the
 * new cost; but units that came free say nothing of what the units of unknown
 * cost beside them did, so the cost stays unknown.
 *
 * Worked out in the batch, after the units came in: the SKU's row is this
 * batch's by then, so neither a sale nor a transfer's step comes in between.
 */
export function receiptLineInsert(db: Database, rows: ReadonlyArray<{
  id: string; operationKey: string; purchaseOrderId: string; lineId: string; variantId: string; locationId: string; movementId: string;
  quantity: number; unitCostMinor: number; chargesMinor: number; updateCost: boolean; createdBy: string | null;
}>): BatchItem<"sqlite"> {
  const text = (key: string) => jsonRowText("receipt_line", key);
  const integer = (key: string) => jsonRowInteger("receipt_line", key);
  return db.insert(purchaseOrderReceiptLines).select(sql`
    SELECT received.id, received.operation_key, received.purchase_order_id, received.line_id, received.variant_id, received.location_id,
      received.movement_id, received.quantity, received.unit_cost, received.cost_before,
      CASE WHEN received.update_cost = 0 OR (received.cost_before IS NULL AND received.owned > 0 AND received.unit_cost = 0 AND received.charges = 0)
        THEN received.cost_before
        ELSE received.total / received.units + CASE WHEN (received.total % received.units) * 2 >= received.units THEN 1 ELSE 0 END END,
      received.update_cost, received.created_by, unixepoch()
    FROM (
      SELECT line.*, line.kept * COALESCE(line.cost_before, 0) + line.quantity * line.unit_cost + line.charges AS total, line.kept + line.quantity AS units
      FROM (
        SELECT owned.*, CASE WHEN owned.cost_before IS NULL OR owned.owned <= 0 THEN 0 ELSE owned.owned END AS kept
        FROM (
          SELECT ${text("id")} AS id, ${text("operationKey")} AS operation_key, ${text("purchaseOrderId")} AS purchase_order_id,
            ${text("lineId")} AS line_id, ${text("variantId")} AS variant_id, ${text("locationId")} AS location_id, ${text("movementId")} AS movement_id,
            ${integer("quantity")} AS quantity, ${integer("unitCostMinor")} AS unit_cost, ${integer("chargesMinor")} AS charges,
            ${integer("updateCost")} AS update_cost, ${text("createdBy")} AS created_by, sku.cost_minor AS cost_before,
            sku.stock - ${integer("quantity")} + COALESCE((
              SELECT CAST(SUM(road.shipped_quantity - road.received_quantity - road.returned_quantity) AS INTEGER)
              FROM inventory_transfer_lines AS road
              INNER JOIN inventory_transfers AS under_way ON under_way.id = road.transfer_id
              WHERE road.variant_id = sku.id AND under_way.status IN ('in_transit', 'partially_received')
            ), 0) AS owned
          FROM json_each(${JSON.stringify(rows.map((row) => ({ ...row, updateCost: row.updateCost ? 1 : 0 })))}) AS receipt_line
          CROSS JOIN product_variants AS sku
          WHERE sku.id = ${text("variantId")}
        ) AS owned
      ) AS line
    ) AS received
  `) as unknown as BatchItem<"sqlite">;
}

/** The new unit costs a receipt left, on the SKUs. */
function receivedCostUpdate(db: Database, purchaseOrderId: string, operationKey: string): BatchItem<"sqlite"> {
  return db.update(productVariants).set({ costMinor: sql`received.cost_after_minor`, updatedAt: sql`unixepoch()` })
    .from(sql`(SELECT variant_id, cost_after_minor FROM purchase_order_receipt_lines WHERE purchase_order_id = ${purchaseOrderId} AND operation_key = ${operationKey}) AS received`)
    .where(sql`${productVariants.id} = received.variant_id`) as unknown as BatchItem<"sqlite">;
}

/** What the saved receipt says of each movement: the SKU's stock and unit cost as they were left. */
const landedReceipt = (db: Database, purchaseOrderId: string, operationKey: string): BatchItem<"sqlite"> => db.select({
  movementId: purchaseOrderReceiptLines.movementId,
  costBeforeMinor: purchaseOrderReceiptLines.costBeforeMinor,
  costAfterMinor: purchaseOrderReceiptLines.costAfterMinor,
  stockAfter: inventoryMovements.newStock,
}).from(purchaseOrderReceiptLines).innerJoin(inventoryMovements, eq(inventoryMovements.id, purchaseOrderReceiptLines.movementId))
  .where(and(eq(purchaseOrderReceiptLines.purchaseOrderId, purchaseOrderId), eq(purchaseOrderReceiptLines.operationKey, operationKey))) as unknown as BatchItem<"sqlite">;

/**
 * Receives some or all of an ordered purchase order's open quantities at its
 * destination: one `received` movement per SKU, the receipt lines (cost
 * history), line progress and the PO's new status, all in one batch under the
 * merchant's operation key.
 */
export async function receivePurchaseOrder(
  db: Database,
  id: string,
  input: ReceivePurchaseOrderInput,
  actorId?: string | null,
): Promise<PurchaseOrderReceiptResult> {
  const data = parseInventoryInput(receivePurchaseOrderSchema, input, "Invalid receipt");
  if (new Set(data.lines.map((line) => line.lineId)).size !== data.lines.length) {
    throw new ValidationError("Each purchase order line appears once in a receipt.");
  }
  const request = {
    lines: [...data.lines].sort((left, right) => left.lineId.localeCompare(right.lineId)),
    updateCost: data.updateCost,
    ...(data.acceptExtra ? { acceptExtra: true } : {}),
  };
  const operationKey = data.operationKey.trim();
  return executeStockCommand<PurchaseOrderReceiptResult>(db, {
    operationKey,
    commandType: "purchase_order_receive",
    subjectId: id,
    request,
    createdBy: actorId ?? null,
    landed: () => landedReceipt(db, id, operationKey),
    plan: async () => {
      const [headers, lines] = await db.batch([
        headerSelect(db, id),
        db.select({
          id: purchaseOrderLines.id,
          variantId: purchaseOrderLines.variantId,
          quantity: purchaseOrderLines.quantity,
          receivedQuantity: purchaseOrderLines.receivedQuantity,
          unitCostMinor: purchaseOrderLines.unitCostMinor,
        }).from(purchaseOrderLines).where(eq(purchaseOrderLines.purchaseOrderId, id))
          // A fixed order: every receipt splits the charges the same way.
          .orderBy(asc(purchaseOrderLines.position), asc(purchaseOrderLines.id)),
      ]);
      const header = found(headers);
      assertCommand(header, "receive", "received");
      if (data.expectedRevision !== undefined) assertRevision(header, data.expectedRevision);
      const location = await resolveActiveInventoryLocation(db, header.destinationLocationId);
      const byId = new Map(lines.map((line) => [line.id, line]));
      const label = formatPurchaseOrderNumber(header.number);
      const planned = data.lines.map((requested) => {
        const line = byId.get(requested.lineId);
        if (!line) throw new NotFoundError("A line in this receipt is not on the purchase order.");
        const open = line.quantity - line.receivedQuantity;
        if (requested.quantity > open && !data.acceptExtra) {
          throw new AppError(409, QUANTITY_EXCEEDS_OPEN, open === 0
            ? "A line in this receipt is already fully received."
            : `Only ${open} of a line are still to receive.`);
        }
        const extra = Math.max(0, requested.quantity - open);
        return { line, quantity: requested.quantity, extra };
      });
      // What the order still waited for: its status and its share of the charges go by this, never by the extra units.
      const receivedNow = new Map(planned.map((entry) => [entry.line.id, entry.quantity - entry.extra]));
      const fullyReceived = lines.every((line) => line.receivedQuantity + (receivedNow.get(line.id) ?? 0) === line.quantity);
      const move = PURCHASE_ORDER_MACHINE.moves[fullyReceived ? "receive_all" : "receive_part"];
      const status: PurchaseOrderStatus = move.to;
      const lineByVariant = new Map(planned.map((entry) => [entry.line.variantId, entry]));
      const charges = receiptChargesMinor(lines, header.shippingMinor + header.otherCostsMinor, receivedNow);
      return {
        lines: planned.map((entry) => ({
          variantId: entry.line.variantId,
          location,
          type: "received" as const,
          quantity: entry.quantity,
          notes: `Received on purchase order ${label}`,
        })),
        holds: holdRows(db, purchaseOrders, id),
        subjectGuard: sql`EXISTS (
          SELECT 1 FROM ${purchaseOrders}
          WHERE ${purchaseOrders.id} = ${id}
            AND ${purchaseOrders.revision} = ${header.revision}
            AND ${inArray(purchaseOrders.status, [...move.from])}
        )`,
        subjectRevisionAfter: header.revision + 1,
        documentStatements: (edges: readonly StockCommandEdge[]) => [
          // One statement for every line's progress and multi-row receipt
          // inserts: a 100-line receipt stays near two statements per SKU.
          db.update(purchaseOrderLines).set({
            receivedQuantity: sql`${purchaseOrderLines.receivedQuantity} + ${addedQuantitySql(
              planned.map((entry) => ({ id: entry.line.id, quantity: entry.quantity - entry.extra })),
              "purchase_order_lines",
            )}`,
            ...(planned.some((entry) => entry.extra > 0) ? {
              extraQuantity: sql`${purchaseOrderLines.extraQuantity} + ${addedQuantitySql(
                planned.map((entry) => ({ id: entry.line.id, quantity: entry.extra })),
                "purchase_order_lines",
              )}`,
            } : {}),
            updatedAt: sql`unixepoch()`,
          }).where(sql`${purchaseOrderLines.id} IN (${idsFromJsonSql(planned.map((entry) => entry.line.id))})`) as unknown as BatchItem<"sqlite">,
          receiptLineInsert(db, edges.map((edge) => {
            const entry = lineByVariant.get(edge.before.id)!;
            return {
              id: `porl_${edge.movementId.slice(5, 37)}`,
              operationKey,
              purchaseOrderId: id,
              lineId: entry.line.id,
              variantId: edge.before.id,
              locationId: location.id,
              movementId: edge.movementId,
              quantity: entry.quantity,
              unitCostMinor: entry.line.unitCostMinor,
              chargesMinor: charges.get(entry.line.id)!,
              updateCost: data.updateCost,
              createdBy: actorId ?? null,
            };
          })),
          ...(data.updateCost ? [receivedCostUpdate(db, id, operationKey)] : []),
          db.update(purchaseOrders).set({
            status,
            ...(fullyReceived ? { receivedAt: sql`unixepoch()` } : {}),
            revision: sql`${purchaseOrders.revision} + 1`,
            updatedAt: sql`unixepoch()`,
          }).where(and(eq(purchaseOrders.id, id), eq(purchaseOrders.revision, header.revision), inArray(purchaseOrders.status, [...move.from]))) as unknown as BatchItem<"sqlite">,
        ],
        result: (edges: readonly StockCommandEdge[]): PurchaseOrderReceiptResult => ({
          purchaseOrderId: id,
          number: header.number,
          status,
          revision: header.revision + 1,
          locationId: location.id,
          currencyCode: header.currencyCode,
          costUpdated: data.updateCost,
          lines: edges.map((edge) => {
            const entry = lineByVariant.get(edge.before.id)!;
            return {
              lineId: entry.line.id,
              variantId: edge.before.id,
              sku: edge.before.sku,
              quantity: entry.quantity,
              movementId: edge.movementId,
              unitCostMinor: entry.line.unitCostMinor,
              // As the receipt's own row says once it is written (`landedReceipt`).
              costBeforeMinor: edge.before.costMinor,
              costAfterMinor: edge.before.costMinor,
              stockAfter: edge.stockAfter,
            };
          }),
        }),
      };
    },
  });
}

// ─────────────────────────────────────────
// Export
// ─────────────────────────────────────────

/** One purchase order as CSV: a header block, then one row per line (formula-safe). */
export async function buildPurchaseOrderCsv(db: Database, id: string) {
  const order = await getPurchaseOrder(db, id);
  const money = (minor: number) => fromMinor(minor, getDecimalPlaces(order.currency));
  const rows: unknown[][] = [
    ["Purchase order", order.displayNumber],
    ["Status", order.status],
    ["Supplier", order.supplier?.name ?? ""],
    ["Destination", order.destination.name],
    ["Expected", order.expectedOn ?? ""],
    ["Reference", order.reference ?? ""],
    ["Currency", order.currency],
    [],
    ["SKU", "Product", "Variant", "Barcode", "Quantity", "Received", "Open", "Unit cost", "Line total"],
    ...order.lines.map((line) => [
      line.sku, line.productName, line.optionLabel, line.barcode, line.quantity,
      line.receivedQuantity, line.openQuantity, money(line.unitCostMinor), money(line.quantity * line.unitCostMinor),
    ]),
    [],
    ["Subtotal", money(order.subtotalMinor)],
    ["Shipping", money(order.shippingMinor)],
    ["Other costs", money(order.otherCostsMinor)],
    ["Tax", money(order.taxMinor)],
    ["Total", money(order.totalMinor)],
  ];
  const body = `\uFEFF${rows.map((row) => row.map(spreadsheetSafeCsvCell).join(",")).join("\n")}\n`;
  return {
    body,
    byteLength: new TextEncoder().encode(body).byteLength,
    filename: `purchase-order-${order.displayNumber}.csv`,
    contentType: "text/csv; charset=utf-8" as const,
  };
}
