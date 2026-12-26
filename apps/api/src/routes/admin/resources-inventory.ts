// Stock levels, suppliers, purchase orders and transfers, mounted at
// /admin/resources: what the dashboard, an ERP or inventory-sync app and an
// assistant read and change (the dashboard's lists, and what no app does, are
// inventory-purchasing.ts). Stock moves only through the inventory service's
// ledger-v2 stock commands, keyed by the caller's Idempotency-Key. A purchase
// order or transfer read or written answers what a webhook delivery carries
// (`purchase_order`, `inventory_transfer`) and what its page shows beside it;
// a list answers the first alone. Money is integer minor units of the purchase
// order's `currency`; staff without "View product costs" get none of it. Lists
// page by cursor in (updatedAt, id) order; `updatedSince` starts a sync.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import type { Context } from "hono";
import { and, asc, eq, gt, gte, or, sql, type SQL } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import {
  INVENTORY_TRANSFER_MOVEMENT_KINDS,
  INVENTORY_TRANSFER_STATUSES,
  PURCHASE_ORDER_STATUSES,
  SUPPLIER_STATUSES,
  inventoryLevels,
  inventoryTransfers,
  productVariants,
  purchaseOrders,
  suppliers,
} from "@scalius/database/schema";
import {
  cancelPurchaseOrder,
  cancelTransfer,
  createPurchaseOrder,
  createSupplier,
  createTransfer,
  getPurchaseOrder,
  getSupplier,
  getTransfer,
  INVENTORY_TRANSFER_MAX_LINES,
  markPurchaseOrderOrdered,
  PURCHASE_ORDER_MAX_LINES,
  receivePurchaseOrder,
  receiveTransfer,
  shipTransfer,
  updatePurchaseOrder,
  updateSupplier,
  updateTransfer,
  unitCostLimitMinor,
  UNIT_COST_MAX,
  withoutCosts,
  type PurchaseOrderDetail,
  type SupplierRecord,
} from "@scalius/core/modules/inventory";
import { inJsonArray } from "@scalius/core/utils/in-json-array";
import { keysetCondition, keysetOrderBy } from "@scalius/core/utils/keyset";
import { EVENT_REPRESENTATION_SCHEMAS } from "@scalius/shared/events";
import { MAX_MINOR_AMOUNT } from "@scalius/shared/money";
import { formatNumber } from "@scalius/shared/locale-format";
import type { ListCursorShape } from "@scalius/shared/pagination";
import { adminRouter } from "./admin-router";
import { idempotencyKeyHeaderSchema, scopedRequestKey } from "./idempotency";
import { readInventoryTransferRepresentations, readPurchaseOrderRepresentations } from "../../events/representations";
import {
  jsonBody,
  jsonResponse,
  namedSharedSchema,
  successEnvelope,
} from "../../schemas/responses";
import { isoTimestampSchema } from "../../schemas/timestamps";
import { nextCursorSchema } from "../../utils/bounded-page";
import { created, ok } from "../../utils/api-response";
import { epochSeconds, keysetRowsPage, resourcePage, resourcePageQueryWith, updatedOrder, updatedSeconds, type ResourceRowFields } from "../../utils/resource-page";
import { inventoryTransferActionsSchema, purchaseOrderActionsSchema } from "../../schemas/record-actions";
import { costsVisible } from "./cost-access";
import { requestActorId } from "./request-actor";
import { minorMoney } from "@scalius/shared/money-field";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();
const { INVENTORY_VIEW, INVENTORY_MANAGE, PRODUCTS_VIEW_COSTS } = PERMISSIONS;

const TAG = "App API - Inventory";
const PurchaseOrderResource = namedSharedSchema(EVENT_REPRESENTATION_SCHEMAS.purchase_order, "PurchaseOrderResource");
const InventoryTransferResource = namedSharedSchema(EVENT_REPRESENTATION_SCHEMAS.inventory_transfer, "InventoryTransferResource");

/** Variant ids one level list may name: one bound value, read in one wave (D1's limits). */
const MAX_LEVEL_VARIANT_IDS = 90;

const idParam = z.object({ id: z.string().min(1).max(128) });
const expectedRevision = z.number().int().min(1).openapi({ description: "The `revision` you read: a write to a record that changed since is refused with 409 and changes nothing." });

/** A stock command's key: required, one key moves stock once. */
const stockCommandHeaders = z.object({
  "idempotency-key": idempotencyKeyHeaderSchema.shape["idempotency-key"].unwrap().openapi({
    description: "Required: one key moves the stock once; a repeat returns the first result.",
  }),
});

const COST_BOUND = `At most ${formatNumber(UNIT_COST_MAX, "en")} in major units of the purchase order's currency (${formatNumber(unitCostLimitMinor(2), "en")} minor units for a currency of two decimals); a larger value is refused with validation_error.`;
const minorCost = (description: string) => minorMoney(z.number().int().min(0).max(MAX_MINOR_AMOUNT)).openapi({ description: `${description} ${COST_BOUND}` });

/**
 * Who acts on a stock document: staff by their id; an app as itself
 * (`app:<id>`, as its return writes record it), never the Super Admin who
 * approved it. It becomes the document's `createdBy`, its stock command's
 * and each ledger movement's `created_by`.
 */
const actorId = (c: Context): string | null => requestActorId(c);

// ─── Levels ──────────────────────────────────────────────────────────────────

const InventoryLevelResource = z.object({
  variantId: z.string(),
  productId: z.string(),
  sku: z.string(),
  locationId: z.string(),
  onHand: z.number().int().openapi({ description: "Units physically at the location. A SKU's levels sum to its on-hand stock; reservations are not per location." }),
  stockVersion: z.number().int().openapi({ description: "The SKU's stock version now: the `expectedStockVersion` its stock writes (`inventory.adjust`, `inventory.set_stock`) take." }),
  updatedAt: isoTimestampSchema.openapi({ description: "When units last moved in or out of this location." }),
}).openapi("InventoryLevelResource");

/** A level's place in the list: when units last moved, then its key (the SKU, then the location); `inventory_levels_updated_idx` serves it. */
const LEVEL_CURSOR: ListCursorShape = { sort: "updatedAt", direction: "asc", kinds: ["number", "text"] };

function levelsAfter(cursor: { values: readonly unknown[]; id: string }): SQL {
  const [at, variantId] = cursor.values as [number, string];
  const updated = sql`${inventoryLevels.updatedAt}`;
  return and(
    gte(updated, at),
    or(
      gt(updated, at),
      and(eq(updated, at), gt(inventoryLevels.variantId, variantId)),
      and(eq(updated, at), eq(inventoryLevels.variantId, variantId), gt(inventoryLevels.locationId, cursor.id)),
    ),
  )!;
}

const levelsQuery = z.object({
  ...resourcePageQueryWith(250, 100),
  variantIds: z.string().max(MAX_LEVEL_VARIANT_IDS * 129).optional()
    .transform((value) => value === undefined ? undefined : [...new Set(value.split(",").map((part) => part.trim()).filter(Boolean))])
    .refine((ids) => ids === undefined || (ids.length >= 1 && ids.length <= MAX_LEVEL_VARIANT_IDS && ids.every((id) => id.length <= 128)), {
      message: `Name 1 to ${MAX_LEVEL_VARIANT_IDS} variant ids, comma separated.`,
    })
    .openapi({ type: "string", description: `Only these SKUs: 1 to ${MAX_LEVEL_VARIANT_IDS} variant ids, comma separated.` }),
  productId: z.string().min(1).max(128).optional().openapi({ description: "Only this product's SKUs." }),
  locationId: z.string().min(1).max(128).optional().openapi({ description: "Only this location (`inventory_locations.list`)." }),
});

app.openapi(createRoute({
  operationId: "dashboard.resources.inventory_levels.list",
  // =============================================
  // The stable app API's stock documents (resources-inventory.ts): the same
  // permissions as above. A purchase order is a cost document: its sealed
  // representation always carries its money, so every purchase-order
  // operation also needs products.view_costs (an app: read_product_costs).
  // =============================================
  permission: { anyOf: [PERMISSIONS.PRODUCTS_VIEW, INVENTORY_VIEW] },
  // The stable app API's stock documents (routes/admin/resources-inventory.ts):
  // the same inventory services as above, minor units in and out, the sealed
  // purchase_order and inventory_transfer representations. Stock commands
  // derive their operation key from the required Idempotency-Key.
  when: "Use when an ERP or stock sync reads how many units each SKU has at each location, page by page by when they last moved.",
  method: "get",
  path: "/inventory-levels",
  tags: [TAG],
  summary: "List stock levels per SKU per location, least recently changed first",
  description: "Each SKU's on-hand units at each location that has held them, in (updatedAt, SKU and location) order. A level moves only through stock movements (adjustments, receipts, transfers, fulfilments); start a sync with updatedSince and follow nextCursor.",
  request: { query: levelsQuery },
  responses: { 200: jsonResponse("A page of levels", successEnvelope(z.object({ levels: z.array(InventoryLevelResource), nextCursor: nextCursorSchema }))) },
}), async (c) => {
  const query = c.req.valid("query");
  const db = c.get("db");
  const where: SQL[] = [];
  if (query.variantIds) where.push(inJsonArray(inventoryLevels.variantId, query.variantIds));
  if (query.locationId) where.push(eq(inventoryLevels.locationId, query.locationId));
  if (query.productId) where.push(eq(productVariants.productId, query.productId));
  if (query.updatedSince) where.push(gte(sql`${inventoryLevels.updatedAt}`, epochSeconds(query.updatedSince)));
  const page = await keysetRowsPage({
    shape: LEVEL_CURSOR,
    after: levelsAfter,
    cursor: query.cursor,
    limit: query.limit,
    where,
    rows: (condition, limit) => db.select({
      variantId: inventoryLevels.variantId,
      productId: productVariants.productId,
      sku: productVariants.sku,
      locationId: inventoryLevels.locationId,
      onHand: inventoryLevels.onHand,
      stockVersion: productVariants.stockVersion,
      updatedAt: inventoryLevels.updatedAt,
    }).from(inventoryLevels)
      .innerJoin(productVariants, eq(productVariants.id, inventoryLevels.variantId))
      .where(condition)
      .orderBy(asc(inventoryLevels.updatedAt), asc(inventoryLevels.variantId), asc(inventoryLevels.locationId))
      .limit(limit).all(),
    load: (rows) => rows.map((row) => ({ ...row, updatedAt: row.updatedAt.toISOString() })),
    position: (row) => ({ values: [updatedSeconds(row.updatedAt), row.variantId], id: row.locationId }),
    key: { row: (row) => `${row.variantId} ${row.locationId}`, item: (level) => `${level.variantId} ${level.locationId}` },
  });
  return ok(c, { levels: page.items, nextCursor: page.nextCursor });
});

// ─── Suppliers ───────────────────────────────────────────────────────────────

/** A supplier: a business the store buys from. Its contact is the supplier's, not a buyer's. */
export const SupplierResource = z.object({
  id: z.string(),
  name: z.string(),
  contactName: z.string().nullable().openapi({ description: "The person to speak to at the supplier." }),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  notes: z.string().nullable(),
  status: z.enum(SUPPLIER_STATUSES),
  revision: z.number().int(),
  openPurchaseOrders: z.number().int().optional().openapi({ description: "Purchase orders still expected from the supplier; left out of `suppliers.list`." }),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
}).openapi("SupplierResource");
type SupplierResourceValue = z.infer<typeof SupplierResource>;

export function supplierResource({ version, createdAt, updatedAt, ...record }: Omit<SupplierRecord, "openPurchaseOrders"> & Partial<Pick<SupplierRecord, "openPurchaseOrders">>): SupplierResourceValue {
  return { ...record, revision: version, createdAt: createdAt.toISOString(), updatedAt: updatedAt.toISOString() };
}

export const supplierEnvelope = successEnvelope(z.object({ supplier: SupplierResource }));
const optionalText = (max: number) => z.string().trim().max(max).nullable().optional();
const supplierFields = {
  contactName: optionalText(120),
  phone: optionalText(32),
  email: z.string().trim().email().max(254).nullable().optional(),
  notes: optionalText(2000),
};

app.openapi(createRoute({
  operationId: "dashboard.resources.suppliers.list",
  permission: INVENTORY_VIEW,
  when: "Use when an ERP or purchasing app syncs the store's suppliers page by page by updatedAt.",
  method: "get",
  path: "/suppliers",
  tags: [TAG],
  summary: "List suppliers, least recently updated first",
  description: "Suppliers active and archived, in (updatedAt, id) order. Start a sync with updatedSince and follow nextCursor.",
  request: {
    query: z.object({
      ...resourcePageQueryWith(50, 20),
      status: z.enum(SUPPLIER_STATUSES).optional().openapi({ description: "Only suppliers in this status." }),
    }),
  },
  responses: { 200: jsonResponse("A page of suppliers", successEnvelope(z.object({ suppliers: z.array(SupplierResource), nextCursor: nextCursorSchema }))) },
}), async (c) => {
  const query = c.req.valid("query");
  const db = c.get("db");
  const where: SQL[] = [];
  if (query.status) where.push(eq(suppliers.status, query.status));
  if (query.updatedSince) where.push(gte(sql`${suppliers.updatedAt}`, epochSeconds(query.updatedSince)));
  const order = updatedOrder(suppliers.updatedAt, suppliers.id);
  const page = await keysetRowsPage({
    shape: { sort: "updatedAt", direction: "asc", kinds: ["number"] },
    after: (cursor) => keysetCondition(order, cursor),
    cursor: query.cursor,
    limit: query.limit,
    where,
    rows: (condition, limit) => db.select().from(suppliers).where(condition).orderBy(...keysetOrderBy(order)).limit(limit).all(),
    load: (rows) => rows.map(supplierResource),
    position: (row) => ({ values: [updatedSeconds(row.updatedAt)], id: row.id }),
    key: { row: (row) => row.id, item: (item) => item.id },
  });
  return ok(c, { suppliers: page.items, nextCursor: page.nextCursor });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.suppliers.get",
  permission: INVENTORY_VIEW,
  when: "Use when reading one supplier's contact details and status.",
  method: "get",
  path: "/suppliers/{id}",
  tags: [TAG],
  summary: "Get a supplier",
  request: { params: idParam },
  responses: { 200: jsonResponse("The supplier", supplierEnvelope) },
}), async (c) => ok(c, { supplier: supplierResource(await getSupplier(c.get("db"), c.req.valid("param").id)) }));

app.openapi(createRoute({
  operationId: "dashboard.resources.suppliers.create",
  permission: INVENTORY_MANAGE,
  when: "Use when adding a supplier or vendor the store buys stock from: their name, phone, email and notes.",
  method: "post",
  path: "/suppliers",
  tags: [TAG],
  summary: "Add a supplier",
  description: "A business the store buys stock from, for purchase orders to name.",
  request: { headers: idempotencyKeyHeaderSchema, body: jsonBody(z.object({ name: z.string().trim().min(1).max(120), ...supplierFields }).strict()) },
  responses: { 201: jsonResponse("The supplier", supplierEnvelope) },
  errors: [409],
}), async (c) => created(c, { supplier: supplierResource(await createSupplier(c.get("db"), c.req.valid("json"))) }));

app.openapi(createRoute({
  operationId: "dashboard.resources.suppliers.update",
  permission: INVENTORY_MANAGE,
  agent: { revision: "required" },
  when: "Use when editing a supplier's name or contact details.",
  method: "patch",
  path: "/suppliers/{id}",
  tags: [TAG],
  summary: "Edit a supplier",
  description: "Changes the fields sent (null clears one) at the revision read.",
  request: {
    params: idParam,
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(z.object({ expectedRevision, name: z.string().trim().min(1).max(120).optional(), ...supplierFields }).strict()),
  },
  responses: { 200: jsonResponse("The supplier", supplierEnvelope) },
  errors: [409],
}), async (c) => {
  const { expectedRevision: expectedVersion, ...changes } = c.req.valid("json");
  return ok(c, { supplier: supplierResource(await updateSupplier(c.get("db"), c.req.valid("param").id, { ...changes, expectedVersion })) });
});

const revisionBody = z.object({ expectedRevision }).strict();

// ─── Purchase orders ─────────────────────────────────────────────────────────

/** What a page names a document's line by. */
const documentLineNames = {
  productId: z.string(),
  productName: z.string().nullable(),
  sku: z.string(),
  barcode: z.string().nullable(),
  optionLabel: z.string().nullable().openapi({ description: "The SKU's options (`Red / M`)." }),
  retired: z.boolean().openapi({ description: "The SKU was removed from its product." }),
};
const documentLocation = z.object({ id: z.string(), name: z.string(), code: z.string(), status: z.string() });
/** Who did a step of a document, by name. */
const documentStep = {
  operationKey: z.string(),
  createdAt: isoTimestampSchema,
  actorName: z.string().openapi({ description: "The staff member's name, an app's id, \"Former admin\" or \"System\": `actorType` says which." }),
  actorType: z.enum(["system", "admin", "former_admin", "app"]),
};
const documentNotes = z.string().nullable().openapi({ description: "The store's own notes." });

const poRepresentation = EVENT_REPRESENTATION_SCHEMAS.purchase_order.shape;
const cost = (description: string) => minorMoney(z.number().int()).openapi({ description: `${description}, in minor units.` });
/** A purchase order as its page reads it. Staff without "View product costs" get every field but the amounts (`...Minor`). */
export const PurchaseOrderDetailResource = EVENT_REPRESENTATION_SCHEMAS.purchase_order.extend({
  displayNumber: z.string().openapi({ description: "`PO1001`." }),
  status: z.enum(PURCHASE_ORDER_STATUSES),
  supplier: z.object({
    id: z.string(), name: z.string(), status: z.string(), phone: z.string().nullable(), email: z.string().nullable(), contactName: z.string().nullable(),
  }).nullable(),
  destination: documentLocation,
  notes: documentNotes,
  quantity: z.number().int().openapi({ description: "Units ordered, every line." }),
  receivedQuantity: z.number().int().openapi({ description: "Units that arrived, those beyond the ordered quantity included." }),
  openQuantity: z.number().int().openapi({ description: "Units still to come, summed by line." }),
  subtotalMinor: cost("Every line's quantity at its unit cost"),
  totalMinor: cost("The subtotal with shipping, other costs and tax"),
  createdBy: z.string().nullable(),
  lines: z.array(poRepresentation.lines.element.extend({
    ...documentLineNames,
    openQuantity: z.number().int(),
    currentCostMinor: cost("The SKU's unit cost now").nullable(),
  })),
  receipts: z.array(z.object({
    ...documentStep,
    lines: z.array(z.object({
      lineId: z.string(),
      variantId: z.string(),
      sku: z.string(),
      quantity: z.number().int(),
      unitCostMinor: cost("The unit cost received"),
      costBeforeMinor: cost("The SKU's unit cost before the receipt").nullable(),
      costAfterMinor: cost("The SKU's unit cost after it").nullable(),
      costUpdated: z.boolean(),
    })),
  })).openapi({ description: "Each receipt booked, the first one first." }),
  actions: purchaseOrderActionsSchema,
}).openapi("PurchaseOrderDetailResource");

const purchaseOrderEnvelope = successEnvelope(z.object({ purchaseOrder: PurchaseOrderDetailResource }));
const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, "Use a date like 2026-10-31.");

/** A purchase order, or a list of them, as this caller may read it: the one place its costs are left out. */
export const presentCosts = <T,>(c: Context, record: T): T => costsVisible(c) ? record : withoutCosts(record);
const purchaseOrderAnswer = (c: Context, order: PurchaseOrderDetail) => ({ purchaseOrder: presentCosts(c, order) });

const purchaseOrderLineInput = z.object({
  variantId: z.string().trim().min(1).max(128),
  quantity: z.number().int().min(1).max(1_000_000),
  unitCostMinor: minorCost("Cost per unit, in minor units of the store currency (the purchase order's `currency`)."),
}).strict();

const purchaseOrderHeaderInput = {
  supplierId: z.string().trim().min(1).max(128).nullable().optional().openapi({ description: "An active supplier (`suppliers.list`), or null for none." }),
  expectedOn: dateOnly.nullable().optional().openapi({ description: "Expected arrival date (YYYY-MM-DD)." }),
  reference: optionalText(100).openapi({ description: "The supplier's invoice or order reference." }),
  notes: optionalText(2000),
  shippingMinor: minorCost("Shipping charged by the supplier, in minor units.").optional(),
  otherCostsMinor: minorCost("Other charges, in minor units.").optional(),
  taxMinor: minorCost("Tax charged by the supplier, in minor units.").optional(),
};

app.openapi(createRoute({
  operationId: "dashboard.resources.purchase_orders.list",
  permission: { allOf: [INVENTORY_VIEW, PRODUCTS_VIEW_COSTS] },
  when: "Use when an ERP syncs purchase orders to suppliers page by page by updatedAt, costs in minor units.",
  method: "get",
  path: "/purchase-orders",
  tags: [TAG],
  summary: "List purchase orders, least recently updated first",
  description: "Purchase orders to suppliers as webhooks carry them (PurchaseOrderResource), in (updatedAt, id) order, money in minor units of `currency`. Start a sync with updatedSince and follow nextCursor.",
  request: {
    query: z.object({
      ...resourcePageQueryWith(50, 20),
      status: z.enum(PURCHASE_ORDER_STATUSES).optional().openapi({ description: "Only purchase orders in this status." }),
      supplierId: z.string().min(1).max(128).optional(),
      locationId: z.string().min(1).max(128).optional().openapi({ description: "Only purchase orders arriving at this location." }),
    }),
  },
  responses: {
    200: jsonResponse("A page of purchase orders", successEnvelope(z.object({ purchaseOrders: z.array(PurchaseOrderResource), nextCursor: nextCursorSchema }))),
  },
}), async (c) => {
  const query = c.req.valid("query");
  const db = c.get("db");
  const where: SQL[] = [];
  if (query.status) where.push(eq(purchaseOrders.status, query.status));
  if (query.supplierId) where.push(eq(purchaseOrders.supplierId, query.supplierId));
  if (query.locationId) where.push(eq(purchaseOrders.destinationLocationId, query.locationId));
  if (query.updatedSince) where.push(gte(sql`${purchaseOrders.updatedAt}`, epochSeconds(query.updatedSince)));
  const order = updatedOrder(purchaseOrders.updatedAt, purchaseOrders.id);
  const page = await resourcePage({
    order,
    cursor: query.cursor,
    limit: query.limit,
    where,
    ids: (fields, condition, limit) => db.select(fields).from(purchaseOrders).where(condition).orderBy(...keysetOrderBy(order)).limit(limit).all(),
    load: (ids) => readPurchaseOrderRepresentations(db, ids),
  });
  return ok(c, { purchaseOrders: page.items, nextCursor: page.nextCursor });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.purchase_orders.get",
  permission: INVENTORY_VIEW,
  appPermission: PRODUCTS_VIEW_COSTS,
  when: "Use when reading one purchase order with its lines, what arrived and what it cost.",
  method: "get",
  path: "/purchase-orders/{id}",
  tags: [TAG],
  summary: "Get a purchase order",
  description: "The purchase order as webhooks carry it (its lines with ordered and received quantities and unit costs in minor units of `currency`), with names, totals, notes, receipts and the `actions` open next.",
  request: { params: idParam },
  responses: { 200: jsonResponse("The purchase order", purchaseOrderEnvelope) },
}), async (c) => ok(c, purchaseOrderAnswer(c, await getPurchaseOrder(c.get("db"), c.req.valid("param").id))));

app.openapi(createRoute({
  operationId: "dashboard.resources.purchase_orders.create",
  permission: { allOf: [INVENTORY_MANAGE, PRODUCTS_VIEW_COSTS] },
  when: "Use when ordering or buying more goods from a supplier or factory at a cost each, to arrive on a date: creates a draft purchase order.",
  method: "post",
  path: "/purchase-orders",
  tags: [TAG],
  summary: "Create a draft purchase order",
  description: `A draft to a supplier, in the store currency. Lines are live physical SKUs, each once, at most ${PURCHASE_ORDER_MAX_LINES}; the destination is the default location when omitted. Nothing is incoming until purchase_orders.mark_ordered.`,
  request: {
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(z.object({
      ...purchaseOrderHeaderInput,
      destinationLocationId: z.string().trim().min(1).max(128).optional().openapi({ description: "Where the goods arrive (an active location); the default location when omitted." }),
      lines: z.array(purchaseOrderLineInput).max(PURCHASE_ORDER_MAX_LINES).optional(),
    }).strict()),
  },
  responses: { 201: jsonResponse("The purchase order", purchaseOrderEnvelope) },
  errors: [409],
}), async (c) => created(c, purchaseOrderAnswer(c, await createPurchaseOrder(c.get("db"), c.req.valid("json"), actorId(c)))));

app.openapi(createRoute({
  operationId: "dashboard.resources.purchase_orders.update",
  permission: { allOf: [INVENTORY_MANAGE, PRODUCTS_VIEW_COSTS] },
  agent: { revision: "required" },
  when: "Use when editing a purchase order's supplier, dates, reference, notes, charges or a draft's lines.",
  method: "patch",
  path: "/purchase-orders/{id}",
  tags: [TAG],
  summary: "Edit a purchase order",
  description: "Changes the fields sent at the revision read. A draft takes any change (`lines` replaces its lines); once ordered only the supplier, expected date, reference, shipping, other costs and tax change. Money is minor units of the purchase order's `currency`.",
  request: {
    params: idParam,
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(z.object({
      expectedRevision,
      ...purchaseOrderHeaderInput,
      destinationLocationId: z.string().trim().min(1).max(128).optional().openapi({ description: "Drafts only: where the goods arrive." }),
      lines: z.array(purchaseOrderLineInput).max(PURCHASE_ORDER_MAX_LINES).optional().openapi({ description: "Drafts only: replaces every line." }),
    }).strict()),
  },
  responses: { 200: jsonResponse("The purchase order", purchaseOrderEnvelope) },
  errors: [409],
}), async (c) => ok(c, purchaseOrderAnswer(c, await updatePurchaseOrder(c.get("db"), c.req.valid("param").id, c.req.valid("json")))));

app.openapi(createRoute({
  operationId: "dashboard.resources.purchase_orders.mark_ordered",
  permission: INVENTORY_MANAGE,
  appPermission: PRODUCTS_VIEW_COSTS,
  agent: { revision: "required" },
  when: "Use when a draft purchase order was sent to the supplier, so its units become incoming.",
  method: "post",
  path: "/purchase-orders/{id}/mark-ordered",
  tags: [TAG],
  summary: "Mark a draft purchase order as ordered",
  description: "The order went to the supplier: its lines become incoming stock at the destination and can no longer change.",
  request: { params: idParam, headers: idempotencyKeyHeaderSchema, body: jsonBody(revisionBody) },
  responses: { 200: jsonResponse("The purchase order", purchaseOrderEnvelope) },
  errors: [409],
}), async (c) => ok(c, purchaseOrderAnswer(c, await markPurchaseOrderOrdered(c.get("db"), c.req.valid("param").id, c.req.valid("json").expectedRevision))));

const receiptLines = (max: number) => z.array(z.object({
  lineId: z.string().trim().min(1).max(128).openapi({ description: "The line's `id` in the representation." }),
  quantity: z.number().int().min(1).max(1_000_000),
}).strict()).min(1).max(max);
const countedRevision = z.number().int().min(1).optional().openapi({ description: "The revision the units were counted against: a receipt booked since is refused with 409. Left out, the receipt is booked whatever happened since." });

app.openapi(createRoute({
  operationId: "dashboard.resources.purchase_orders.receive",
  permission: INVENTORY_MANAGE,
  appPermission: PRODUCTS_VIEW_COSTS,
  // Moving a SKU's unit cost writes a cost: only for those who see them.
  optionPermissions: { updateCost: PRODUCTS_VIEW_COSTS },
  agent: { idempotency: "required" },
  when: "Use when goods ordered from a supplier arrived: receives the units that came in good order into stock (damaged ones are left out).",
  method: "post",
  path: "/purchase-orders/{id}/receive",
  tags: [TAG],
  summary: "Receive stock on a purchase order",
  description: "Books what arrived at the destination in one atomic write: a ledger `received` movement per SKU with its stock version, the receipt's unit costs and the new status. `updateCost` moves each SKU's unit cost to the weighted average of its on-hand units and the received ones, which bring their share of the order's shipping and other costs (spread by line value; not its tax). One Idempotency-Key receives once: a repeat returns the first result and moves nothing.",
  request: {
    params: idParam,
    headers: stockCommandHeaders,
    body: jsonBody(z.object({
      lines: receiptLines(PURCHASE_ORDER_MAX_LINES),
      updateCost: z.boolean().default(false),
      acceptExtra: z.boolean().optional().openapi({ description: "Take units beyond the ordered quantity too. Ask the person first: without it a receipt of more than is still to come is refused (409 `quantity_exceeds_open`)." }),
      expectedRevision: countedRevision,
    }).strict()),
  },
  responses: { 200: jsonResponse("The purchase order", purchaseOrderEnvelope) },
  errors: [409],
}), async (c) => {
  const db = c.get("db");
  const id = c.req.valid("param").id;
  const operationKey = await scopedRequestKey(c, "dashboard.resources.purchase_orders.receive", c.req.valid("header")["idempotency-key"]);
  const body = c.req.valid("json");
  // A scanner reads no costs, so it can't ask: its receipt moves them when its staff member may see them.
  await receivePurchaseOrder(db, id, { ...body, updateCost: body.updateCost || c.get("scannerMovesCosts") === true, operationKey }, actorId(c));
  return ok(c, purchaseOrderAnswer(c, await getPurchaseOrder(db, id)));
});

app.openapi(createRoute({
  operationId: "dashboard.resources.purchase_orders.cancel",
  permission: INVENTORY_MANAGE,
  appPermission: PRODUCTS_VIEW_COSTS,
  // Cancelling a document is a write (what was received stays): agents still confirm it.
  agent: { confirmation: "required", revision: "required" },
  when: "Use when cancelling the rest of a purchase order to a supplier (not a customer order).",
  method: "post",
  path: "/purchase-orders/{id}/cancel",
  tags: [TAG],
  summary: "Cancel a purchase order",
  description: "Stops what is still to come; units already received stay in stock.",
  request: { params: idParam, headers: idempotencyKeyHeaderSchema, body: jsonBody(revisionBody) },
  responses: { 200: jsonResponse("The purchase order", purchaseOrderEnvelope) },
  errors: [409],
}), async (c) => ok(c, purchaseOrderAnswer(c, await cancelPurchaseOrder(c.get("db"), c.req.valid("param").id, c.req.valid("json").expectedRevision))));

// ─── Transfers ───────────────────────────────────────────────────────────────

/** A transfer as its page reads it. */
export const InventoryTransferDetailResource = EVENT_REPRESENTATION_SCHEMAS.inventory_transfer.extend({
  displayNumber: z.string().openapi({ description: "`T1001`." }),
  status: z.enum(INVENTORY_TRANSFER_STATUSES),
  origin: documentLocation,
  destination: documentLocation,
  notes: documentNotes,
  quantity: z.number().int().openapi({ description: "Units on the transfer, every line." }),
  receivedQuantity: z.number().int(),
  returnedQuantity: z.number().int(),
  lostQuantity: z.number().int().openapi({ description: "Shipped, never arrived, and written off when the transfer was cancelled." }),
  inTransitQuantity: z.number().int().openapi({ description: "Shipped, not yet received or returned: out of both locations and of stock." }),
  createdBy: z.string().nullable(),
  lines: z.array(EVENT_REPRESENTATION_SCHEMAS.inventory_transfer.shape.lines.element.extend({ ...documentLineNames, inTransitQuantity: z.number().int() })),
  activity: z.array(z.object({
    ...documentStep,
    kind: z.enum(INVENTORY_TRANSFER_MOVEMENT_KINDS),
    currency: z.string().optional().openapi({ description: "`lose` only: the store currency its lines' costs are in." }),
    lines: z.array(z.object({ lineId: z.string(), variantId: z.string(), sku: z.string(), quantity: z.number().int(), locationId: z.string(), unitCostMinor: z.number().int().nullable().optional().openapi({ description: "`lose` only: what each unit had cost. Left out for a caller who may not see costs." }) })),
  })).openapi({ description: "Each shipment, receipt, return and loss, the first one first." }),
  actions: inventoryTransferActionsSchema,
}).openapi("InventoryTransferDetailResource");

const transferEnvelope = successEnvelope(z.object({ transfer: InventoryTransferDetailResource }));
const transferAnswer = async (c: Context, id: string) => ({ transfer: presentCosts(c, await getTransfer(c.get("db"), id)) });

const transferLineInput = z.object({
  variantId: z.string().trim().min(1).max(128),
  quantity: z.number().int().min(1).max(1_000_000),
}).strict();
const locationId = (description: string) => z.string().trim().min(1).max(128).openapi({ description });

/**
 * A location's transfers, from or to it, in (updatedAt, id) order: one walk
 * of the origin index and one of the destination index (an OR of the two
 * would sort the table), merged. A transfer has two different locations, so
 * no id is in both.
 */
async function transfersAtLocation(db: Database, locationId: string, fields: ResourceRowFields, condition: SQL | undefined, limit: number): Promise<{ id: string; updatedAt: number }[]> {
  const order = updatedOrder(inventoryTransfers.updatedAt, inventoryTransfers.id);
  const arm = (column: typeof inventoryTransfers.originLocationId | typeof inventoryTransfers.destinationLocationId) => db.select(fields)
    .from(inventoryTransfers).where(and(eq(column, locationId), condition)).orderBy(...keysetOrderBy(order)).limit(limit);
  const [from, to] = await db.batch([arm(inventoryTransfers.originLocationId), arm(inventoryTransfers.destinationLocationId)]);
  return [...from, ...to]
    .sort((left, right) => left.updatedAt - right.updatedAt || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
    .slice(0, limit);
}

app.openapi(createRoute({
  operationId: "dashboard.resources.inventory_transfers.list",
  permission: INVENTORY_VIEW,
  when: "Use when an ERP syncs stock transfers between locations page by page by updatedAt.",
  method: "get",
  path: "/inventory-transfers",
  tags: [TAG],
  summary: "List stock transfers, least recently updated first",
  description: "Transfers between locations as webhooks carry them (InventoryTransferResource), in (updatedAt, id) order. Start a sync with updatedSince and follow nextCursor.",
  request: {
    query: z.object({
      ...resourcePageQueryWith(50, 20),
      status: z.enum(INVENTORY_TRANSFER_STATUSES).optional().openapi({ description: "Only transfers in this status." }),
      locationId: z.string().min(1).max(128).optional().openapi({ description: "Only transfers from or to this location." }),
    }),
  },
  responses: { 200: jsonResponse("A page of transfers", successEnvelope(z.object({ transfers: z.array(InventoryTransferResource), nextCursor: nextCursorSchema }))) },
}), async (c) => {
  const query = c.req.valid("query");
  const db = c.get("db");
  const where: SQL[] = [];
  if (query.status) where.push(eq(inventoryTransfers.status, query.status));
  if (query.updatedSince) where.push(gte(sql`${inventoryTransfers.updatedAt}`, epochSeconds(query.updatedSince)));
  const order = updatedOrder(inventoryTransfers.updatedAt, inventoryTransfers.id);
  const page = await resourcePage({
    order,
    cursor: query.cursor,
    limit: query.limit,
    where,
    ids: (fields, condition, limit) => query.locationId
      ? transfersAtLocation(db, query.locationId, fields, condition, limit)
      : db.select(fields).from(inventoryTransfers).where(condition).orderBy(...keysetOrderBy(order)).limit(limit).all(),
    load: (ids) => readInventoryTransferRepresentations(db, ids),
  });
  return ok(c, { transfers: page.items, nextCursor: page.nextCursor });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.inventory_transfers.get",
  permission: INVENTORY_VIEW,
  when: "Use when reading one stock transfer with its lines and progress.",
  method: "get",
  path: "/inventory-transfers/{id}",
  tags: [TAG],
  summary: "Get a stock transfer",
  description: "The transfer as webhooks carry it (its lines with shipped, received and returned quantities), with names, notes, activity and the `actions` open next.",
  request: { params: idParam },
  responses: { 200: jsonResponse("The transfer", transferEnvelope) },
}), async (c) => ok(c, await transferAnswer(c, c.req.valid("param").id)));

app.openapi(createRoute({
  operationId: "dashboard.resources.inventory_transfers.create",
  permission: INVENTORY_MANAGE,
  when: "Use when moving stock between shops, branches or a warehouse: creates the draft transfer, then ship and receive it.",
  method: "post",
  path: "/inventory-transfers",
  tags: [TAG],
  summary: "Create a draft stock transfer",
  description: `Between two different active locations; lines are live physical SKUs, each once, at most ${INVENTORY_TRANSFER_MAX_LINES}. Nothing moves until inventory_transfers.ship.`,
  request: {
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(z.object({
      originLocationId: locationId("Where the units leave from."),
      destinationLocationId: locationId("Where they arrive."),
      expectedOn: dateOnly.nullable().optional().openapi({ description: "Expected arrival date (YYYY-MM-DD)." }),
      reference: optionalText(100),
      notes: optionalText(2000),
      lines: z.array(transferLineInput).max(INVENTORY_TRANSFER_MAX_LINES).optional(),
    }).strict()),
  },
  responses: { 201: jsonResponse("The transfer", transferEnvelope) },
  errors: [409],
}), async (c) => created(c, { transfer: await createTransfer(c.get("db"), c.req.valid("json"), actorId(c)) }));

app.openapi(createRoute({
  operationId: "dashboard.resources.inventory_transfers.update",
  permission: INVENTORY_MANAGE,
  agent: { revision: "required" },
  when: "Use when editing a draft stock transfer's lines, locations, date, reference or notes.",
  method: "patch",
  path: "/inventory-transfers/{id}",
  tags: [TAG],
  summary: "Edit a draft stock transfer",
  description: "Drafts only: changes the fields sent at the revision read; `lines` replaces every line.",
  request: {
    params: idParam,
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(z.object({
      expectedRevision,
      originLocationId: locationId("Where the units leave from.").optional(),
      destinationLocationId: locationId("Where they arrive.").optional(),
      expectedOn: dateOnly.nullable().optional(),
      reference: optionalText(100),
      notes: optionalText(2000),
      lines: z.array(transferLineInput).max(INVENTORY_TRANSFER_MAX_LINES).optional(),
    }).strict()),
  },
  responses: { 200: jsonResponse("The transfer", transferEnvelope) },
  errors: [409],
}), async (c) => ok(c, { transfer: await updateTransfer(c.get("db"), c.req.valid("param").id, c.req.valid("json")) }));

app.openapi(createRoute({
  operationId: "dashboard.resources.inventory_transfers.ship",
  permission: INVENTORY_MANAGE,
  agent: { idempotency: "required", revision: "required" },
  when: "Use when a draft stock transfer leaves the origin location (units go in transit).",
  method: "post",
  path: "/inventory-transfers/{id}/ship",
  tags: [TAG],
  summary: "Ship a stock transfer",
  description: "Every line leaves the origin in one atomic write (ledger `transfer_out` movements). Units in transit are out of both locations and of the SKU's stock, so buyers cannot buy them. Refused before writing when the origin lacks a line's units or they are committed to orders.",
  request: { params: idParam, headers: stockCommandHeaders, body: jsonBody(revisionBody) },
  responses: { 200: jsonResponse("The transfer", transferEnvelope) },
  errors: [409],
}), async (c) => {
  const id = c.req.valid("param").id;
  const operationKey = await scopedRequestKey(c, "dashboard.resources.inventory_transfers.ship", c.req.valid("header")["idempotency-key"]);
  await shipTransfer(c.get("db"), id, { ...c.req.valid("json"), operationKey }, actorId(c));
  return ok(c, await transferAnswer(c, id));
});

app.openapi(createRoute({
  operationId: "dashboard.resources.inventory_transfers.receive",
  permission: INVENTORY_MANAGE,
  agent: { idempotency: "required" },
  when: "Use when transferred units arrived at the destination location.",
  method: "post",
  path: "/inventory-transfers/{id}/receive",
  tags: [TAG],
  summary: "Receive units of a stock transfer",
  description: "Books some or all in-transit units at the destination (ledger `transfer_in` movements) in one atomic write. One Idempotency-Key receives once: a repeat returns the first result and moves nothing.",
  request: {
    params: idParam,
    headers: stockCommandHeaders,
    body: jsonBody(z.object({ lines: receiptLines(INVENTORY_TRANSFER_MAX_LINES), expectedRevision: countedRevision }).strict()),
  },
  responses: { 200: jsonResponse("The transfer", transferEnvelope) },
  errors: [409],
}), async (c) => {
  const id = c.req.valid("param").id;
  const operationKey = await scopedRequestKey(c, "dashboard.resources.inventory_transfers.receive", c.req.valid("header")["idempotency-key"]);
  await receiveTransfer(c.get("db"), id, { ...c.req.valid("json"), operationKey }, actorId(c));
  return ok(c, await transferAnswer(c, id));
});

app.openapi(createRoute({
  operationId: "dashboard.resources.inventory_transfers.cancel",
  permission: INVENTORY_MANAGE,
  agent: { confirmation: "required", idempotency: "required", revision: "required" },
  when: "Use when cancelling a stock transfer: units in transit go back to the origin, or are written off as lost.",
  method: "post",
  path: "/inventory-transfers/{id}/cancel",
  tags: [TAG],
  summary: "Cancel a stock transfer",
  description: "A draft just closes. One in transit ends in one atomic write: every unit still on the road returns to the origin (ledger `transfer_in` there), or with `lost` is written off at its cost and goes back on sale nowhere (ledger `transfer_lost`).",
  request: {
    params: idParam,
    headers: stockCommandHeaders,
    body: jsonBody(revisionBody.extend({ lost: z.boolean().optional().openapi({ description: "The units still in transit are gone: write them off instead of returning them to the origin." }) })),
  },
  responses: { 200: jsonResponse("The transfer", transferEnvelope) },
  errors: [409],
}), async (c) => {
  const id = c.req.valid("param").id;
  const operationKey = await scopedRequestKey(c, "dashboard.resources.inventory_transfers.cancel", c.req.valid("header")["idempotency-key"]);
  await cancelTransfer(c.get("db"), id, { ...c.req.valid("json"), operationKey }, actorId(c));
  return ok(c, await transferAnswer(c, id));
});

export { app as adminResourceInventoryRoutes };
