import { and, asc, eq, ne, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { cashAtDoorMinor } from "@scalius/shared/cash-at-door";
import { fromMinor, toMinor } from "@scalius/shared/money";
import { orderDueMinor } from "@scalius/shared/order-due";
import { cashDuePlace } from "@scalius/shared/order-payment-methods";

import { isDatabaseError, CONSTRAINT_KINDS, type Database } from "@scalius/database/client";
import {
  deliveryProviders,
  deliveryShipments,
  orderFulfillments,
  orderItems,
  currentLineEntries,
  invoiceIssueCommands,
  invoiceSequences,
  orderInvoices,
  orders,
  productVariants,
  ShipmentStatus,
} from "@scalius/database/schema";
import {
  AppError,
  ConflictError,
  NotFoundError,
  ServiceUnavailableError,
  ValidationError,
} from "@scalius/core/errors";
import { foldBuyerOrderLines, orderLineOrder, unitsLeftSql, writeOrderRows } from "../../order-kernel";
import { readLetterhead } from "../../notifications";
import { readInvoiceOrderSource, readInvoiceOrderToday } from "./order-reader";
import { INVOICE_RENDER_VERSION, type InvoicePaymentToday } from "./document";
import {
  INVOICE_SNAPSHOT_SCHEMA_VERSION,
  formatInvoiceNumber,
  hashInvoiceContent,
  invoiceSnapshotToDocument,
  parseStoredInvoice,
  snapshotInvoiceOrder,
  stableInvoiceStringify,
  validateInvoiceBusinessInfo,
  type InvoiceDocument,
  type StoredInvoiceSnapshot,
} from "./snapshot";

export type { InvoiceOrderItemSnapshot, InvoiceOrderSnapshot } from "./document";
export { formatInvoiceNumber, type InvoiceDocument } from "./snapshot";

const INVOICE_SEQUENCE_KEY = "default";
const ISSUE_RETRY_LIMIT = 4;

export interface IssueInvoiceInput {
  operationKey: string;
  expectedOrderVersion: number;
}

async function readIssuedByOrder(db: Database, orderId: string) {
  return db
    .select({ snapshot: orderInvoices.snapshot, contentHash: orderInvoices.contentHash })
    .from(orderInvoices)
    .where(eq(orderInvoices.orderId, orderId))
    .get();
}

async function readIssuedById(db: Database, invoiceId: string) {
  return db
    .select({ snapshot: orderInvoices.snapshot, contentHash: orderInvoices.contentHash })
    .from(orderInvoices)
    .where(eq(orderInvoices.id, invoiceId))
    .get();
}

export async function buildInvoiceIssueRequestHash(
  orderId: string,
  expectedOrderVersion: number,
): Promise<string> {
  return hashInvoiceContent(
    stableInvoiceStringify({ orderId, expectedOrderVersion }),
  );
}

async function readCommand(db: Database, operationKey: string) {
  return db
    .select({
      requestHash: invoiceIssueCommands.requestHash,
      invoiceId: invoiceIssueCommands.invoiceId,
    })
    .from(invoiceIssueCommands)
    .where(eq(invoiceIssueCommands.operationKey, operationKey))
    .get();
}

async function resolveCommandReplay(
  db: Database,
  operationKey: string,
  expectedHash: string,
): Promise<InvoiceDocument | null> {
  const command = await readCommand(db, operationKey);
  if (!command) return null;
  if (command.requestHash !== expectedHash) {
    throw new AppError(422, "idempotency_key_reused", "This invoice request key was already used for a different request. Use a new key.");
  }
  const issued = await readIssuedById(db, command.invoiceId);
  if (!issued) {
    throw new ServiceUnavailableError("Invoice issuance evidence is incomplete.");
  }
  return parseStoredInvoice(issued);
}

async function consumeOperationForIssuedInvoice(params: {
  db: Database;
  orderId: string;
  operationKey: string;
  requestHash: string;
  actorId: string | null;
}): Promise<InvoiceDocument> {
  const issuedRow = await params.db
    .select({
      id: orderInvoices.id,
      snapshot: orderInvoices.snapshot,
      contentHash: orderInvoices.contentHash,
    })
    .from(orderInvoices)
    .where(eq(orderInvoices.orderId, params.orderId))
    .get();
  if (!issuedRow) throw new NotFoundError("Invoice not found");
  try {
    await params.db.insert(invoiceIssueCommands).values({
      id: `iic_${nanoid(20)}`,
      operationKey: params.operationKey,
      requestHash: params.requestHash,
      orderId: params.orderId,
      invoiceId: issuedRow.id,
      actorId: params.actorId,
    });
  } catch (error) {
    if (!isDatabaseError(error, CONSTRAINT_KINDS)) throw error;
    const replay = await resolveCommandReplay(
      params.db,
      params.operationKey,
      params.requestHash,
    );
    if (replay) return replay;
    throw error;
  }
  return parseStoredInvoice(issuedRow);
}

/** What is paid and what is due now. An invoice issued before the buyer paid says so when it is printed after. */
function paymentToday(order: NonNullable<Awaited<ReturnType<typeof readInvoiceOrderToday>>>): InvoicePaymentToday {
  const dueMinor = orderDueMinor(order);
  return {
    status: order.paymentStatus,
    paidMinor: order.paidAmountMinor,
    dueMinor,
    duePlace: cashDuePlace({ ...order, due: dueMinor }),
    collectMinor: cashAtDoorMinor(order),
  };
}

/** The order's own state beside its invoice: nothing is due on a cancelled or returned order, nor for items that came back unpaid, whatever the invoice froze. */
async function orderToday(db: Database, orderId: string, order: Awaited<ReturnType<typeof readInvoiceOrderToday>>, decimalPlaces: number): Promise<Pick<InvoiceDocument, "orderClosedAs" | "payment" | "deliveryNote" | "returnedNotCharged" | "returnedToRefund">> {
  const closed = order?.status === "cancelled" || order?.status === "returned" ? order.status : null;
  const returnedMinor = order && !closed ? order.returnedMinor : 0;
  return {
    ...(returnedMinor > 0 ? { returnedNotCharged: fromMinor(returnedMinor, decimalPlaces) } : {}),
    ...(order && !closed && order.returnOwedMinor > 0 ? { returnedToRefund: fromMinor(order.returnOwedMinor, decimalPlaces) } : {}),
    ...(closed ? { orderClosedAs: closed } : {}),
    ...(order ? { payment: paymentToday(order) } : {}),
    ...(order?.notes?.trim() ? { deliveryNote: order.notes.trim() } : {}),
  };
}

/**
 * What only the packing slip prints, by line: its SKU, the units refunds keep
 * in the store and, while something is still left to pack, those an earlier
 * parcel took. Such a slip is of the rest, which no parcel has yet; one of an
 * order with nothing left names the parcels that carry it. Read today, as the
 * issued invoice never changes.
 */
async function slipToday(db: Database, orderId: string): Promise<Pick<InvoiceDocument, "skus" | "refundedUnits" | "sentUnits" | "parcels">> {
  // The document's rows: a kit's item split into two lines is one, under the first one's id.
  const lines = foldBuyerOrderLines(await db
    .select({
      id: orderItems.id, variantId: orderItems.variantId, quantity: orderItems.quantity, properties: currentLineEntries, unitPriceMinor: orderItems.unitPriceMinor,
      // As sold; a line older than that record has its variant's code of today.
      sku: sql<string | null>`COALESCE(${orderItems.sku}, ${productVariants.sku})`,
      sent: orderItems.fulfilledQuantity, left: unitsLeftSql(),
    })
    .from(orderItems)
    .leftJoin(productVariants, eq(productVariants.id, orderItems.variantId))
    .where(eq(orderItems.orderId, orderId))
    .orderBy(...orderLineOrder()), { sum: ["sent", "left"] });
  const units = (pick: (line: (typeof lines)[number]) => number) => {
    const some = lines.flatMap((line) => pick(line) > 0 ? [{ itemId: line.id, quantity: pick(line) }] : []);
    return some.length > 0 ? some : undefined;
  };
  const leftToPack = lines.some((line) => line.left > 0);
  const skus = lines.flatMap((line) => line.sku ? [{ itemId: line.id, sku: line.sku }] : []);
  const refundedUnits = units((line) => line.quantity - line.sent - line.left);
  const sentUnits = leftToPack ? units((line) => line.sent) : undefined;
  const parcels = leftToPack || !lines.some((line) => line.sent > 0) ? [] : await parcelsOf(db, orderId);
  return {
    ...(skus.length > 0 ? { skus } : {}),
    ...(refundedUnits ? { refundedUnits } : {}),
    ...(sentUnits ? { sentUnits } : {}),
    ...(parcels.length > 0 ? { parcels } : {}),
  };
}

/**
 * The order's parcels, the first one first: those whose hand-over stands and
 * whose courier did not call them off. Both are asked, for its word comes
 * first and does not always take the hand-over back (an order that is over).
 */
async function parcelsOf(db: Database, orderId: string): Promise<NonNullable<InvoiceDocument["parcels"]>> {
  const rows = await db
    .select({
      providerType: deliveryShipments.providerType,
      providerName: deliveryProviders.name,
      courierName: deliveryShipments.courierName,
      trackingId: deliveryShipments.trackingId,
      externalId: deliveryShipments.externalId,
    })
    .from(orderFulfillments)
    .innerJoin(deliveryShipments, eq(deliveryShipments.id, orderFulfillments.shipmentId))
    .leftJoin(deliveryProviders, eq(deliveryProviders.id, deliveryShipments.providerId))
    .where(and(eq(orderFulfillments.orderId, orderId), eq(orderFulfillments.status, "active"), ne(deliveryShipments.status, ShipmentStatus.CANCELLED)))
    .orderBy(asc(orderFulfillments.createdAt), asc(orderFulfillments.id));
  // A courier that gives no tracking number still knows the parcel by its own.
  return rows.map(({ externalId, trackingId, ...carrier }) => ({ ...carrier, number: trackingId?.trim() || externalId }));
}

export async function getInvoiceDocument(
  db: Database,
  orderId: string,
): Promise<InvoiceDocument | null> {
  const issued = await readIssuedByOrder(db, orderId);
  if (issued) {
    // Keep the issued snapshot fixed; annotate later refunds in its currency, and what the order is now.
    const document = await parseStoredInvoice(issued);
    const [today, { accent }] = await Promise.all([readInvoiceOrderToday(db, orderId), readLetterhead(db)]);
    const decimals = document.order.currencyDecimalPlaces;
    const laterMinor = Number(today?.refundedMinor ?? 0) - toMinor(document.order.refundedAmount ?? 0, decimals);
    return {
      ...document,
      accent,
      ...(laterMinor > 0 ? { refundedSinceIssue: fromMinor(laterMinor, decimals) } : {}),
      ...await orderToday(db, orderId, today, decimals),
      ...await slipToday(db, orderId),
    };
  }

  const [order, { business: businessInfo, accent }] = await Promise.all([
    readInvoiceOrderSource(db, orderId),
    readLetterhead(db),
  ]);
  if (!order) return null;
  return {
    status: "draft",
    order: snapshotInvoiceOrder(order),
    invoiceNumber: null,
    invoiceNum: null,
    businessInfo,
    accent,
    issuedAt: null,
    contentHash: null,
    renderVersion: INVOICE_RENDER_VERSION,
    orderVersion: order.version,
    ...await orderToday(db, orderId, await readInvoiceOrderToday(db, orderId), order.currencyDecimalPlaces),
    ...await slipToday(db, orderId),
  };
}

async function attemptIssueInvoice(params: {
  db: Database;
  orderId: string;
  input: IssueInvoiceInput;
  actorId: string | null;
  operationKey: string;
  requestHash: string;
}): Promise<InvoiceDocument | null> {
  const [order, { business: rawBusinessInfo }, sequence] = await Promise.all([
    readInvoiceOrderSource(params.db, params.orderId),
    readLetterhead(params.db),
    params.db
      .select({ currentValue: invoiceSequences.currentValue })
      .from(invoiceSequences)
      .where(eq(invoiceSequences.key, INVOICE_SEQUENCE_KEY))
      .get(),
  ]);
  if (!order) throw new NotFoundError("Order not found");
  if (order.deletedAt != null) {
    throw new ConflictError("Deleted orders cannot issue invoices.");
  }
  if (order.version !== params.input.expectedOrderVersion) {
    throw new ConflictError(
      "Order changed while the invoice was being prepared. Reload and try again.",
    );
  }
  if (!sequence) {
    throw new ServiceUnavailableError("Invoice number sequence is not initialized.");
  }

  const businessInfo = validateInvoiceBusinessInfo(rawBusinessInfo);
  const invoiceNumber = sequence.currentValue + 1;
  const issuedAt = Math.floor(Date.now() / 1000);
  const invoiceId = `inv_${nanoid(20)}`;
  const formattedNumber = formatInvoiceNumber(
    businessInfo.invoicePrefix,
    invoiceNumber,
  );
  const invoiceSnapshot: StoredInvoiceSnapshot = {
    schemaVersion: INVOICE_SNAPSHOT_SCHEMA_VERSION,
    renderVersion: INVOICE_RENDER_VERSION,
    invoiceNumber,
    formattedNumber,
    prefix: businessInfo.invoicePrefix,
    issuedAt,
    businessInfo,
    order: snapshotInvoiceOrder(order),
  };
  const snapshot = stableInvoiceStringify(invoiceSnapshot);
  const contentHash = await hashInvoiceContent(snapshot);
  const noExistingInvoice = sql`NOT EXISTS (
    SELECT 1 FROM ${orderInvoices}
    WHERE ${orderInvoices.orderId} = ${params.orderId}
  )`;

  const invoiceInsert = params.db.insert(orderInvoices).select(
    params.db
      .select({
        id: sql<string>`${invoiceId}`.as("id"),
        orderId: orders.id,
        invoiceNumber: sql<number>`${invoiceNumber}`.as("invoice_number"),
        prefix: sql<string>`${businessInfo.invoicePrefix}`.as("prefix"),
        formattedNumber: sql<string>`${formattedNumber}`.as("formatted_number"),
        orderVersion: orders.version,
        snapshot: sql<string>`${snapshot}`.as("snapshot"),
        contentHash: sql<string>`${contentHash}`.as("content_hash"),
        renderVersion: sql<string>`${INVOICE_RENDER_VERSION}`.as("render_version"),
        issuedBy: sql<string | null>`${params.actorId}`.as("issued_by"),
        issuedAt: sql<number>`${issuedAt}`.as("issued_at"),
        createdAt: sql<number>`${issuedAt}`.as("created_at"),
      })
      .from(orders)
      .innerJoin(invoiceSequences, eq(invoiceSequences.key, INVOICE_SEQUENCE_KEY))
      .where(and(
        eq(orders.id, params.orderId),
        eq(orders.version, params.input.expectedOrderVersion),
        eq(invoiceSequences.currentValue, sequence.currentValue),
        noExistingInvoice,
      )),
  ).returning({ id: orderInvoices.id });
  const invoiceExists = sql`EXISTS (
    SELECT 1 FROM ${orderInvoices}
    WHERE ${orderInvoices.id} = ${invoiceId}
  )`;
  const commandInsert = params.db.insert(invoiceIssueCommands).select(
    params.db
      .select({
        id: sql<string>`${`iic_${nanoid(20)}`}`.as("id"),
        operationKey: sql<string>`${params.operationKey}`.as("operation_key"),
        requestHash: sql<string>`${params.requestHash}`.as("request_hash"),
        orderId: orderInvoices.orderId,
        invoiceId: orderInvoices.id,
        actorId: sql<string | null>`${params.actorId}`.as("actor_id"),
        createdAt: sql<number>`${issuedAt}`.as("created_at"),
      })
      .from(orderInvoices)
      .where(eq(orderInvoices.id, invoiceId)),
  ).returning({ id: invoiceIssueCommands.id });
  const orderUpdate = params.db.update(orders).set({
    version: params.input.expectedOrderVersion + 1,
    updatedAt: sql`unixepoch()`,
  }).where(and(
    eq(orders.id, params.orderId),
    eq(orders.version, params.input.expectedOrderVersion),
    invoiceExists,
  )).returning({ id: orders.id });
  const sequenceUpdate = params.db.update(invoiceSequences).set({
    currentValue: invoiceNumber,
    updatedAt: sql`unixepoch()`,
  }).where(and(
    eq(invoiceSequences.key, INVOICE_SEQUENCE_KEY),
    eq(invoiceSequences.currentValue, sequence.currentValue),
    invoiceExists,
  )).returning({ key: invoiceSequences.key });

  try {
    const results = await writeOrderRows(params.db, params.orderId, [invoiceInsert, commandInsert, orderUpdate, sequenceUpdate]) as { id?: string; key?: string }[][];
    if (results.every((rows) => rows.length > 0)) {
      return invoiceSnapshotToDocument(invoiceSnapshot, contentHash);
    }
  } catch (error) {
    if (!isDatabaseError(error, CONSTRAINT_KINDS)) throw error;
  }

  const replay = await resolveCommandReplay(
    params.db,
    params.operationKey,
    params.requestHash,
  );
  if (replay) return replay;
  const existing = await readIssuedByOrder(params.db, params.orderId);
  if (existing) {
    return consumeOperationForIssuedInvoice({
      db: params.db,
      orderId: params.orderId,
      operationKey: params.operationKey,
      requestHash: params.requestHash,
      actorId: params.actorId,
    });
  }
  return null;
}

export async function issueInvoice(
  db: Database,
  orderId: string,
  input: IssueInvoiceInput,
  actorId: string | null,
): Promise<InvoiceDocument> {
  const operationKey = input.operationKey.trim();
  if (operationKey.length < 8 || operationKey.length > 200) {
    throw new ValidationError("Invoice operation key must be between 8 and 200 characters.");
  }
  if (!Number.isInteger(input.expectedOrderVersion) || input.expectedOrderVersion < 1) {
    throw new ValidationError("Expected order version must be a positive integer.");
  }
  const expectedHash = await buildInvoiceIssueRequestHash(
    orderId,
    input.expectedOrderVersion,
  );
  const replay = await resolveCommandReplay(db, operationKey, expectedHash);
  if (replay) return replay;
  const existing = await readIssuedByOrder(db, orderId);
  if (existing) {
    return consumeOperationForIssuedInvoice({
      db,
      orderId,
      operationKey,
      requestHash: expectedHash,
      actorId,
    });
  }

  for (let attempt = 0; attempt < ISSUE_RETRY_LIMIT; attempt += 1) {
    const result = await attemptIssueInvoice({
      db,
      orderId,
      input,
      actorId,
      operationKey,
      requestHash: expectedHash,
    });
    if (result) return result;
  }
  throw new ConflictError(
    "Invoice number allocation changed concurrently. Reload and try again.",
  );
}
