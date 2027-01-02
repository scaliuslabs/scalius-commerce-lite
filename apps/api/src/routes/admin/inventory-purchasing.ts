// The dashboard's own part of purchasing: each list screen's one read (by page,
// with its counts), and what no app does (archiving a supplier, deleting a
// draft, a purchase order as CSV). Reading, writing and moving a supplier, a
// purchase order or a transfer is resources-inventory.ts, for the dashboard too.

import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import {
  archiveSupplier,
  buildPurchaseOrderCsv,
  buildPurchaseOrderPaper,
  deletePurchaseOrder,
  deleteTransfer,
  listPurchaseOrders,
  listPurchaseOrdersQuerySchema,
  listSuppliers,
  listSuppliersQuerySchema,
  listTransfers,
  listTransfersQuerySchema,
  unarchiveSupplier,
} from "@scalius/core/modules/inventory";
import { ok } from "../../utils/api-response";
import { jsonResponse, paginationSchema, successEnvelope } from "../../schemas/responses";
import { InventoryTransferDetailResource, presentCosts, PurchaseOrderDetailResource, supplierEnvelope, supplierResource, SupplierResource } from "./resources-inventory";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { readLetterhead } from "@scalius/core/modules/notifications";
import type { Context } from "hono";
import { baseLanguage } from "@scalius/shared/locale-format";
import { staffLanguage } from "../../plugins/providers/runtime";
import { storeTimeZoneOf } from "../../utils/store-time-zone";

const TAG = "Admin - Inventory";
const idParam = z.object({ id: z.string().trim().min(1).max(100) });
const named = z.object({ id: z.string(), name: z.string() });
const draftDeleted = jsonResponse("Draft deleted", successEnvelope(z.object({ id: z.string(), deleted: z.literal(true) })));
const deleteQuery = z.object({ expectedRevision: z.coerce.number().int().min(1) });

// ─── Suppliers ──────────────────────────────────────────────────────────

export const adminSupplierRoutes = adminRouter();

adminSupplierRoutes.openapi(createRoute({
  method: "get",
  path: "/",
  operationId: "dashboard.inventory_suppliers.list",
  permission: PERMISSIONS.INVENTORY_VIEW,
  when: "Use when listing or searching suppliers.",
  tags: [TAG],
  summary: "List suppliers",
  description: "Active suppliers by name (archived ones with status=archived or all). Searches name, contact, phone and email.",
  request: { query: listSuppliersQuerySchema },
  responses: { 200: jsonResponse("Suppliers", successEnvelope(z.object({ suppliers: z.array(SupplierResource), pagination: paginationSchema }))) },
  onlyErrors: [],
}), async (c) => {
  const { suppliers, pagination } = await listSuppliers(c.get("db"), c.req.valid("query"));
  return ok(c, { suppliers: suppliers.map(supplierResource), pagination });
});

adminSupplierRoutes.openapi(createRoute({
  method: "post",
  path: "/{id}/archive",
  operationId: "dashboard.inventory_suppliers.archive",
  permission: PERMISSIONS.INVENTORY_MANAGE,
  agent: { risk: "destructive" },
  when: "Use when retiring a supplier.",
  tags: [TAG],
  summary: "Archive a supplier",
  description: "Refused while purchase orders are still expected from the supplier.",
  request: { params: idParam },
  responses: { 200: jsonResponse("Supplier archived", supplierEnvelope) },
  onlyErrors: [404, 409],
}), async (c) => ok(c, { supplier: supplierResource(await archiveSupplier(c.get("db"), c.req.valid("param").id)) }));

adminSupplierRoutes.openapi(createRoute({
  method: "post",
  path: "/{id}/unarchive",
  operationId: "dashboard.inventory_suppliers.unarchive",
  permission: PERMISSIONS.INVENTORY_MANAGE,
  when: "Use when reactivating an archived supplier.",
  tags: [TAG],
  summary: "Make an archived supplier active again",
  request: { params: idParam },
  responses: { 200: jsonResponse("Supplier active", supplierEnvelope) },
  onlyErrors: [404],
}), async (c) => ok(c, { supplier: supplierResource(await unarchiveSupplier(c.get("db"), c.req.valid("param").id)) }));

// ─── Purchase orders ────────────────────────────────────────────────────

/** A purchase order's row in the list: the document without what only its page shows. */
const PurchaseOrderRow = PurchaseOrderDetailResource.pick({
  id: true, number: true, displayNumber: true, status: true, expectedOn: true, reference: true, currency: true, quantity: true, receivedQuantity: true, openQuantity: true,
  subtotalMinor: true, totalMinor: true, revision: true, orderedAt: true, receivedAt: true, cancelledAt: true, createdAt: true, updatedAt: true, actions: true,
}).extend({ supplier: named.nullable(), destination: named });

export const adminPurchaseOrderRoutes = adminRouter();

adminPurchaseOrderRoutes.openapi(createRoute({
  method: "get",
  path: "/",
  operationId: "dashboard.purchase_orders.list",
  permission: PERMISSIONS.INVENTORY_VIEW,
  when: "Use when listing purchase orders to suppliers.",
  tags: [TAG],
  summary: "List purchase orders",
  description: "Newest first. status=open lists ordered and partially received ones. q searches the number (PO1001), reference, supplier, SKU and barcode.",
  request: { query: listPurchaseOrdersQuerySchema },
  responses: { 200: jsonResponse("Purchase orders", successEnvelope(z.object({ purchaseOrders: z.array(PurchaseOrderRow), pagination: paginationSchema }))) },
  onlyErrors: [],
}), async (c) => ok(c, presentCosts(c, await listPurchaseOrders(c.get("db"), c.req.valid("query")))));

adminPurchaseOrderRoutes.openapi(createRoute({
  method: "delete",
  path: "/{id}",
  operationId: "dashboard.purchase_orders.delete",
  permission: PERMISSIONS.INVENTORY_MANAGE,
  agent: { risk: "destructive", revision: "required" },
  when: "Use when deleting a draft purchase order.",
  tags: [TAG],
  summary: "Delete a draft purchase order",
  description: "Drafts only; an ordered purchase order is cancelled instead.",
  request: { params: idParam, query: deleteQuery },
  responses: { 200: draftDeleted },
  onlyErrors: [404, 409],
}), async (c) => ok(c, await deletePurchaseOrder(c.get("db"), c.req.valid("param").id, c.req.valid("query").expectedRevision)));

adminPurchaseOrderRoutes.openapi(createRoute({
  method: "get",
  path: "/{id}/export",
  operationId: "dashboard.purchase_orders.export",
  permission: { allOf: [PERMISSIONS.INVENTORY_VIEW, PERMISSIONS.PRODUCTS_VIEW_COSTS] },
  agent: {
    batch: "forbidden",
    artifact: {
      mediaTypes: ["text/csv", "text/html"],
      disposition: "attachment",
      filenamePolicy: "content-disposition",
      maxArtifactBytes: 1024 * 1024,
      delivery: "authenticated-handle",
    },
  },
  when: "Use when downloading a purchase order as CSV, or printing it for the supplier (format html).",
  tags: [TAG],
  summary: "Download a purchase order as CSV or as the paper for its supplier",
  request: {
    params: idParam,
    query: z.object({
      format: z.enum(["csv", "html"]).optional().openapi({ description: "csv (default) for a spreadsheet; html for the letter to the supplier, under the store's letterhead and with where to deliver, without the staff's notes" }),
    }),
  },
  responses: { 200: { description: "Purchase order CSV or printable HTML", content: { "text/csv": { schema: z.string() }, "text/html": { schema: z.string() } } } },
  onlyErrors: [404],
}), async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const artifact = c.req.valid("query").format === "html" ? await purchaseOrderPaper(c, id) : await buildPurchaseOrderCsv(db, id);
  // Its one picture is the store's own logo.
  if (artifact.contentType.startsWith("text/html")) c.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src https: http:");
  c.header("Content-Type", artifact.contentType);
  c.header("Content-Disposition", `attachment; filename="${artifact.filename}"`);
  c.header("Content-Length", String(artifact.byteLength));
  c.header("X-Content-Type-Options", "nosniff");
  return c.body(artifact.body);
});

/** The letter to the supplier, in the staff member's language, under the store's letterhead. */
async function purchaseOrderPaper(c: Context<{ Bindings: Env }>, id: string) {
  const db = c.get("db");
  const { business, accent, country } = await readLetterhead(db);
  return buildPurchaseOrderPaper(db, id, { letterhead: business, accent, language: baseLanguage(staffLanguage(c.req.raw)) === "bn" ? "bn" : "en", country, timeZone: storeTimeZoneOf(c.env) });
}

// ─── Transfers ──────────────────────────────────────────────────────────

/** A transfer's row in the list: the document without what only its page shows. */
const TransferRow = InventoryTransferDetailResource.pick({
  id: true, number: true, displayNumber: true, status: true, expectedOn: true, reference: true, quantity: true, receivedQuantity: true, returnedQuantity: true, lostQuantity: true,
  inTransitQuantity: true, revision: true, shippedAt: true, receivedAt: true, cancelledAt: true, createdAt: true, updatedAt: true, actions: true,
}).extend({ origin: named, destination: named });

export const adminTransferRoutes = adminRouter();

adminTransferRoutes.openapi(createRoute({
  method: "get",
  path: "/",
  operationId: "dashboard.inventory_transfers.list",
  permission: PERMISSIONS.INVENTORY_VIEW,
  when: "Use when listing stock transfers between locations.",
  tags: [TAG],
  summary: "List transfers between locations",
  description: "Newest first. status=open lists in-transit and partially received ones; locationId matches the origin or destination.",
  request: { query: listTransfersQuerySchema },
  responses: { 200: jsonResponse("Transfers", successEnvelope(z.object({ transfers: z.array(TransferRow), pagination: paginationSchema }))) },
  onlyErrors: [],
}), async (c) => ok(c, await listTransfers(c.get("db"), c.req.valid("query"))));

adminTransferRoutes.openapi(createRoute({
  method: "delete",
  path: "/{id}",
  operationId: "dashboard.inventory_transfers.delete",
  permission: PERMISSIONS.INVENTORY_MANAGE,
  agent: { risk: "destructive", revision: "required" },
  when: "Use when deleting a draft stock transfer.",
  tags: [TAG],
  summary: "Delete a draft transfer",
  request: { params: idParam, query: deleteQuery },
  responses: { 200: draftDeleted },
  onlyErrors: [404, 409],
}), async (c) => ok(c, await deleteTransfer(c.get("db"), c.req.valid("param").id, c.req.valid("query").expectedRevision)));
