// Admin OpenAPI routes for purchasing and transfers (migration 0109):
// suppliers, purchase orders (create, edit, order, receive, cancel, export)
// and transfers between locations (create, edit, ship, receive, cancel).
// Reads need inventory.view; writes inventory.manage (RBAC route map).
// Purchase-order money (unit costs, totals, shipping, tax) is left out for
// callers without products.view_costs. Stock commands (receive, ship, cancel
// in transit) require an Idempotency-Key; edits and status changes require
// the document's current revision.

import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import type { Context } from "hono";
import {
  archiveSupplier,
  buildPurchaseOrderCsv,
  cancelPurchaseOrder,
  cancelTransfer,
  createPurchaseOrder,
  createPurchaseOrderSchema,
  createSupplier,
  createTransfer,
  createTransferSchema,
  deletePurchaseOrder,
  deleteTransfer,
  getPurchaseOrder,
  getSupplier,
  getTransfer,
  inventoryOperationKeySchema,
  listPurchaseOrders,
  listSuppliers,
  listTransfers,
  markPurchaseOrderOrdered,
  PURCHASE_ORDER_MAX_LINES,
  purchaseOrderReceiptWithoutCosts,
  purchaseOrderSummaryWithoutCosts,
  purchaseOrderWithoutCosts,
  receivePurchaseOrder,
  type PurchaseOrderDetail,
  type PurchaseOrderReceiptResult,
  type PurchaseOrderSummary,
  receiveTransfer,
  shipTransfer,
  supplierInputSchema,
  unarchiveSupplier,
  updatePurchaseOrder,
  updatePurchaseOrderSchema,
  updateSupplier,
  updateSupplierSchema,
  updateTransfer,
  updateTransferSchema,
  INVENTORY_TRANSFER_MAX_LINES,
} from "@scalius/core/modules/inventory";
import {
  INVENTORY_TRANSFER_STATUSES,
  INVENTORY_TRANSFER_MOVEMENT_KINDS,
  PURCHASE_ORDER_STATUSES,
  SUPPLIER_STATUSES,
} from "@scalius/database/schema";
import { ForbiddenError, ValidationError } from "../../utils/api-error";
import { principalIdempotencyKey } from "./idempotency-key";
import { ok } from "../../utils/api-response";
import {
  conflictResponse,
  errorResponses,
  jsonBody,
  jsonResponse,
  paginationSchema,
  successEnvelope,
} from "../../schemas/responses";
import { nullableTimestampSchema, timestampSchema } from "../../schemas/timestamps";
import { costsVisible } from "./cost-access";
import { requestActorId } from "./request-actor";
import { majorMoney } from "@scalius/shared/money-field";
import { inventoryTransferActionsSchema, purchaseOrderActionsSchema } from "../../schemas/record-actions";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const TAG = "Admin - Inventory";

// "View product costs": purchase-order money is shown only with it.
const presentOrder = (c: Context, order: PurchaseOrderDetail) => costsVisible(c) ? order : purchaseOrderWithoutCosts(order);
const presentSummary = (c: Context, summary: PurchaseOrderSummary) =>
  costsVisible(c) ? summary : purchaseOrderSummaryWithoutCosts(summary);
const presentReceipt = (c: Context, result: PurchaseOrderReceiptResult) =>
  costsVisible(c) ? result : purchaseOrderReceiptWithoutCosts(result);
/** Left out of the response without products.view_costs. */
const costField = <T extends z.ZodTypeAny>(schema: T, description: string) =>
  majorMoney(schema).optional().openapi({ description: `${description}. Left out without the View product costs permission.` });

const idempotencyHeaders = z.object({
  "idempotency-key": inventoryOperationKeySchema.optional().openapi({
    description: "Retry key for this stock command. May replace body.operationKey; if both are sent they must match.",
  }),
});

/** The stock command's key from the header or the body (they must match), scoped to the caller and operation. */
function operationKeyFrom(c: Context, operationId: string, header: string | undefined, body: string | undefined): Promise<string> {
  return principalIdempotencyKey(c, operationId, header, body, "operationKey");
}

const revisionBody = z.object({
  expectedRevision: z.number().int().min(1).openapi({ description: "The document's current revision" }),
});

// ─── Suppliers ──────────────────────────────────────────────────────────

const supplierSchema = z.object({
  id: z.string(),
  name: z.string(),
  contactName: z.string().nullable(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  notes: z.string().nullable(),
  status: z.enum(SUPPLIER_STATUSES),
  version: z.number().int(),
  openPurchaseOrders: z.number().int().openapi({ description: "Purchase orders still expected from this supplier" }),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});
const supplierEnvelope = successEnvelope(supplierSchema);
const supplierParams = z.object({ supplierId: z.string().trim().min(1).max(100) });

export const adminSupplierRoutes = adminRouter();

adminSupplierRoutes.openapi(createRoute({
  method: "get",
  path: "/",
  operationId: "dashboard.inventory_suppliers.list",
  // =============================================
  // Suppliers, purchase orders and transfers (0109): read with
  // inventory.view, write with inventory.manage. Purchase-order money is
  // left out of reads without products.view_costs; the writes that set it
  // (drafting, editing) and the supplier export need it too.
  // =============================================
  permission: PERMISSIONS.INVENTORY_VIEW,
  // Suppliers (0109).
  when: "Use when listing or searching suppliers.",
  tags: [TAG],
  summary: "List suppliers",
  description: "Active suppliers by name (archived ones with status=archived or all). Searches name, contact, phone and email.",
  request: {
    query: z.object({
      q: z.string().trim().max(120).optional(),
      status: z.enum([...SUPPLIER_STATUSES, "all"]).optional().default("active"),
      page: z.coerce.number().int().min(1).max(10_000).optional().default(1),
      limit: z.coerce.number().int().min(1).max(100).optional().default(50),
    }),
  },
  responses: { 200: jsonResponse("Suppliers", successEnvelope(z.object({ suppliers: z.array(supplierSchema), pagination: paginationSchema }))) },
}), async (c) => ok(c, await listSuppliers(c.get("db"), c.req.valid("query"))));

adminSupplierRoutes.openapi(createRoute({
  method: "post",
  path: "/",
  operationId: "dashboard.inventory_suppliers.create",
  permission: PERMISSIONS.INVENTORY_MANAGE,
  when: "Use when adding a supplier or vendor you buy stock from.",
  tags: [TAG],
  summary: "Add a supplier",
  request: { body: jsonBody(supplierInputSchema) },
  responses: { 200: jsonResponse("Supplier added", supplierEnvelope), 400: errorResponses[400] },
}), async (c) => ok(c, await createSupplier(c.get("db"), c.req.valid("json"))));

adminSupplierRoutes.openapi(createRoute({
  method: "get",
  path: "/{supplierId}",
  operationId: "dashboard.inventory_suppliers.get",
  permission: PERMISSIONS.INVENTORY_VIEW,
  when: "Use when reading one supplier's details.",
  tags: [TAG],
  summary: "Get a supplier",
  request: { params: supplierParams },
  responses: { 200: jsonResponse("Supplier", supplierEnvelope), 404: errorResponses[404] },
}), async (c) => ok(c, await getSupplier(c.get("db"), c.req.valid("param").supplierId)));

adminSupplierRoutes.openapi(createRoute({
  method: "patch",
  path: "/{supplierId}",
  operationId: "dashboard.inventory_suppliers.update",
  permission: PERMISSIONS.INVENTORY_MANAGE,
  agent: { revision: "required" },
  when: "Use when editing a supplier's contact details.",
  tags: [TAG],
  summary: "Edit a supplier",
  description: "Replaces the supplier's details; expectedVersion must be its current version.",
  request: { params: supplierParams, body: jsonBody(updateSupplierSchema) },
  responses: { 200: jsonResponse("Supplier saved", supplierEnvelope), 400: errorResponses[400], 404: errorResponses[404], 409: conflictResponse },
}), async (c) => ok(c, await updateSupplier(c.get("db"), c.req.valid("param").supplierId, c.req.valid("json"))));

adminSupplierRoutes.openapi(createRoute({
  method: "post",
  path: "/{supplierId}/archive",
  operationId: "dashboard.inventory_suppliers.archive",
  permission: PERMISSIONS.INVENTORY_MANAGE,
  agent: { risk: "destructive" },
  when: "Use when retiring a supplier.",
  tags: [TAG],
  summary: "Archive a supplier",
  description: "Refused while purchase orders are still expected from the supplier.",
  request: { params: supplierParams },
  responses: { 200: jsonResponse("Supplier archived", supplierEnvelope), 404: errorResponses[404], 409: conflictResponse },
}), async (c) => ok(c, await archiveSupplier(c.get("db"), c.req.valid("param").supplierId)));

adminSupplierRoutes.openapi(createRoute({
  method: "post",
  path: "/{supplierId}/unarchive",
  operationId: "dashboard.inventory_suppliers.unarchive",
  permission: PERMISSIONS.INVENTORY_MANAGE,
  when: "Use when reactivating an archived supplier.",
  tags: [TAG],
  summary: "Make an archived supplier active again",
  request: { params: supplierParams },
  responses: { 200: jsonResponse("Supplier active", supplierEnvelope), 404: errorResponses[404] },
}), async (c) => ok(c, await unarchiveSupplier(c.get("db"), c.req.valid("param").supplierId)));

// ─── Purchase orders ────────────────────────────────────────────────────

const poStatus = z.enum(PURCHASE_ORDER_STATUSES);
const purchaseOrderSummarySchema = z.object({
  id: z.string(),
  number: z.number().int(),
  displayNumber: z.string().openapi({ description: "PO1001" }),
  status: poStatus,
  supplier: z.object({ id: z.string(), name: z.string() }).nullable(),
  destination: z.object({ id: z.string(), name: z.string() }),
  expectedOn: z.string().nullable().openapi({ description: "Expected arrival date (YYYY-MM-DD)" }),
  reference: z.string().nullable(),
  currencyCode: z.string(),
  lineCount: z.number().int(),
  quantity: z.number().int(),
  receivedQuantity: z.number().int(),
  subtotal: costField(z.number(), "Σ quantity × unit cost, major units"),
  total: costField(z.number(), "Subtotal + shipping + other costs + tax"),
  revision: z.number().int(),
  orderedAt: nullableTimestampSchema,
  receivedAt: nullableTimestampSchema,
  cancelledAt: nullableTimestampSchema,
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  actions: purchaseOrderActionsSchema,
});

const purchaseOrderDetailSchema = purchaseOrderSummarySchema.extend({
  supplier: z.object({
    id: z.string(),
    name: z.string(),
    status: z.string(),
    phone: z.string().nullable(),
    email: z.string().nullable(),
    contactName: z.string().nullable(),
  }).nullable(),
  destination: z.object({ id: z.string(), name: z.string(), code: z.string(), status: z.string() }),
  notes: z.string().nullable(),
  shipping: costField(z.number(), "Shipping charged by the supplier"),
  otherCosts: costField(z.number(), "Other charges"),
  tax: costField(z.number(), "Tax charged by the supplier"),
  createdBy: z.string().nullable(),
  lines: z.array(z.object({
    id: z.string(),
    variantId: z.string(),
    productId: z.string(),
    productName: z.string().nullable(),
    sku: z.string(),
    barcode: z.string().nullable(),
    optionLabel: z.string().nullable(),
    retired: z.boolean().openapi({ description: "The SKU was removed from its product" }),
    position: z.number().int(),
    quantity: z.number().int(),
    receivedQuantity: z.number().int(),
    openQuantity: z.number().int(),
    unitCost: costField(z.number(), "Unit cost on this purchase order"),
    lineTotal: costField(z.number(), "Quantity × unit cost"),
    currentCost: costField(z.number().nullable(), "The SKU's unit cost now"),
  })),
  receipts: z.array(z.object({
    operationKey: z.string(),
    createdAt: timestampSchema,
    /** The staff member's name, an app's id, "Former admin" or "System": `actorType` says which. */
    actorName: z.string(),
    actorType: z.enum(["system", "admin", "former_admin", "app"]),
    lines: z.array(z.object({
      lineId: z.string(),
      variantId: z.string(),
      sku: z.string(),
      quantity: z.number().int(),
      unitCost: costField(z.number(), "Unit cost received"),
      costBefore: costField(z.number().nullable(), "The SKU's unit cost before the receipt"),
      costAfter: costField(z.number().nullable(), "The SKU's unit cost after the receipt"),
      costUpdated: z.boolean(),
    })),
  })),
});
const purchaseOrderEnvelope = successEnvelope(purchaseOrderDetailSchema.openapi("PurchaseOrder"));
const poParams = z.object({ purchaseOrderId: z.string().trim().min(1).max(100) });

export const adminPurchaseOrderRoutes = adminRouter();

adminPurchaseOrderRoutes.openapi(createRoute({
  method: "get",
  path: "/",
  operationId: "dashboard.purchase_orders.list",
  permission: PERMISSIONS.INVENTORY_VIEW,
  // Purchase orders (0109). Receiving moves stock under an operation key;
  // edits and status changes carry the document revision.
  when: "Use when listing purchase orders to suppliers.",
  tags: [TAG],
  summary: "List purchase orders",
  description: "Newest first. status=open lists ordered and partially received ones. q searches the number (PO1001), reference, supplier, SKU and barcode.",
  request: {
    query: z.object({
      q: z.string().trim().max(120).optional(),
      status: z.enum([...PURCHASE_ORDER_STATUSES, "open", "all"]).optional().default("all"),
      supplierId: z.string().trim().min(1).max(100).optional(),
      locationId: z.string().trim().min(1).max(100).optional(),
      page: z.coerce.number().int().min(1).max(10_000).optional().default(1),
      limit: z.coerce.number().int().min(1).max(100).optional().default(50),
    }),
  },
  responses: {
    200: jsonResponse("Purchase orders", successEnvelope(z.object({ purchaseOrders: z.array(purchaseOrderSummarySchema), pagination: paginationSchema }))),
  },
}), async (c) => {
  const result = await listPurchaseOrders(c.get("db"), c.req.valid("query"));
  return ok(c, { ...result, purchaseOrders: result.purchaseOrders.map((summary) => presentSummary(c, summary)) });
});

adminPurchaseOrderRoutes.openapi(createRoute({
  method: "post",
  path: "/",
  operationId: "dashboard.purchase_orders.create",
  permission: { allOf: [PERMISSIONS.INVENTORY_MANAGE, PERMISSIONS.PRODUCTS_VIEW_COSTS] },
  when: "Use when ordering or buying more goods from a supplier or factory at a cost each, to arrive on a date: creates a draft purchase order.",
  tags: [TAG],
  summary: "Create a draft purchase order",
  description: `Lines are live physical SKUs, each once, at most ${PURCHASE_ORDER_MAX_LINES}; costs are major units. The destination is the default location when omitted.`,
  request: { body: jsonBody(createPurchaseOrderSchema) },
  responses: { 200: jsonResponse("Draft created", purchaseOrderEnvelope), 400: errorResponses[400], 404: errorResponses[404] },
}), async (c) => ok(c, presentOrder(c, await createPurchaseOrder(c.get("db"), c.req.valid("json"), requestActorId(c)))));

adminPurchaseOrderRoutes.openapi(createRoute({
  method: "get",
  path: "/{purchaseOrderId}",
  operationId: "dashboard.purchase_orders.get",
  permission: PERMISSIONS.INVENTORY_VIEW,
  when: "Use when reading one purchase order with its lines and receipts.",
  tags: [TAG],
  summary: "Get a purchase order with its lines and receipts",
  request: { params: poParams },
  responses: { 200: jsonResponse("Purchase order", purchaseOrderEnvelope), 404: errorResponses[404] },
}), async (c) => ok(c, presentOrder(c, await getPurchaseOrder(c.get("db"), c.req.valid("param").purchaseOrderId))));

adminPurchaseOrderRoutes.openapi(createRoute({
  method: "put",
  path: "/{purchaseOrderId}",
  operationId: "dashboard.purchase_orders.update",
  permission: { allOf: [PERMISSIONS.INVENTORY_MANAGE, PERMISSIONS.PRODUCTS_VIEW_COSTS] },
  agent: { revision: "required" },
  when: "Use when editing a purchase order.",
  tags: [TAG],
  summary: "Edit a purchase order",
  description: "A draft takes any change (sent lines replace its lines). Once ordered only the supplier, expected date, reference, notes, shipping, other costs and tax change. expectedRevision must be current.",
  request: { params: poParams, body: jsonBody(updatePurchaseOrderSchema) },
  responses: {
    200: jsonResponse("Purchase order saved", purchaseOrderEnvelope),
    400: errorResponses[400],
    404: errorResponses[404],
    409: conflictResponse,
  },
}), async (c) => ok(c, presentOrder(c, await updatePurchaseOrder(c.get("db"), c.req.valid("param").purchaseOrderId, c.req.valid("json")))));

adminPurchaseOrderRoutes.openapi(createRoute({
  method: "post",
  path: "/{purchaseOrderId}/order",
  operationId: "dashboard.purchase_orders.mark_ordered",
  permission: PERMISSIONS.INVENTORY_MANAGE,
  agent: { revision: "required" },
  when: "Use when a draft purchase order was sent to the supplier.",
  tags: [TAG],
  summary: "Mark a draft purchase order as ordered",
  description: "Its lines become incoming stock at the destination and can no longer change.",
  request: { params: poParams, body: jsonBody(revisionBody) },
  responses: {
    200: jsonResponse("Purchase order ordered", purchaseOrderEnvelope),
    400: errorResponses[400],
    404: errorResponses[404],
    409: conflictResponse,
  },
}), async (c) => ok(c, presentOrder(c, await markPurchaseOrderOrdered(c.get("db"), c.req.valid("param").purchaseOrderId, c.req.valid("json").expectedRevision))));

const receiptResultSchema = z.object({
  purchaseOrderId: z.string(),
  displayNumber: z.string(),
  status: poStatus,
  revision: z.number().int(),
  locationId: z.string(),
  costUpdated: z.boolean(),
  lines: z.array(z.object({
    lineId: z.string(),
    variantId: z.string(),
    sku: z.string(),
    quantity: z.number().int(),
    movementId: z.string(),
    unitCost: costField(z.number(), "Unit cost received"),
    costBefore: costField(z.number().nullable(), "The SKU's unit cost before the receipt"),
    costAfter: costField(z.number().nullable(), "The SKU's unit cost after the receipt"),
    stockAfter: z.number().int().openapi({ description: "The SKU's on-hand across every location after the receipt" }),
  })),
});

adminPurchaseOrderRoutes.openapi(createRoute({
  method: "post",
  path: "/{purchaseOrderId}/receive",
  operationId: "dashboard.purchase_orders.receive",
  permission: PERMISSIONS.INVENTORY_MANAGE,
  agent: { idempotency: "required" },
  when: "Use when goods ordered from a supplier arrived: receives the units that came in good order into stock (damaged ones are left out).",
  tags: [TAG],
  summary: "Receive stock on a purchase order",
  description: "Books some or all of the open quantities at the PO's destination: one ledger `received` movement per SKU with its stock compare-and-set, the receipt's unit costs (cost history) and the new PO status, in one atomic write. updateCost moves each SKU's unit cost to the weighted average of its on-hand units and the received ones. An exact retry with the same Idempotency-Key replays the result.",
  request: {
    params: poParams,
    headers: idempotencyHeaders,
    body: jsonBody(z.object({
      operationKey: inventoryOperationKeySchema.optional(),
      lines: z.array(z.object({
        lineId: z.string().trim().min(1).max(100),
        quantity: z.number().int().min(1).max(1_000_000),
      })).min(1).max(PURCHASE_ORDER_MAX_LINES),
      updateCost: z.boolean().optional().default(false),
      expectedRevision: z.number().int().min(1).optional().openapi({ description: "The revision the units were counted against. A receipt someone else booked since refuses with 409; omit to book whatever happened since." }),
    })),
  },
  responses: {
    200: jsonResponse("Stock received", successEnvelope(receiptResultSchema)),
    400: errorResponses[400],
    404: errorResponses[404],
    409: conflictResponse,
  },
}), async (c) => {
  const { operationKey, ...body } = c.req.valid("json");
  // Moving a SKU's unit cost writes a cost: only for those who can see them.
  if (body.updateCost && !costsVisible(c)) {
    throw new ForbiddenError("Updating unit costs needs the View product costs permission.");
  }
  const key = await operationKeyFrom(c, "dashboard.purchase_orders.receive", c.req.valid("header")["idempotency-key"], operationKey);
  return ok(c, presentReceipt(c, await receivePurchaseOrder(c.get("db"), c.req.valid("param").purchaseOrderId, { ...body, operationKey: key }, requestActorId(c))));
});

adminPurchaseOrderRoutes.openapi(createRoute({
  method: "post",
  path: "/{purchaseOrderId}/cancel",
  operationId: "dashboard.purchase_orders.cancel",
  permission: PERMISSIONS.INVENTORY_MANAGE,
  // Cancelling closes a document (what was received stays): a write agents
  // confirm, the same gate on every alias of the command (command-aliases.test.ts).
  agent: { confirmation: "required", revision: "required" },
  when: "Use when cancelling a purchase order to a supplier (not a customer order).",
  tags: [TAG],
  summary: "Cancel a purchase order",
  description: "Stops what is still to come; units already received stay in stock.",
  request: { params: poParams, body: jsonBody(revisionBody) },
  responses: { 200: jsonResponse("Purchase order cancelled", purchaseOrderEnvelope), 404: errorResponses[404], 409: conflictResponse },
}), async (c) => ok(c, presentOrder(c, await cancelPurchaseOrder(c.get("db"), c.req.valid("param").purchaseOrderId, c.req.valid("json").expectedRevision))));

adminPurchaseOrderRoutes.openapi(createRoute({
  method: "delete",
  path: "/{purchaseOrderId}",
  operationId: "dashboard.purchase_orders.delete",
  permission: PERMISSIONS.INVENTORY_MANAGE,
  agent: { risk: "destructive", revision: "required" },
  when: "Use when deleting a draft purchase order.",
  tags: [TAG],
  summary: "Delete a draft purchase order",
  description: "Drafts only; an ordered purchase order is cancelled instead.",
  request: { params: poParams, query: z.object({ expectedRevision: z.coerce.number().int().min(1) }) },
  responses: {
    200: jsonResponse("Draft deleted", successEnvelope(z.object({ id: z.string(), deleted: z.literal(true) }))),
    404: errorResponses[404],
    409: conflictResponse,
  },
}), async (c) => ok(c, await deletePurchaseOrder(c.get("db"), c.req.valid("param").purchaseOrderId, c.req.valid("query").expectedRevision)));

adminPurchaseOrderRoutes.openapi(createRoute({
  method: "get",
  path: "/{purchaseOrderId}/export",
  operationId: "dashboard.purchase_orders.export",
  permission: { allOf: [PERMISSIONS.INVENTORY_VIEW, PERMISSIONS.PRODUCTS_VIEW_COSTS] },
  agent: {
    batch: "forbidden",
    artifact: {
      mediaTypes: ["text/csv"],
      disposition: "attachment",
      filenamePolicy: "content-disposition",
      maxArtifactBytes: 1024 * 1024,
      delivery: "authenticated-handle",
    },
  },
  when: "Use when downloading a purchase order as CSV.",
  tags: [TAG],
  summary: "Download a purchase order as CSV",
  request: { params: poParams },
  responses: { 200: { description: "Purchase order CSV attachment", content: { "text/csv": { schema: z.string() } } }, 404: errorResponses[404] },
}), async (c) => {
  const artifact = await buildPurchaseOrderCsv(c.get("db"), c.req.valid("param").purchaseOrderId);
  c.header("Content-Type", artifact.contentType);
  c.header("Content-Disposition", `attachment; filename="${artifact.filename}"`);
  c.header("Content-Length", String(artifact.byteLength));
  c.header("X-Content-Type-Options", "nosniff");
  return c.body(artifact.body);
});

// ─── Transfers ──────────────────────────────────────────────────────────

const transferStatus = z.enum(INVENTORY_TRANSFER_STATUSES);
const transferSummarySchema = z.object({
  id: z.string(),
  number: z.number().int(),
  displayNumber: z.string().openapi({ description: "T1001" }),
  status: transferStatus,
  origin: z.object({ id: z.string(), name: z.string() }),
  destination: z.object({ id: z.string(), name: z.string() }),
  expectedOn: z.string().nullable(),
  reference: z.string().nullable(),
  lineCount: z.number().int(),
  quantity: z.number().int(),
  receivedQuantity: z.number().int(),
  returnedQuantity: z.number().int(),
  inTransitQuantity: z.number().int().openapi({ description: "Shipped, not yet received or returned: out of both locations and of stock" }),
  revision: z.number().int(),
  shippedAt: nullableTimestampSchema,
  receivedAt: nullableTimestampSchema,
  cancelledAt: nullableTimestampSchema,
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  actions: inventoryTransferActionsSchema,
});
const locationRef = z.object({ id: z.string(), name: z.string(), code: z.string(), status: z.string() });
const transferDetailSchema = transferSummarySchema.extend({
  origin: locationRef,
  destination: locationRef,
  notes: z.string().nullable(),
  createdBy: z.string().nullable(),
  lines: z.array(z.object({
    id: z.string(),
    variantId: z.string(),
    productId: z.string(),
    productName: z.string().nullable(),
    sku: z.string(),
    barcode: z.string().nullable(),
    optionLabel: z.string().nullable(),
    retired: z.boolean(),
    position: z.number().int(),
    quantity: z.number().int(),
    shippedQuantity: z.number().int(),
    receivedQuantity: z.number().int(),
    returnedQuantity: z.number().int(),
    inTransitQuantity: z.number().int(),
  })),
  activity: z.array(z.object({
    operationKey: z.string(),
    kind: z.enum(INVENTORY_TRANSFER_MOVEMENT_KINDS),
    createdAt: timestampSchema,
    /** The staff member's name, an app's id, "Former admin" or "System": `actorType` says which. */
    actorName: z.string(),
    actorType: z.enum(["system", "admin", "former_admin", "app"]),
    lines: z.array(z.object({ lineId: z.string(), variantId: z.string(), sku: z.string(), quantity: z.number().int(), locationId: z.string() })),
  })),
});
const transferEnvelope = successEnvelope(transferDetailSchema.openapi("InventoryTransfer"));
const transferCommandSchema = z.object({
  transferId: z.string(),
  displayNumber: z.string(),
  kind: z.enum(INVENTORY_TRANSFER_MOVEMENT_KINDS),
  status: transferStatus,
  revision: z.number().int(),
  locationId: z.string().nullable(),
  lines: z.array(z.object({
    lineId: z.string(),
    variantId: z.string(),
    sku: z.string(),
    quantity: z.number().int(),
    movementId: z.string(),
    stockAfter: z.number().int(),
  })),
});
const transferParams = z.object({ transferId: z.string().trim().min(1).max(100) });
const keyBody = z.object({ operationKey: inventoryOperationKeySchema.optional() });

export const adminTransferRoutes = adminRouter();

adminTransferRoutes.openapi(createRoute({
  method: "get",
  path: "/",
  operationId: "dashboard.inventory_transfers.list",
  permission: PERMISSIONS.INVENTORY_VIEW,
  // Transfers between locations (0109): shipping, receiving and cancelling
  // in transit move stock under an operation key.
  when: "Use when listing stock transfers between locations.",
  tags: [TAG],
  summary: "List transfers between locations",
  description: "Newest first. status=open lists in-transit and partially received ones; locationId matches the origin or destination.",
  request: {
    query: z.object({
      q: z.string().trim().max(120).optional(),
      status: z.enum([...INVENTORY_TRANSFER_STATUSES, "open", "all"]).optional().default("all"),
      locationId: z.string().trim().min(1).max(100).optional(),
      page: z.coerce.number().int().min(1).max(10_000).optional().default(1),
      limit: z.coerce.number().int().min(1).max(100).optional().default(50),
    }),
  },
  responses: {
    200: jsonResponse("Transfers", successEnvelope(z.object({ transfers: z.array(transferSummarySchema), pagination: paginationSchema }))),
  },
}), async (c) => ok(c, await listTransfers(c.get("db"), c.req.valid("query"))));

adminTransferRoutes.openapi(createRoute({
  method: "post",
  path: "/",
  operationId: "dashboard.inventory_transfers.create",
  permission: PERMISSIONS.INVENTORY_MANAGE,
  when: "Use when moving stock between shops, branches or a warehouse: creates the draft transfer, then ship and receive it.",
  tags: [TAG],
  summary: "Create a draft transfer",
  description: `Between two different active locations; lines are live physical SKUs, each once, at most ${INVENTORY_TRANSFER_MAX_LINES}.`,
  request: { body: jsonBody(createTransferSchema) },
  responses: { 200: jsonResponse("Draft created", transferEnvelope), 400: errorResponses[400], 404: errorResponses[404] },
}), async (c) => ok(c, await createTransfer(c.get("db"), c.req.valid("json"), requestActorId(c))));

adminTransferRoutes.openapi(createRoute({
  method: "get",
  path: "/{transferId}",
  operationId: "dashboard.inventory_transfers.get",
  permission: PERMISSIONS.INVENTORY_VIEW,
  when: "Use when reading one stock transfer with its lines and progress.",
  tags: [TAG],
  summary: "Get a transfer with its lines and activity",
  request: { params: transferParams },
  responses: { 200: jsonResponse("Transfer", transferEnvelope), 404: errorResponses[404] },
}), async (c) => ok(c, await getTransfer(c.get("db"), c.req.valid("param").transferId)));

adminTransferRoutes.openapi(createRoute({
  method: "put",
  path: "/{transferId}",
  operationId: "dashboard.inventory_transfers.update",
  permission: PERMISSIONS.INVENTORY_MANAGE,
  agent: { revision: "required" },
  when: "Use when editing a draft stock transfer's lines or locations.",
  tags: [TAG],
  summary: "Edit a draft transfer",
  description: "Drafts only; sent lines replace its lines. expectedRevision must be current.",
  request: { params: transferParams, body: jsonBody(updateTransferSchema) },
  responses: { 200: jsonResponse("Transfer saved", transferEnvelope), 400: errorResponses[400], 404: errorResponses[404], 409: conflictResponse },
}), async (c) => ok(c, await updateTransfer(c.get("db"), c.req.valid("param").transferId, c.req.valid("json"))));

adminTransferRoutes.openapi(createRoute({
  method: "post",
  path: "/{transferId}/ship",
  operationId: "dashboard.inventory_transfers.ship",
  permission: PERMISSIONS.INVENTORY_MANAGE,
  agent: { idempotency: "required", revision: "required" },
  when: "Use when a draft stock transfer leaves the origin location (units go in transit).",
  tags: [TAG],
  summary: "Ship a transfer",
  description: "Every line leaves the origin in one atomic write (ledger `transfer_out` movements). Units in transit are out of both locations and of the SKU's stock, so buyers cannot buy them. Refused before writing when the origin lacks a line's units or they are committed to orders.",
  request: { params: transferParams, headers: idempotencyHeaders, body: jsonBody(keyBody.merge(revisionBody)) },
  responses: {
    200: jsonResponse("Transfer shipped", successEnvelope(transferCommandSchema)),
    400: errorResponses[400],
    404: errorResponses[404],
    409: conflictResponse,
  },
}), async (c) => {
  const { operationKey, expectedRevision } = c.req.valid("json");
  const key = await operationKeyFrom(c, "dashboard.inventory_transfers.ship", c.req.valid("header")["idempotency-key"], operationKey);
  return ok(c, await shipTransfer(c.get("db"), c.req.valid("param").transferId, { operationKey: key, expectedRevision }, requestActorId(c)));
});

adminTransferRoutes.openapi(createRoute({
  method: "post",
  path: "/{transferId}/receive",
  operationId: "dashboard.inventory_transfers.receive",
  permission: PERMISSIONS.INVENTORY_MANAGE,
  agent: { idempotency: "required" },
  when: "Use when transferred units arrived at the destination location.",
  tags: [TAG],
  summary: "Receive units of a transfer",
  description: "Books some or all in-transit units at the destination (ledger `transfer_in` movements) in one atomic write.",
  request: {
    params: transferParams,
    headers: idempotencyHeaders,
    body: jsonBody(keyBody.extend({
      lines: z.array(z.object({
        lineId: z.string().trim().min(1).max(100),
        quantity: z.number().int().min(1).max(1_000_000),
      })).min(1).max(INVENTORY_TRANSFER_MAX_LINES),
      expectedRevision: z.number().int().min(1).optional().openapi({ description: "The revision the units were counted against. A receipt someone else booked since refuses with 409; omit to book whatever happened since." }),
    })),
  },
  responses: {
    200: jsonResponse("Units received", successEnvelope(transferCommandSchema)),
    400: errorResponses[400],
    404: errorResponses[404],
    409: conflictResponse,
  },
}), async (c) => {
  const { operationKey, ...body } = c.req.valid("json");
  const key = await operationKeyFrom(c, "dashboard.inventory_transfers.receive", c.req.valid("header")["idempotency-key"], operationKey);
  return ok(c, await receiveTransfer(c.get("db"), c.req.valid("param").transferId, { ...body, operationKey: key }, requestActorId(c)));
});

adminTransferRoutes.openapi(createRoute({
  method: "post",
  path: "/{transferId}/cancel",
  operationId: "dashboard.inventory_transfers.cancel",
  permission: PERMISSIONS.INVENTORY_MANAGE,
  agent: { confirmation: "required", idempotency: "required", revision: "required" },
  when: "Use when cancelling a stock transfer; units in transit return to the origin.",
  tags: [TAG],
  summary: "Cancel a transfer",
  description: "A draft just closes. One in transit returns every unit still on the road to the origin (ledger `transfer_in` there) in one atomic write.",
  request: { params: transferParams, headers: idempotencyHeaders, body: jsonBody(keyBody.merge(revisionBody)) },
  responses: {
    200: jsonResponse("Transfer cancelled", successEnvelope(transferCommandSchema)),
    400: errorResponses[400],
    404: errorResponses[404],
    409: conflictResponse,
  },
}), async (c) => {
  const { operationKey, expectedRevision } = c.req.valid("json");
  const key = await operationKeyFrom(c, "dashboard.inventory_transfers.cancel", c.req.valid("header")["idempotency-key"], operationKey);
  return ok(c, await cancelTransfer(c.get("db"), c.req.valid("param").transferId, { operationKey: key, expectedRevision }, requestActorId(c)));
});

adminTransferRoutes.openapi(createRoute({
  method: "delete",
  path: "/{transferId}",
  operationId: "dashboard.inventory_transfers.delete",
  permission: PERMISSIONS.INVENTORY_MANAGE,
  agent: { risk: "destructive", revision: "required" },
  when: "Use when deleting a draft stock transfer.",
  tags: [TAG],
  summary: "Delete a draft transfer",
  request: { params: transferParams, query: z.object({ expectedRevision: z.coerce.number().int().min(1) }) },
  responses: {
    200: jsonResponse("Draft deleted", successEnvelope(z.object({ id: z.string(), deleted: z.literal(true) }))),
    404: errorResponses[404],
    409: conflictResponse,
  },
}), async (c) => ok(c, await deleteTransfer(c.get("db"), c.req.valid("param").transferId, c.req.valid("query").expectedRevision)));
