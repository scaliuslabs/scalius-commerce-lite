import { and, asc, eq, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { fromMinor, toMinor } from "@scalius/shared/money";

import { safeBatch, isDatabaseError, CONSTRAINT_KINDS, type Database } from "@scalius/database/client";
import {
  orderItems,
  invoiceIssueCommands,
  invoiceSequences,
  orderInvoices,
  orders,
} from "@scalius/database/schema";
import {
  AppError,
  ConflictError,
  NotFoundError,
  ServiceUnavailableError,
  ValidationError,
} from "@scalius/core/errors";
import { foldBuyerOrderLines, returnedNotChargedMinor, unitsKeptBackSql, unitsLeftSql } from "../../order-kernel";
import { getBusinessSettings } from "../../settings";
import { readInvoiceOrderSource, readInvoiceOrderToday } from "./order-reader";
import {
  INVOICE_RENDER_VERSION,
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

export {
  formatInvoiceNumber,
  type InvoiceDocument,
  type InvoiceOrderItemSnapshot,
  type InvoiceOrderSnapshot,
} from "./snapshot";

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

/** The order's own state beside its invoice: nothing is due on a cancelled or returned order, nor for items that came back unpaid, whatever the invoice froze. */
async function orderToday(db: Database, orderId: string, order: Awaited<ReturnType<typeof readInvoiceOrderToday>>, decimalPlaces: number): Promise<Pick<InvoiceDocument, "orderClosedAs" | "deliveryNote" | "returnedNotCharged" | "returnedToRefund">> {
  const closed = order?.status === "cancelled" || order?.status === "returned" ? order.status : null;
  const returnedMinor = order && !closed ? await returnedNotChargedMinor(db, orderId, order) : 0;
  return {
    ...(returnedMinor > 0 ? { returnedNotCharged: fromMinor(returnedMinor, decimalPlaces) } : {}),
    ...(order && !closed && order.returnOwedMinor > 0 ? { returnedToRefund: fromMinor(order.returnOwedMinor, decimalPlaces) } : {}),
    ...(closed ? { orderClosedAs: closed } : {}),
    ...(order?.notes?.trim() ? { deliveryNote: order.notes.trim() } : {}),
  };
}

/**
 * What the packing slip leaves out, by line: the units refunds keep in the
 * store and, while something is still left to pack, those an earlier parcel
 * took. Read today, as the issued invoice never changes.
 */
async function notToPack(db: Database, orderId: string): Promise<Pick<InvoiceDocument, "refundedUnits" | "sentUnits">> {
  // The document's rows: a kit's item split into two lines is one, under the first one's id.
  const lines = foldBuyerOrderLines(await db
    .select({
      id: orderItems.id, variantId: orderItems.variantId, quantity: orderItems.quantity, properties: orderItems.properties, unitPriceMinor: orderItems.unitPriceMinor,
      refunded: unitsKeptBackSql(), sent: orderItems.fulfilledQuantity, left: unitsLeftSql(),
    })
    .from(orderItems)
    .where(eq(orderItems.orderId, orderId))
    .orderBy(asc(orderItems.createdAt), asc(orderItems.id)), { sum: ["refunded", "sent", "left"] });
  const units = (pick: (line: (typeof lines)[number]) => number) => {
    const some = lines.flatMap((line) => pick(line) > 0 ? [{ itemId: line.id, quantity: pick(line) }] : []);
    return some.length > 0 ? some : undefined;
  };
  const refundedUnits = units((line) => line.refunded);
  const sentUnits = lines.some((line) => line.left > 0) ? units((line) => line.sent) : undefined;
  return { ...(refundedUnits ? { refundedUnits } : {}), ...(sentUnits ? { sentUnits } : {}) };
}

export async function getInvoiceDocument(
  db: Database,
  orderId: string,
): Promise<InvoiceDocument | null> {
  const issued = await readIssuedByOrder(db, orderId);
  if (issued) {
    // Keep the issued snapshot fixed; annotate later refunds in its currency, and what the order is now.
    const document = await parseStoredInvoice(issued);
    const today = await readInvoiceOrderToday(db, orderId);
    const decimals = document.order.currencyDecimalPlaces;
    const laterMinor = Number(today?.refundedMinor ?? 0) - toMinor(document.order.refundedAmount ?? 0, decimals);
    return {
      ...document,
      ...(laterMinor > 0 ? { refundedSinceIssue: fromMinor(laterMinor, decimals) } : {}),
      ...await orderToday(db, orderId, today, decimals),
      ...await notToPack(db, orderId),
    };
  }

  const [order, businessInfo] = await Promise.all([
    readInvoiceOrderSource(db, orderId),
    getBusinessSettings(db),
  ]);
  if (!order) return null;
  return {
    status: "draft",
    order: snapshotInvoiceOrder(order),
    invoiceNumber: null,
    invoiceNum: null,
    businessInfo,
    issuedAt: null,
    contentHash: null,
    renderVersion: INVOICE_RENDER_VERSION,
    orderVersion: order.version,
    ...await orderToday(db, orderId, await readInvoiceOrderToday(db, orderId), order.currencyDecimalPlaces),
    ...await notToPack(db, orderId),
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
  const [order, rawBusinessInfo, sequence] = await Promise.all([
    readInvoiceOrderSource(params.db, params.orderId),
    getBusinessSettings(params.db),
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
    const results = await safeBatch(
      params.db,
      [invoiceInsert, commandInsert, orderUpdate, sequenceUpdate] as never,
    ) as { id?: string; key?: string }[][];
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
