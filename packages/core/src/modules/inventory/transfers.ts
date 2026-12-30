// Transfers between locations (migration 0109): draft → in transit →
// partially received → received, or cancelled.
//
// Shipping takes every line out of the origin at once (`transfer_out`
// movements). Units in transit are out of the origin level AND out of the
// SKU's stock, so buyer availability (stock − reserved) never counts them
// and sum(levels) = stock holds throughout. Receiving books them at the
// destination (`transfer_in`), in parts if need be. Cancelling ends it: what
// is still in transit goes back to the origin (`transfer_in` there), or, when
// it was lost, is written off (`transfer_lost`: no counter changes, the cost
// each unit had is kept). A line keeps no lost count of its own: units of an
// ended transfer that neither arrived nor came back are the lost ones. A
// shipment that would take units the origin does not hold, or units
// committed to orders, is refused before anything is written. Every write
// advances `revision` exactly once (one event each).

import { and, asc, desc, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import { containsText } from "../../utils/text-match";
import { nanoid } from "nanoid";
import { z } from "zod";
import type { BatchItem } from "drizzle-orm/batch";
import { alias } from "drizzle-orm/sqlite-core";
import { buildBatchGuard, chunkRowsForD1, holdRows, isBatchGuardError, safeBatch, isDatabaseError, type Database } from "@scalius/database/client";
import {
  inventoryCommands,
  inventoryLevels,
  inventoryLocations,
  inventoryTransferLines,
  inventoryTransferMovements,
  inventoryTransfers,
  productVariants,
  products,
  user as adminUsers,
  INVENTORY_TRANSFER_STATUSES,
  type InventoryTransferMovementKind,
  type InventoryTransferStatus,
} from "@scalius/database/schema";
import { AppError, NotFoundError, ValidationError } from "@scalius/core/errors";
import { commandRefusal, commandSources } from "@scalius/shared/record-commands";
import {
  INVENTORY_TRANSFER_LIFECYCLE,
  INVENTORY_TRANSFER_MACHINE,
  inventoryTransferActions,
  type InventoryTransferActions,
  type InventoryTransferCommand,
} from "@scalius/shared/record-lifecycles";
import { QUANTITY_EXCEEDS_OPEN } from "./purchase-orders";
import { readStoreCurrency } from "../markets";
import { digitalStockError, isDigitalKind, variantOptionLabelSql } from "../products";
import { inventoryOperationKeySchema } from "./inventory.validation";
import { documentNumberFromQuery } from "./document-number-query";
import { blankToNull, dateOnlySchema, optionalTextSchema, parseInventoryInput } from "./validation";
import { resolveActiveInventoryLocation, type InventoryLocationRef } from "./locations";
import { addedQuantitySql, commandActorName, commandActorType, commandActorUserIdSql, executeStockCommand, idsFromJsonSql, landedStock, readStockCommandSkus, type CommandActorType, type StockCommandEdge } from "./stock-commands";

export const INVENTORY_TRANSFER_MAX_LINES = 100;
/** Shipped and not yet fully received or cancelled: its units are on the road. */
export const INVENTORY_TRANSFER_OPEN_STATUSES = INVENTORY_TRANSFER_MACHINE.moves.receive_part.from;
export { INVENTORY_TRANSFER_LIFECYCLE, INVENTORY_TRANSFER_MACHINE };
const STALE = "inventory_transfer_stale";
/** A write based on a revision that is no longer current. */
export const INVENTORY_TRANSFER_REVISION_CONFLICT = "inventory_transfer_revision_conflict";
/** A write the transfer's status refuses (its lines once shipped, nothing left in transit). */
export const INVENTORY_TRANSFER_STATE_CONFLICT = "inventory_transfer_state_conflict";

const staleTransfer = () => new AppError(409, INVENTORY_TRANSFER_REVISION_CONFLICT, "This transfer changed. Reload to see the latest.");
const transferState = (message: string, details?: unknown) => new AppError(409, INVENTORY_TRANSFER_STATE_CONFLICT, message, details);
const NUMBER_START = 1000;

const locationIdSchema = z.string().trim().min(1).max(100);

export const transferLineInputSchema = z.object({
  variantId: z.string().trim().min(1).max(100),
  quantity: z.number().int().min(1).max(1_000_000),
});

export const createTransferSchema = z.object({
  originLocationId: locationIdSchema,
  destinationLocationId: locationIdSchema,
  expectedOn: dateOnlySchema.nullable().optional(),
  reference: optionalTextSchema(100),
  notes: optionalTextSchema(2000),
  lines: z.array(transferLineInputSchema).max(INVENTORY_TRANSFER_MAX_LINES).optional(),
});
export type CreateTransferInput = z.input<typeof createTransferSchema>;

export const updateTransferSchema = z.object({
  originLocationId: locationIdSchema.optional(),
  destinationLocationId: locationIdSchema.optional(),
  expectedOn: dateOnlySchema.nullable().optional(),
  reference: optionalTextSchema(100),
  notes: optionalTextSchema(2000),
  /** Replaces every line (drafts only). Omit to keep them. */
  lines: z.array(transferLineInputSchema).max(INVENTORY_TRANSFER_MAX_LINES).optional(),
  expectedRevision: z.number().int().min(1),
});
export type UpdateTransferInput = z.input<typeof updateTransferSchema>;

export const shipTransferSchema = z.object({
  operationKey: inventoryOperationKeySchema,
  expectedRevision: z.number().int().min(1),
});
export type ShipTransferInput = z.input<typeof shipTransferSchema>;

export const receiveTransferSchema = z.object({
  operationKey: inventoryOperationKeySchema,
  lines: z.array(z.object({
    lineId: z.string().trim().min(1).max(100),
    quantity: z.number().int().min(1).max(1_000_000),
  })).min(1).max(INVENTORY_TRANSFER_MAX_LINES),
  /** The revision the units were counted against: another receipt since refuses (409), so two people never book one delivery twice. */
  expectedRevision: z.number().int().min(1).optional(),
});
export type ReceiveTransferInput = z.input<typeof receiveTransferSchema>;

export const cancelTransferSchema = z.object({
  operationKey: inventoryOperationKeySchema,
  expectedRevision: z.number().int().min(1),
  /** What is still in transit never arrived and is not coming back: write it off instead of returning it to the origin. */
  lost: z.boolean().optional().default(false),
});
export type CancelTransferInput = z.input<typeof cancelTransferSchema>;

export const listTransfersQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  status: z.enum([...INVENTORY_TRANSFER_STATUSES, "open", "all"]).optional().default("all"),
  locationId: z.string().trim().min(1).max(100).optional(),
  page: z.coerce.number().int().min(1).max(10_000).optional().default(1),
  limit: z.coerce.number().int().min(1).max(100).optional().default(50),
});
export type ListTransfersQuery = z.input<typeof listTransfersQuerySchema>;

export function formatTransferNumber(number: number): string {
  return `T${number}`;
}

// ─────────────────────────────────────────
// Read models
// ─────────────────────────────────────────

export interface TransferSummary {
  id: string;
  number: number;
  displayNumber: string;
  status: InventoryTransferStatus;
  origin: { id: string; name: string };
  destination: { id: string; name: string };
  expectedOn: string | null;
  reference: string | null;
  quantity: number;
  receivedQuantity: number;
  returnedQuantity: number;
  /** Written off: shipped, and neither received nor returned when the transfer ended. */
  lostQuantity: number;
  /** Shipped but not yet received or returned. */
  inTransitQuantity: number;
  revision: number;
  shippedAt: Date | null;
  receivedAt: Date | null;
  cancelledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  /** What may be done to it now: each command available, or blocked with its reason. */
  actions: InventoryTransferActions;
}

export interface TransferLineView {
  id: string;
  variantId: string;
  productId: string;
  productName: string | null;
  sku: string;
  barcode: string | null;
  optionLabel: string | null;
  retired: boolean;
  quantity: number;
  shippedQuantity: number;
  receivedQuantity: number;
  returnedQuantity: number;
  lostQuantity: number;
  inTransitQuantity: number;
}

/** Where a line's (or a whole transfer's) shipped units are that neither arrived nor came back: on the road, or, once the transfer ended, lost. */
export function transferRemainder(status: InventoryTransferStatus, units: { shippedQuantity: number; receivedQuantity: number; returnedQuantity: number }) {
  const rest = units.shippedQuantity - units.receivedQuantity - units.returnedQuantity;
  const ended = status === "received" || status === "cancelled";
  return { inTransitQuantity: ended ? 0 : rest, lostQuantity: ended ? rest : 0 };
}

export interface TransferActivityView {
  operationKey: string;
  kind: InventoryTransferMovementKind;
  createdAt: Date;
  actorName: string;
  /** Which kind of actor `actorName` names (an app's is its id). */
  actorType: CommandActorType;
  /** `lose` only: the store currency its lines' costs are in. */
  currency?: string;
  lines: Array<{ lineId: string; variantId: string; sku: string; quantity: number; locationId: string; /** `lose` only. */ unitCostMinor?: number | null }>;
}

export interface TransferDetail extends TransferSummary {
  originLocationId: string;
  origin: { id: string; name: string; code: string; status: string };
  destinationLocationId: string;
  destination: { id: string; name: string; code: string; status: string };
  notes: string | null;
  createdBy: string | null;
  lines: TransferLineView[];
  activity: TransferActivityView[];
}

const originLocations = alias(inventoryLocations, "origin_location");
const destinationLocations = alias(inventoryLocations, "destination_location");

// Correlated on the outer transfer, qualified explicitly: drizzle renders a
// single-table select's columns without their table name.
const OUTER_TRANSFER_ID = sql.raw('"inventory_transfers"."id"');
const lineAggregate = (expression: string) =>
  sql<number>`(SELECT COALESCE(${sql.raw(expression)}, 0) FROM ${inventoryTransferLines} AS transfer_line WHERE transfer_line.transfer_id = ${OUTER_TRANSFER_ID})`;
const OUTER_ORIGIN_ID = sql.raw('"inventory_transfers"."origin_location_id"');
/**
 * Lines a shipment would refuse now, as `executeStockCommand` does: the origin
 * holds fewer units, they would dip into units committed to orders, or the
 * SKU was retired. One aggregate in the read's own statement.
 */
const linesShortSql = sql<number>`(SELECT count(*) FROM ${inventoryTransferLines} AS short_line
  JOIN ${productVariants} AS short_sku ON short_sku.id = short_line.variant_id
  LEFT JOIN ${inventoryLevels} AS short_level ON short_level.variant_id = short_line.variant_id AND short_level.location_id = ${OUTER_ORIGIN_ID}
  WHERE short_line.transfer_id = ${OUTER_TRANSFER_ID}
    AND (short_sku.deleted_at IS NOT NULL
      OR short_sku.stock - short_line.quantity < short_sku.reserved_stock
      OR COALESCE(short_level.on_hand, 0) < short_line.quantity))`;

const headerFields = {
  id: inventoryTransfers.id,
  number: inventoryTransfers.number,
  status: inventoryTransfers.status,
  originId: inventoryTransfers.originLocationId,
  // Joined columns get their own names: a batched select maps result
  // columns by name, and the two locations' `name` would collide.
  originName: sql<string | null>`${originLocations.name}`.as("transfer_origin_name"),
  destinationId: inventoryTransfers.destinationLocationId,
  destinationName: sql<string | null>`${destinationLocations.name}`.as("transfer_destination_name"),
  // The joined locations' states decide the actions, read with the row (no query per transfer).
  originStatus: sql<string | null>`${originLocations.status}`.as("transfer_origin_status"),
  destinationStatus: sql<string | null>`${destinationLocations.status}`.as("transfer_destination_status"),
  expectedOn: inventoryTransfers.expectedOn,
  reference: inventoryTransfers.reference,
  revision: inventoryTransfers.revision,
  shippedAt: inventoryTransfers.shippedAt,
  receivedAt: inventoryTransfers.receivedAt,
  cancelledAt: inventoryTransfers.cancelledAt,
  createdAt: inventoryTransfers.createdAt,
  updatedAt: inventoryTransfers.updatedAt,
  lineCount: lineAggregate("count(*)"),
  quantity: lineAggregate("SUM(transfer_line.quantity)"),
  shippedQuantity: lineAggregate("SUM(transfer_line.shipped_quantity)"),
  receivedQuantity: lineAggregate("SUM(transfer_line.received_quantity)"),
  returnedQuantity: lineAggregate("SUM(transfer_line.returned_quantity)"),
  linesShort: linesShortSql.as("transfer_lines_short"),
};

type HeaderRow = {
  id: string; number: number; status: InventoryTransferStatus; originId: string; originName: string | null;
  destinationId: string; destinationName: string | null; originStatus: string | null; destinationStatus: string | null;
  expectedOn: string | null; reference: string | null;
  revision: number; shippedAt: Date | null; receivedAt: Date | null; cancelledAt: Date | null;
  createdAt: Date; updatedAt: Date; lineCount: number; quantity: number; shippedQuantity: number;
  receivedQuantity: number; returnedQuantity: number; linesShort: number;
};

function summaryFrom(row: HeaderRow): TransferSummary {
  const shipped = Number(row.shippedQuantity);
  const received = Number(row.receivedQuantity);
  const returned = Number(row.returnedQuantity);
  const remainder = transferRemainder(row.status, { shippedQuantity: shipped, receivedQuantity: received, returnedQuantity: returned });
  return {
    id: row.id,
    number: row.number,
    displayNumber: formatTransferNumber(row.number),
    status: row.status,
    origin: { id: row.originId, name: row.originName ?? "" },
    destination: { id: row.destinationId, name: row.destinationName ?? "" },
    expectedOn: row.expectedOn,
    reference: row.reference,
    quantity: Number(row.quantity),
    receivedQuantity: received,
    returnedQuantity: returned,
    ...remainder,
    revision: row.revision,
    shippedAt: row.shippedAt,
    receivedAt: row.receivedAt,
    cancelledAt: row.cancelledAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    actions: inventoryTransferActions({
      status: row.status,
      lineCount: Number(row.lineCount),
      linesShort: Number(row.linesShort),
      inTransitQuantity: remainder.inTransitQuantity,
      originActive: (row.originStatus ?? "active") === "active",
      destinationActive: (row.destinationStatus ?? "active") === "active",
    }),
  };
}

function headerQuery(db: Database) {
  return db.select(headerFields)
    .from(inventoryTransfers)
    .leftJoin(originLocations, eq(originLocations.id, inventoryTransfers.originLocationId))
    .leftJoin(destinationLocations, eq(destinationLocations.id, inventoryTransfers.destinationLocationId));
}

export async function listTransfers(db: Database, query: ListTransfersQuery = {}) {
  const { q, status, locationId, page, limit } = parseInventoryInput(listTransfersQuerySchema, query, "Invalid transfer");
  const conditions: SQL[] = [];
  if (status === "open") conditions.push(inArray(inventoryTransfers.status, [...INVENTORY_TRANSFER_OPEN_STATUSES]));
  else if (status !== "all") conditions.push(eq(inventoryTransfers.status, status));
  if (locationId) {
    conditions.push(or(eq(inventoryTransfers.originLocationId, locationId), eq(inventoryTransfers.destinationLocationId, locationId))!);
  }
  if (q) {
    const number = documentNumberFromQuery(q, "t");
    conditions.push(or(
      ...(number !== null ? [eq(inventoryTransfers.number, number)] : []),
      containsText(inventoryTransfers.reference, q),
      sql`EXISTS (
        SELECT 1 FROM ${inventoryTransferLines} AS search_line
        JOIN ${productVariants} AS search_sku ON search_sku.id = search_line.variant_id
        WHERE search_line.transfer_id = ${OUTER_TRANSFER_ID}
          AND (${containsText(sql`search_sku.sku`, q)} OR ${containsText(sql`search_sku.barcode`, q)})
      )`,
    )!);
  }
  const where = conditions.length > 0 ? and(...conditions) : undefined;
  const [rows, counts] = await db.batch([
    headerQuery(db).where(where)
      .orderBy(desc(inventoryTransfers.createdAt), desc(inventoryTransfers.number))
      .limit(limit)
      .offset((page - 1) * limit),
    db.select({ total: sql<number>`count(*)` }).from(inventoryTransfers).where(where),
  ]);
  const total = Number(counts[0]?.total ?? 0);
  return {
    transfers: (rows as HeaderRow[]).map(summaryFrom),
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
}

export async function getTransfer(db: Database, id: string): Promise<TransferDetail> {
  const [headers, lineRows, activityRows] = await db.batch([
    db.select({
      ...headerFields,
      notes: inventoryTransfers.notes,
      createdBy: inventoryTransfers.createdBy,
      originCode: sql<string | null>`${originLocations.code}`.as("transfer_origin_code"),
      destinationCode: sql<string | null>`${destinationLocations.code}`.as("transfer_destination_code"),
    })
      .from(inventoryTransfers)
      .leftJoin(originLocations, eq(originLocations.id, inventoryTransfers.originLocationId))
      .leftJoin(destinationLocations, eq(destinationLocations.id, inventoryTransfers.destinationLocationId))
      .where(eq(inventoryTransfers.id, id)),
    db.select({
      id: inventoryTransferLines.id,
      variantId: inventoryTransferLines.variantId,
      quantity: inventoryTransferLines.quantity,
      shippedQuantity: inventoryTransferLines.shippedQuantity,
      receivedQuantity: inventoryTransferLines.receivedQuantity,
      returnedQuantity: inventoryTransferLines.returnedQuantity,
      productId: productVariants.productId,
      productName: products.name,
      sku: productVariants.sku,
      barcode: productVariants.barcode,
      deletedAt: productVariants.deletedAt,
      optionLabel: variantOptionLabelSql(productVariants.id),
    })
      .from(inventoryTransferLines)
      .innerJoin(productVariants, eq(productVariants.id, inventoryTransferLines.variantId))
      .leftJoin(products, eq(products.id, productVariants.productId))
      .where(eq(inventoryTransferLines.transferId, id))
      .orderBy(asc(inventoryTransferLines.position), asc(inventoryTransferLines.id)),
    db.select({
      operationKey: inventoryTransferMovements.operationKey,
      kind: inventoryTransferMovements.kind,
      lineId: inventoryTransferMovements.transferLineId,
      variantId: inventoryTransferMovements.variantId,
      sku: productVariants.sku,
      quantity: inventoryTransferMovements.quantity,
      locationId: inventoryTransferMovements.locationId,
      unitCostMinor: inventoryTransferMovements.unitCostMinor,
      createdAt: inventoryCommands.createdAt,
      createdBy: inventoryCommands.createdBy,
      actorName: adminUsers.name,
    })
      .from(inventoryTransferMovements)
      .innerJoin(inventoryCommands, eq(inventoryCommands.operationKey, inventoryTransferMovements.operationKey))
      .innerJoin(productVariants, eq(productVariants.id, inventoryTransferMovements.variantId))
      .innerJoin(inventoryTransferLines, eq(inventoryTransferLines.id, inventoryTransferMovements.transferLineId))
      .leftJoin(adminUsers, eq(adminUsers.id, commandActorUserIdSql()))
      .where(eq(inventoryTransferMovements.transferId, id))
      .orderBy(asc(inventoryCommands.subjectRevision), asc(inventoryTransferLines.position), asc(inventoryTransferMovements.id)),
  ]);
  const header = headers[0];
  if (!header) throw new NotFoundError("Transfer not found");
  const activity: TransferActivityView[] = [];
  const currency = activityRows.some((row) => row.kind === "lose") ? (await readStoreCurrency(db)).code : undefined;
  for (const row of activityRows) {
    let entry = activity.find((candidate) => candidate.operationKey === row.operationKey);
    if (!entry) {
      entry = {
        operationKey: row.operationKey,
        kind: row.kind,
        createdAt: row.createdAt,
        actorName: commandActorName(row.createdBy, row.actorName),
        actorType: commandActorType(row.createdBy, row.actorName),
        ...(row.kind === "lose" ? { currency } : {}),
        lines: [],
      };
      activity.push(entry);
    }
    entry.lines.push({ lineId: row.lineId, variantId: row.variantId, sku: row.sku, quantity: row.quantity, locationId: row.locationId, ...(row.kind === "lose" ? { unitCostMinor: row.unitCostMinor } : {}) });
  }
  return {
    ...summaryFrom(header as HeaderRow),
    originLocationId: header.originId,
    origin: { id: header.originId, name: header.originName ?? "", code: header.originCode ?? "", status: header.originStatus ?? "active" },
    destinationLocationId: header.destinationId,
    destination: { id: header.destinationId, name: header.destinationName ?? "", code: header.destinationCode ?? "", status: header.destinationStatus ?? "active" },
    notes: header.notes,
    createdBy: header.createdBy,
    lines: lineRows.map(({ deletedAt, ...line }) => ({
      ...line,
      retired: deletedAt !== null,
      ...transferRemainder(header.status, line),
    })),
    activity,
  };
}

// ─────────────────────────────────────────
// Draft writes
// ─────────────────────────────────────────

type PlannedLine = { variantId: string; quantity: number };

async function planLines(db: Database, lines: ReadonlyArray<PlannedLine>): Promise<PlannedLine[]> {
  if (lines.length > INVENTORY_TRANSFER_MAX_LINES) {
    throw new ValidationError(`A transfer holds at most ${INVENTORY_TRANSFER_MAX_LINES} SKUs.`);
  }
  if (new Set(lines.map((line) => line.variantId)).size !== lines.length) {
    throw new ValidationError("Each SKU appears once on a transfer; change its quantity instead.");
  }
  const skus = await readStockCommandSkus(db, lines.map((line) => line.variantId));
  for (const [index, line] of lines.entries()) {
    const sku = skus.get(line.variantId);
    if (!sku || sku.deletedAt) throw new ValidationError("A SKU on this transfer no longer exists.");
    // A digital SKU's stock is its licence keys: it isn't held at a location to move.
    if (isDigitalKind(sku.fulfillmentKind)) {
      throw digitalStockError({ field: `lines.${index}.variantId`, sku: sku.sku, variantId: sku.id });
    }
    if (sku.fulfillmentKind !== "physical") {
      throw new ValidationError(`SKU ${sku.sku} is not a physical item, so it has no stock to move.`);
    }
  }
  return lines.map((line) => ({ variantId: line.variantId, quantity: line.quantity }));
}

function lineInserts(db: Database, transferId: string, lines: readonly PlannedLine[]): BatchItem<"sqlite">[] {
  const rows = lines.map((line, position) => ({
    id: `trl_${nanoid(16)}`,
    transferId,
    variantId: line.variantId,
    position,
    quantity: line.quantity,
    shippedQuantity: 0,
    receivedQuantity: 0,
    returnedQuantity: 0,
    createdAt: sql`unixepoch()`,
    updatedAt: sql`unixepoch()`,
  }));
  return chunkRowsForD1(rows, 9).map((chunk) => db.insert(inventoryTransferLines).values(chunk) as unknown as BatchItem<"sqlite">);
}

async function assertDistinctActive(db: Database, originId: string, destinationId: string): Promise<{ origin: InventoryLocationRef; destination: InventoryLocationRef }> {
  if (originId === destinationId) throw new ValidationError("Choose a destination other than the origin.");
  const [origin, destination] = await Promise.all([
    resolveActiveInventoryLocation(db, originId),
    resolveActiveInventoryLocation(db, destinationId),
  ]);
  return { origin, destination };
}

function headerSelect(db: Database, id: string) {
  return db.select({
    id: inventoryTransfers.id,
    number: inventoryTransfers.number,
    status: inventoryTransfers.status,
    revision: inventoryTransfers.revision,
    originLocationId: inventoryTransfers.originLocationId,
    destinationLocationId: inventoryTransfers.destinationLocationId,
    shippedAt: inventoryTransfers.shippedAt,
  }).from(inventoryTransfers).where(eq(inventoryTransfers.id, id));
}

function found<T>([row]: readonly T[]): T {
  if (!row) throw new NotFoundError("Transfer not found");
  return row;
}

const readHeader = async (db: Database, id: string) => found(await headerSelect(db, id).all());

const STATUS_WORDS: Record<InventoryTransferStatus, string> = {
  draft: "a draft",
  in_transit: "in transit",
  partially_received: "partially received",
  received: "received",
  cancelled: "cancelled",
};

/** The states a command is taken in; its writer's WHERE names them. */
const sourcesOf = (command: InventoryTransferCommand) => commandSources(INVENTORY_TRANSFER_LIFECYCLE, command);

/** Refuses a command the transfer's state does not take, naming the commands open from there. */
function assertCommand(header: { number: number; status: InventoryTransferStatus }, command: InventoryTransferCommand, action: string): void {
  if (sourcesOf(command).includes(header.status)) return;
  throw transferState(
    `Transfer ${formatTransferNumber(header.number)} is ${STATUS_WORDS[header.status]}, so it can't be ${action}.`,
    commandRefusal(INVENTORY_TRANSFER_LIFECYCLE, header.status, command),
  );
}

function assertRevision(header: { revision: number }, expected: number): void {
  if (header.revision !== expected) throw staleTransfer();
}

function subjectCondition(id: string, revision: number, statuses: readonly InventoryTransferStatus[]): SQL {
  return sql`EXISTS (
    SELECT 1 FROM ${inventoryTransfers}
    WHERE ${inventoryTransfers.id} = ${id}
      AND ${inventoryTransfers.revision} = ${revision}
      AND ${inventoryTransfers.status} IN (${sql.join(statuses.map((status) => sql`${status}`), sql`, `)})
  )`;
}

async function runGuarded(db: Database, statements: BatchItem<"sqlite">[]): Promise<void> {
  try {
    await safeBatch(db, statements as never);
  } catch (error) {
    if (isBatchGuardError(error, STALE)) throw staleTransfer();
    if (isBatchGuardError(error, "INVENTORY_TRANSFER_LINES_LOCKED")) {
      throw transferState("A shipped transfer's lines can't change.");
    }
    throw error;
  }
}

function isNumberConflict(error: unknown): boolean {
  return isDatabaseError(error, "unique", ["inventory_transfers_number_unique", "inventory_transfers.number"]);
}

export async function createTransfer(db: Database, input: CreateTransferInput, actorId?: string | null): Promise<TransferDetail> {
  const data = parseInventoryInput(createTransferSchema, input, "Invalid transfer");
  const { origin, destination } = await assertDistinctActive(db, data.originLocationId, data.destinationLocationId);
  const lines = await planLines(db, data.lines ?? []);
  const id = `trf_${nanoid(16)}`;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await safeBatch(db, [
        db.insert(inventoryTransfers).values({
          id,
          number: sql`(SELECT COALESCE(MAX(${inventoryTransfers.number}), ${NUMBER_START}) + 1 FROM ${inventoryTransfers})`,
          originLocationId: origin.id,
          destinationLocationId: destination.id,
          status: "draft",
          expectedOn: data.expectedOn ?? null,
          reference: blankToNull(data.reference),
          notes: blankToNull(data.notes),
          revision: 1,
          createdBy: actorId ?? null,
          createdAt: sql`unixepoch()`,
          updatedAt: sql`unixepoch()`,
        }),
        ...lineInserts(db, id, lines),
      ] as never);
      break;
    } catch (error) {
      if (attempt < 3 && isNumberConflict(error)) continue;
      throw error;
    }
  }
  return getTransfer(db, id);
}

/** Edits a draft at the revision the merchant saw (lines are replaced when sent). */
export async function updateTransfer(db: Database, id: string, input: UpdateTransferInput): Promise<TransferDetail> {
  const data = parseInventoryInput(updateTransferSchema, input, "Invalid transfer");
  const header = await readHeader(db, id);
  assertRevision(header, data.expectedRevision);
  assertCommand(header, "update", "edited");
  const originId = data.originLocationId ?? header.originLocationId;
  const destinationId = data.destinationLocationId ?? header.destinationLocationId;
  if (originId !== header.originLocationId || destinationId !== header.destinationLocationId) {
    await assertDistinctActive(db, originId, destinationId);
  }
  const lines = data.lines !== undefined ? await planLines(db, data.lines) : null;
  await runGuarded(db, [
    buildBatchGuard(db, subjectCondition(id, data.expectedRevision, sourcesOf("update")), STALE),
    db.update(inventoryTransfers).set({
      originLocationId: originId,
      destinationLocationId: destinationId,
      ...(data.expectedOn !== undefined ? { expectedOn: data.expectedOn } : {}),
      ...(data.reference !== undefined ? { reference: blankToNull(data.reference) } : {}),
      ...(data.notes !== undefined ? { notes: blankToNull(data.notes) } : {}),
      revision: sql`${inventoryTransfers.revision} + 1`,
      updatedAt: sql`unixepoch()`,
    }).where(and(eq(inventoryTransfers.id, id), eq(inventoryTransfers.revision, data.expectedRevision))) as unknown as BatchItem<"sqlite">,
    ...(lines
      ? [db.delete(inventoryTransferLines).where(eq(inventoryTransferLines.transferId, id)) as unknown as BatchItem<"sqlite">, ...lineInserts(db, id, lines)]
      : []),
  ]);
  return getTransfer(db, id);
}

/** Deletes a draft (nothing moved yet). */
export async function deleteTransfer(db: Database, id: string, expectedRevision: number): Promise<{ id: string; deleted: true }> {
  const header = await readHeader(db, id);
  assertRevision(header, expectedRevision);
  assertCommand(header, "delete", "deleted (cancel it instead)");
  await runGuarded(db, [
    buildBatchGuard(db, subjectCondition(id, expectedRevision, sourcesOf("delete")), STALE),
    db.delete(inventoryTransfers).where(and(eq(inventoryTransfers.id, id), eq(inventoryTransfers.revision, expectedRevision))) as unknown as BatchItem<"sqlite">,
  ]);
  return { id, deleted: true };
}

// ─────────────────────────────────────────
// Stock commands
// ─────────────────────────────────────────

export interface TransferCommandResult {
  transferId: string;
  displayNumber: string;
  kind: InventoryTransferMovementKind;
  status: InventoryTransferStatus;
  revision: number;
  locationId: string | null;
  lines: Array<{ lineId: string; variantId: string; sku: string; quantity: number; movementId: string; stockAfter: number }>;
}

type TransferLineRow = {
  id: string;
  variantId: string;
  quantity: number;
  shippedQuantity: number;
  receivedQuantity: number;
  returnedQuantity: number;
};

/** The transfer and its lines, as a stock command plans from them: one read. */
async function readForCommand(db: Database, id: string): Promise<{ header: Awaited<ReturnType<typeof readHeader>>; lines: TransferLineRow[] }> {
  const [headers, lines] = await db.batch([headerSelect(db, id), db.select({
    id: inventoryTransferLines.id,
    variantId: inventoryTransferLines.variantId,
    quantity: inventoryTransferLines.quantity,
    shippedQuantity: inventoryTransferLines.shippedQuantity,
    receivedQuantity: inventoryTransferLines.receivedQuantity,
    returnedQuantity: inventoryTransferLines.returnedQuantity,
  }).from(inventoryTransferLines)
    .where(eq(inventoryTransferLines.transferId, id))
    .orderBy(asc(inventoryTransferLines.position), asc(inventoryTransferLines.id))]);
  return { header: found(headers), lines };
}

/** The movement each step wrote, per line: multi-row inserts below D1's parameter ceiling. */
function linkInserts(
  db: Database,
  inputs: ReadonlyArray<{ operationKey: string; transferId: string; lineId: string; edge: StockCommandEdge; kind: InventoryTransferMovementKind; quantity: number; createdBy: string | null }>,
): BatchItem<"sqlite">[] {
  const rows = inputs.map((input) => ({
    id: `trm_${input.edge.movementId.slice(5, 37)}`,
    operationKey: input.operationKey,
    transferId: input.transferId,
    transferLineId: input.lineId,
    variantId: input.edge.before.id,
    locationId: input.edge.line.location.id,
    movementId: input.edge.movementId,
    kind: input.kind,
    quantity: input.quantity,
    // The SKU is held by the move before this: the cost is the one in force.
    unitCostMinor: input.kind === "lose" ? sql<number | null>`(SELECT ${productVariants.costMinor} FROM ${productVariants} WHERE ${productVariants.id} = ${input.edge.before.id})` : null,
    createdBy: input.createdBy,
    createdAt: sql`unixepoch()`,
  }));
  return chunkRowsForD1(rows, 13).map((chunk) => db.insert(inventoryTransferMovements).values(chunk) as unknown as BatchItem<"sqlite">);
}

function commandResult(
  header: { id: string; number: number; revision: number },
  kind: InventoryTransferMovementKind,
  status: InventoryTransferStatus,
  location: InventoryLocationRef | null,
  edges: readonly StockCommandEdge[],
  lineByVariant: ReadonlyMap<string, { line: TransferLineRow; quantity: number }>,
): TransferCommandResult {
  return {
    transferId: header.id,
    displayNumber: formatTransferNumber(header.number),
    kind,
    status,
    revision: header.revision + 1,
    locationId: location?.id ?? null,
    lines: edges.map((edge) => {
      const entry = lineByVariant.get(edge.before.id)!;
      return {
        lineId: entry.line.id,
        variantId: edge.before.id,
        sku: edge.before.sku,
        quantity: entry.quantity,
        movementId: edge.movementId,
        stockAfter: edge.stockAfter,
      };
    }),
  };
}

/**
 * Ships a draft: every line leaves the origin (`transfer_out`) in one batch.
 * Refused before writing when the origin does not hold a line's units or
 * they are committed to orders.
 */
export async function shipTransfer(db: Database, id: string, input: ShipTransferInput, actorId?: string | null): Promise<TransferCommandResult> {
  const data = parseInventoryInput(shipTransferSchema, input, "Invalid transfer");
  const operationKey = data.operationKey.trim();
  return executeStockCommand<TransferCommandResult>(db, {
    operationKey,
    commandType: "transfer_ship",
    subjectId: id,
    request: { expectedRevision: data.expectedRevision },
    createdBy: actorId ?? null,
    landed: landedStock(db),
    plan: async () => {
      const { header, lines } = await readForCommand(db, id);
      assertCommand(header, "ship", "shipped");
      assertRevision(header, data.expectedRevision);
      const { origin } = await assertDistinctActive(db, header.originLocationId, header.destinationLocationId);
      if (lines.length === 0) throw new ValidationError("Add at least one product before shipping.");
      const label = formatTransferNumber(header.number);
      const lineByVariant = new Map(lines.map((line) => [line.variantId, { line, quantity: line.quantity }]));
      return {
        lines: lines.map((line) => ({
          variantId: line.variantId,
          location: origin,
          type: "transfer_out" as const,
          quantity: line.quantity,
          notes: `Shipped on transfer ${label}`,
        })),
        holds: holdRows(db, inventoryTransfers, id),
        subjectGuard: subjectCondition(id, header.revision, sourcesOf("ship")),
        subjectRevisionAfter: header.revision + 1,
        documentStatements: (edges) => [
          db.update(inventoryTransferLines).set({
            shippedQuantity: sql`${inventoryTransferLines.quantity}`,
            updatedAt: sql`unixepoch()`,
          }).where(eq(inventoryTransferLines.transferId, id)) as unknown as BatchItem<"sqlite">,
          ...linkInserts(db, edges.map((edge) => ({
            operationKey, transferId: id, lineId: lineByVariant.get(edge.before.id)!.line.id, edge,
            kind: "ship", quantity: lineByVariant.get(edge.before.id)!.quantity, createdBy: actorId ?? null,
          }))),
          db.update(inventoryTransfers).set({
            status: "in_transit",
            shippedAt: sql`unixepoch()`,
            revision: sql`${inventoryTransfers.revision} + 1`,
            updatedAt: sql`unixepoch()`,
          }).where(and(eq(inventoryTransfers.id, id), eq(inventoryTransfers.revision, header.revision))) as unknown as BatchItem<"sqlite">,
        ],
        result: (edges) => commandResult(header, "ship", "in_transit", origin, edges, lineByVariant),
      };
    },
  });
}

/** Books some or all in-transit units at the destination (`transfer_in`). */
export async function receiveTransfer(db: Database, id: string, input: ReceiveTransferInput, actorId?: string | null): Promise<TransferCommandResult> {
  const data = parseInventoryInput(receiveTransferSchema, input, "Invalid transfer");
  if (new Set(data.lines.map((line) => line.lineId)).size !== data.lines.length) {
    throw new ValidationError("Each transfer line appears once in a receipt.");
  }
  const operationKey = data.operationKey.trim();
  return executeStockCommand<TransferCommandResult>(db, {
    operationKey,
    commandType: "transfer_receive",
    subjectId: id,
    request: { lines: [...data.lines].sort((left, right) => left.lineId.localeCompare(right.lineId)) },
    createdBy: actorId ?? null,
    landed: landedStock(db),
    plan: async () => {
      const { header, lines } = await readForCommand(db, id);
      assertCommand(header, "receive", "received");
      if (data.expectedRevision !== undefined) assertRevision(header, data.expectedRevision);
      const destination = await resolveActiveInventoryLocation(db, header.destinationLocationId);
      const byId = new Map(lines.map((line) => [line.id, line]));
      const planned = data.lines.map((requested) => {
        const line = byId.get(requested.lineId);
        if (!line) throw new NotFoundError("A line in this receipt is not on the transfer.");
        const inTransit = line.shippedQuantity - line.receivedQuantity - line.returnedQuantity;
        if (requested.quantity > inTransit) {
          throw new AppError(409, QUANTITY_EXCEEDS_OPEN, inTransit === 0
            ? "A line in this receipt has nothing left in transit."
            : `Only ${inTransit} of a line are still in transit.`);
        }
        return { line, quantity: requested.quantity };
      });
      const now = new Map(planned.map((entry) => [entry.line.id, entry.quantity]));
      const done = lines.every((line) => line.shippedQuantity - line.receivedQuantity - line.returnedQuantity - (now.get(line.id) ?? 0) === 0);
      const status: InventoryTransferStatus = done ? "received" : "partially_received";
      const lineByVariant = new Map(planned.map((entry) => [entry.line.variantId, entry]));
      const label = formatTransferNumber(header.number);
      return {
        lines: planned.map((entry) => ({
          variantId: entry.line.variantId,
          location: destination,
          type: "transfer_in" as const,
          quantity: entry.quantity,
          notes: `Received on transfer ${label}`,
          allowRetired: true,
        })),
        holds: holdRows(db, inventoryTransfers, id),
        subjectGuard: subjectCondition(id, header.revision, sourcesOf("receive")),
        subjectRevisionAfter: header.revision + 1,
        documentStatements: (edges) => [
          db.update(inventoryTransferLines).set({
            receivedQuantity: sql`${inventoryTransferLines.receivedQuantity} + ${addedQuantitySql(
              planned.map((entry) => ({ id: entry.line.id, quantity: entry.quantity })),
              "inventory_transfer_lines",
            )}`,
            updatedAt: sql`unixepoch()`,
          }).where(sql`${inventoryTransferLines.id} IN (${idsFromJsonSql(planned.map((entry) => entry.line.id))})`) as unknown as BatchItem<"sqlite">,
          ...linkInserts(db, edges.map((edge) => {
            const entry = lineByVariant.get(edge.before.id)!;
            return { operationKey, transferId: id, lineId: entry.line.id, edge, kind: "receive" as const, quantity: entry.quantity, createdBy: actorId ?? null };
          })),
          db.update(inventoryTransfers).set({
            status,
            ...(done ? { receivedAt: sql`unixepoch()` } : {}),
            revision: sql`${inventoryTransfers.revision} + 1`,
            updatedAt: sql`unixepoch()`,
          }).where(and(eq(inventoryTransfers.id, id), eq(inventoryTransfers.revision, header.revision))) as unknown as BatchItem<"sqlite">,
        ],
        result: (edges) => commandResult(header, "receive", status, destination, edges, lineByVariant),
      };
    },
  });
}

/**
 * Cancels a transfer. A draft just closes; one in transit ends in one batch:
 * whatever is still on the road returns to the origin (`transfer_in` there),
 * or is written off as `lost` (`transfer_lost`: it goes back on sale nowhere).
 * A transfer whose first part arrived is received when its rest is lost.
 */
export async function cancelTransfer(db: Database, id: string, input: CancelTransferInput, actorId?: string | null): Promise<TransferCommandResult> {
  const data = parseInventoryInput(cancelTransferSchema, input, "Invalid transfer");
  const operationKey = data.operationKey.trim();
  const header = await readHeader(db, id);
  const draftCancelled = {
    transferId: id,
    displayNumber: formatTransferNumber(header.number),
    kind: "return" as const,
    status: "cancelled" as const,
    revision: data.expectedRevision + 1,
    locationId: null,
    lines: [],
  };
  // A repeat of the draft cancel that already happened (its answer was lost): it moved nothing, so it records no command.
  if (header.status === "cancelled" && header.shippedAt === null && header.revision === data.expectedRevision + 1) return draftCancelled;
  if (header.status === "draft") {
    assertRevision(header, data.expectedRevision);
    await runGuarded(db, [
      buildBatchGuard(db, subjectCondition(id, data.expectedRevision, ["draft"]), STALE),
      db.update(inventoryTransfers).set({
        status: "cancelled",
        cancelledAt: sql`unixepoch()`,
        revision: sql`${inventoryTransfers.revision} + 1`,
        updatedAt: sql`unixepoch()`,
      }).where(and(eq(inventoryTransfers.id, id), eq(inventoryTransfers.revision, data.expectedRevision))) as unknown as BatchItem<"sqlite">,
    ]);
    return draftCancelled;
  }
  return executeStockCommand<TransferCommandResult>(db, {
    operationKey,
    commandType: "transfer_cancel",
    subjectId: id,
    request: { expectedRevision: data.expectedRevision, ...(data.lost ? { lost: true } : {}) },
    createdBy: actorId ?? null,
    landed: landedStock(db),
    plan: async () => {
      const { header: current, lines: all } = await readForCommand(db, id);
      assertCommand(current, "cancel", "cancelled");
      assertRevision(current, data.expectedRevision);
      const label = formatTransferNumber(current.number);
      // Lost units go to no shelf, so an archived origin does not hold the write-off up; its activity names where they were going.
      const location = data.lost
        ? { id: current.destinationLocationId, name: label }
        : await resolveActiveInventoryLocation(db, current.originLocationId);
      const kind = data.lost ? "lose" : "return";
      const status: InventoryTransferStatus = data.lost && current.status === "partially_received" ? "received" : "cancelled";
      const lines = all
        .map((line) => ({ line, quantity: line.shippedQuantity - line.receivedQuantity - line.returnedQuantity }))
        .filter((entry) => entry.quantity > 0);
      if (lines.length === 0) throw transferState("Nothing is left in transit.");
      const lineByVariant = new Map(lines.map((entry) => [entry.line.variantId, entry]));
      return {
        lines: lines.map((entry) => ({
          variantId: entry.line.variantId,
          location,
          type: data.lost ? "transfer_lost" as const : "transfer_in" as const,
          quantity: entry.quantity,
          notes: data.lost ? `Lost on transfer ${label}: ${entry.quantity}` : `Returned to origin: transfer ${label} cancelled`,
          allowRetired: true,
        })),
        holds: holdRows(db, inventoryTransfers, id),
        subjectGuard: subjectCondition(id, current.revision, INVENTORY_TRANSFER_MACHINE.moves.receive_part.from),
        subjectRevisionAfter: current.revision + 1,
        documentStatements: (edges) => [
          ...(data.lost ? [] : [db.update(inventoryTransferLines).set({
            returnedQuantity: sql`${inventoryTransferLines.returnedQuantity} + ${addedQuantitySql(
              lines.map((entry) => ({ id: entry.line.id, quantity: entry.quantity })),
              "inventory_transfer_lines",
            )}`,
            updatedAt: sql`unixepoch()`,
          }).where(sql`${inventoryTransferLines.id} IN (${idsFromJsonSql(lines.map((entry) => entry.line.id))})`) as unknown as BatchItem<"sqlite">]),
          ...linkInserts(db, edges.map((edge) => {
            const entry = lineByVariant.get(edge.before.id)!;
            return { operationKey, transferId: id, lineId: entry.line.id, edge, kind, quantity: entry.quantity, createdBy: actorId ?? null };
          })),
          db.update(inventoryTransfers).set({
            status,
            ...(status === "received" ? { receivedAt: sql`unixepoch()` } : { cancelledAt: sql`unixepoch()` }),
            revision: sql`${inventoryTransfers.revision} + 1`,
            updatedAt: sql`unixepoch()`,
          }).where(and(eq(inventoryTransfers.id, id), eq(inventoryTransfers.revision, current.revision))) as unknown as BatchItem<"sqlite">,
        ],
        result: (edges) => commandResult(current, kind, status, location, edges, lineByVariant),
      };
    },
  });
}
