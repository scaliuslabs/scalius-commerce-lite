import {
  and,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  notExists,
  notInArray,
  sql,
  type SQL,
} from "drizzle-orm";
import { nanoid } from "nanoid";

import { buildBatchGuard, isBatchGuardError, isDatabaseError, CONSTRAINT_KINDS, type Database } from "@scalius/database/client";
import {
  deliveryShipments,
  orderFulfillmentLines,
  orderFulfillments,
  OrderStatus,
  orderItems,
  orderItemWarranties,
  orderReturnCommands,
  orderReturnLines,
  orderReturnReceiptLines,
  orderReturns,
  orders,
  ShipmentStatus,
} from "@scalius/database/schema";
import {
  ConflictError,
  NotFoundError,
  ServiceUnavailableError,
  ValidationError,
  AppError,
} from "@scalius/core/errors";
import { commandRefusal, commandSources } from "@scalius/shared/record-commands";
import { RETURN_LIFECYCLE, returnActions, type ReturnActions, type ReturnCommand } from "@scalius/shared/record-lifecycles";
import { applyClaimedInventoryEntryBatchWithImpact } from "../../inventory";
import { shipmentMove } from "../../delivery";
import { markMoneyOwedBack, owesLessForReturnedGoods, unitsOutSql, writeOrderRows } from "../../order-kernel";
import { heldPaymentIdSql, letHoldGoStatements, PAYMENT_BLOCKED_ORDER_STATUSES, requestSessionCancelStatement } from "../../payments";
import { inJsonArray } from "../../../utils/in-json-array";
import { qualifiedColumn } from "../../../utils/qualified-column";
import type {
  ApproveOrderReturnInput,
  CancelOrderReturnInput,
  CreateOrderReturnInput,
  ReceiveOrderReturnInput,
} from "./validation";
import { receiveOrderReturnSchema } from "./validation";
import { sha256Hex } from "@scalius/shared/hash";
import type { RETURN_SOURCES } from "@scalius/shared/resource-states";
import { timeId } from "../../../utils/time-id";

export const ORDER_RETURN_STATUSES = RETURN_LIFECYCLE.machine.states;

export type OrderReturnStatus = typeof ORDER_RETURN_STATUSES[number];

/** The states a command is taken in; its writers' WHERE names them. */
const sourcesOf = (command: ReturnCommand) => commandSources(RETURN_LIFECYCLE, command);

const STATUS_WORDS: Record<OrderReturnStatus, string> = {
  requested: "requested",
  approved: "approved",
  receiving: "partly received",
  completed: "completed",
  rejected: "rejected",
  cancelled: "cancelled",
};

/** Refuses a command the return's state does not take (409), naming the commands open from there. */
function assertCommand(status: string, command: ReturnCommand, action: string): void {
  if ((sourcesOf(command) as string[]).includes(status)) return;
  throw new ConflictError(
    `This return is ${STATUS_WORDS[status as OrderReturnStatus] ?? status}, so it can't be ${action}.`,
    commandRefusal(RETURN_LIFECYCLE, status, command),
  );
}

/**
 * The named refusals of a return command (sealed app error codes), so a
 * caller tells apart what to do: read the order or the return again, use a
 * new key, or retry shortly with the same one.
 */
export const ORDER_REVISION_CONFLICT = "order_revision_conflict";
export const RETURN_REVISION_CONFLICT = "return_revision_conflict";
export const RETURN_COMMAND_IN_PROGRESS = "return_command_in_progress";
/** The command key (from the caller's Idempotency-Key) was used for a different request. */
export const RETURN_COMMAND_KEY_REUSED = "idempotency_key_reused";

const orderChanged = (message: string) => new AppError(409, ORDER_REVISION_CONFLICT, message);
const returnChanged = (message: string) => new AppError(409, RETURN_REVISION_CONFLICT, message);
const commandRunning = (message: string) => new AppError(409, RETURN_COMMAND_IN_PROGRESS, message);
const keyReused = () => new AppError(422, RETURN_COMMAND_KEY_REUSED, "Return command key was already used with a different payload.");
export type OrderReturnActor = {
  type: "admin" | "customer" | "guest_receipt" | "system";
  id?: string | null;
};
/** Who opened the return: `app` names its app as the actor (`app:<id>`), `courier_return` its parcel (`sourceReferenceId`). */
export type OrderReturnSource = typeof RETURN_SOURCES[number];

export interface OrderReturnLineView {
  id: string;
  orderItemId: string;
  variantId: string | null;
  inventoryTracked: boolean;
  requestedQuantity: number;
  approvedQuantity: number;
  receivedQuantity: number;
  restockQuantity: number;
  damagedQuantity: number;
  /** Received units of an item whose stock isn't tracked: neither restocked nor damaged. */
  untrackedQuantity: number;
  rejectedQuantity: number;
  /** Quantity still available for a new return case across this order item. */
  remainingReturnableQuantity: number;
  reason: string | null;
  notes: string | null;
}

export interface OrderReturnView {
  id: string;
  orderId: string;
  status: OrderReturnStatus;
  reason: string;
  notes: string | null;
  actorType: string;
  actorId: string | null;
  source: OrderReturnSource;
  sourceReferenceId: string | null;
  version: number;
  requestedAt: Date;
  approvedAt: Date | null;
  receivingStartedAt: Date | null;
  completedAt: Date | null;
  rejectedAt: Date | null;
  cancelledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  receiptRecovery: { required: true; startedAt: string | null } | null;
  receipts: OrderReturnReceiptView[];
  lines: OrderReturnLineView[];
  /** What may be done to it now: each command available, or blocked with its reason. */
  actions: ReturnActions;
}

export interface OrderReturnReceiptView {
  id: string;
  returnLineId: string;
  receivedQuantity: number;
  restockQuantity: number;
  damagedQuantity: number;
  /** Received units of an item whose stock isn't tracked: neither restocked nor damaged. */
  untrackedQuantity: number;
  actorType: string;
  actorId: string | null;
  inventoryMovementId: string | null;
  /** Where restocked units went; null when nothing was restocked. */
  restockLocationId: string | null;
  notes: string | null;
  createdAt: Date;
}

export interface OrderReturnCommandResult {
  orderId: string;
  returnId: string;
  status: OrderReturnStatus;
  version: number;
  restockedQuantity: number;
  wholeOrderReturned: boolean;
  /** Internal cache signal; API responses must not expose this field. */
  availabilityTransitionVariantIds?: string[];
}

type ReturnCommandType = "create" | "approve" | "receive" | "cancel";
type ReturnCommandReplay = {
  requestHash: string;
  status: string;
  responsePayload: string | null;
  actorType: OrderReturnActor["type"];
  actorId: string | null;
};

/** When a receipt command started (stored epoch seconds), as ISO 8601. */
function commandStartedAt(seconds: number | null): string | null {
  return seconds === null ? null : new Date(seconds * 1000).toISOString();
}

/** Batch-guard marker: the order's status moved since a receipt decided to return it. */
const RETURN_ORDER_MOVED = "return_order_moved";

/** What came back whole returns the order only from these: a refunded or cancelled order stays so. */
const WHOLE_RETURN_FROM_STATUSES = [
  OrderStatus.SHIPPED,
  OrderStatus.DELIVERED,
  OrderStatus.COMPLETED,
] as const;

const BUYER_RETURNABLE_STATUSES = new Set<string>([OrderStatus.DELIVERED, OrderStatus.COMPLETED, OrderStatus.REFUNDED]);

function stableStringify(value: unknown): string {
  if (value == null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(object[key])}`)
    .join(",")}}`;
}

async function buildCommandIdentity(
  orderId: string,
  returnId: string,
  commandType: ReturnCommandType,
  commandKey: string,
  payload: unknown,
) {
  const requestHash = await sha256Hex(stableStringify({
    orderId,
    returnId,
    commandType,
    payload,
  }));
  const idHash = await sha256Hex(`order-return-command\0${orderId}\0${commandKey}`);
  return { requestHash, commandId: `orc_${idHash.slice(0, 32)}` };
}

function parseCommandResult(payload: string | null): OrderReturnCommandResult {
  if (!payload) {
    throw new ServiceUnavailableError(
      "Return command is still processing. Retry with the same command key.",
    );
  }
  try {
    return JSON.parse(payload) as OrderReturnCommandResult;
  } catch {
    throw new ServiceUnavailableError(
      "Stored return command result is unreadable and requires reconciliation.",
    );
  }
}

async function readCommandReplay(
  db: Database,
  orderId: string,
  commandKey: string,
): Promise<ReturnCommandReplay | undefined> {
  return db
    .select({
      requestHash: orderReturnCommands.requestHash,
      status: orderReturnCommands.status,
      responsePayload: orderReturnCommands.responsePayload,
      actorType: orderReturnCommands.actorType,
      actorId: orderReturnCommands.actorId,
    })
    .from(orderReturnCommands)
    .where(and(
      eq(orderReturnCommands.orderId, orderId),
      eq(orderReturnCommands.commandKey, commandKey),
    ))
    .get();
}

function resolveReplay(
  replay: ReturnCommandReplay | undefined,
  requestHash: string,
): OrderReturnCommandResult | null {
  if (!replay) return null;
  // Nothing about a command still processing is known yet: in progress, whatever this request is.
  if (replay.status !== "committed") {
    if (replay.requestHash !== requestHash) {
      throw commandRunning("Return command is still processing under this command key. Retry it shortly.");
    }
    throw new ServiceUnavailableError(
      "Return command is still processing. Retry with the same command key.",
    );
  }
  if (replay.requestHash !== requestHash) {
    throw keyReused();
  }
  return parseCommandResult(replay.responsePayload);
}

function uniqueIds(ids: readonly string[], label: string): void {
  if (new Set(ids).size !== ids.length) {
    throw new ValidationError(`${label} cannot contain duplicate rows.`);
  }
}

const returnHeaderFields = {
  id: orderReturns.id,
  orderId: orderReturns.orderId,
  status: orderReturns.status,
  reason: orderReturns.reason,
  notes: orderReturns.notes,
  actorType: orderReturns.actorType,
  actorId: orderReturns.actorId,
  source: orderReturns.source,
  sourceReferenceId: orderReturns.sourceReferenceId,
  version: orderReturns.version,
  activeOrderKey: orderReturns.activeOrderKey,
  activeCommandKey: orderReturns.activeCommandKey,
  activeCommandStartedAt: orderReturns.activeCommandStartedAt,
  requestedAt: orderReturns.requestedAt,
  approvedAt: orderReturns.approvedAt,
  receivingStartedAt: orderReturns.receivingStartedAt,
  completedAt: orderReturns.completedAt,
  rejectedAt: orderReturns.rejectedAt,
  cancelledAt: orderReturns.cancelledAt,
  createdAt: orderReturns.createdAt,
  updatedAt: orderReturns.updatedAt,
};

const returnLineFields = {
  id: orderReturnLines.id,
  orderItemId: orderReturnLines.orderItemId,
  variantId: orderReturnLines.variantId,
  inventoryTracked: orderReturnLines.inventoryTracked,
  requestedQuantity: orderReturnLines.requestedQuantity,
  approvedQuantity: orderReturnLines.approvedQuantity,
  receivedQuantity: orderReturnLines.receivedQuantity,
  restockQuantity: orderReturnLines.restockQuantity,
  damagedQuantity: orderReturnLines.damagedQuantity,
  untrackedQuantity: orderReturnLines.untrackedQuantity,
  rejectedQuantity: orderReturnLines.rejectedQuantity,
  reason: orderReturnLines.reason,
  notes: orderReturnLines.notes,
};

const returnReceiptFields = {
  id: orderReturnReceiptLines.id,
  returnLineId: orderReturnReceiptLines.returnLineId,
  receivedQuantity: orderReturnReceiptLines.receivedQuantity,
  restockQuantity: orderReturnReceiptLines.restockQuantity,
  damagedQuantity: orderReturnReceiptLines.damagedQuantity,
  untrackedQuantity: orderReturnReceiptLines.untrackedQuantity,
  actorType: orderReturnReceiptLines.actorType,
  actorId: orderReturnReceiptLines.actorId,
  inventoryMovementId: orderReturnReceiptLines.inventoryMovementId,
  restockLocationId: orderReturnReceiptLines.restockLocationId,
  notes: orderReturnReceiptLines.notes,
  createdAt: orderReturnReceiptLines.createdAt,
};

/**
 * Units of a line that physically reached the buyer and can come back
 * (F12): the ledger's handed-over quantity for ship and pickup lines, exactly
 * as the return triggers bound it.
 */
const returnableLineColumns = {
  fulfilledQuantity: orderItems.fulfilledQuantity,
  fulfillmentType: orderItems.fulfillmentType,
  quantity: orderItems.quantity,
};

/** Goods can come back; a service, a download or a gift card can't. */
const comesBack = (item: { fulfillmentType: string }) => item.fulfillmentType === "ship" || item.fulfillmentType === "pickup";

function handedOverQuantity(item: {
  fulfilledQuantity: number;
  fulfillmentType: string;
}): number {
  return comesBack(item) ? item.fulfilledQuantity : 0;
}

/** What is still returnable per order item, and whether a receipt on one of the order's returns is claimed. */
/**
 * How many units can still be asked back: those sent, less every unit a return
 * names, one only asked for included. It is no measure of what is back: a unit
 * is back when it was received (`receivedUnitsSql`), so this stays in here.
 */
async function loadOrderReturnState(
  db: Database,
  orderId: string,
): Promise<{ remainingByItem: Map<string, number>; receiptClaimed: boolean }> {
  const [items, committedRows] = await Promise.all([
    db.select({ id: orderItems.id, ...returnableLineColumns })
      .from(orderItems)
      .where(eq(orderItems.orderId, orderId))
      .all(),
    db.select({
      orderItemId: orderReturnLines.orderItemId,
      requestedQuantity: orderReturnLines.requestedQuantity,
      approvedQuantity: orderReturnLines.approvedQuantity,
      status: orderReturns.status,
      activeOrderKey: orderReturns.activeOrderKey,
    })
      .from(orderReturnLines)
      .innerJoin(orderReturns, eq(orderReturns.id, orderReturnLines.returnId))
      .where(eq(orderReturnLines.orderId, orderId))
      .all(),
  ]);
  const committedByItem = new Map<string, number>();
  let receiptClaimed = false;
  for (const row of committedRows) {
    if (row.activeOrderKey !== null) receiptClaimed = true;
    const committed = row.status === "requested"
      ? row.requestedQuantity
      : row.status === "approved" || row.status === "receiving" || row.status === "completed"
        ? row.approvedQuantity
        : 0;
    committedByItem.set(row.orderItemId, (committedByItem.get(row.orderItemId) ?? 0) + committed);
  }
  const remainingByItem = new Map(items.map((item) => [
    item.id,
    Math.max(0, handedOverQuantity(item) - (committedByItem.get(item.id) ?? 0)),
  ]));
  return { remainingByItem, receiptClaimed };
}

/** A return's actions from its own row and whether any receipt on its order is claimed. */
function actionsOf(header: { status: string; activeOrderKey: string | null }, orderReceiptClaimed: boolean): ReturnActions {
  return returnActions({ status: header.status, orderReceiptClaimed, receiptClaimed: header.activeOrderKey !== null });
}

export async function getOrderReturn(
  db: Database,
  orderId: string,
  returnId: string,
): Promise<OrderReturnView> {
  const header = await db
    .select(returnHeaderFields)
    .from(orderReturns)
    .where(and(eq(orderReturns.id, returnId), eq(orderReturns.orderId, orderId)))
    .get();
  if (!header) throw new NotFoundError("Order return not found");
  const [lines, receipts] = await Promise.all([
    db.select(returnLineFields)
      .from(orderReturnLines)
      .where(eq(orderReturnLines.returnId, returnId))
      .orderBy(orderReturnLines.createdAt)
      .all(),
    db.select(returnReceiptFields)
      .from(orderReturnReceiptLines)
      .where(eq(orderReturnReceiptLines.returnId, returnId))
      .orderBy(orderReturnReceiptLines.createdAt)
      .all(),
  ]);
  const { remainingByItem, receiptClaimed } = await loadOrderReturnState(db, orderId);
  const {
    activeOrderKey: _activeOrderKey,
    activeCommandKey,
    activeCommandStartedAt,
    ...publicHeader
  } = header;
  return {
    ...publicHeader,
    status: header.status as OrderReturnStatus,
    source: header.source as OrderReturnSource,
    receiptRecovery: activeCommandKey
      ? { required: true, startedAt: commandStartedAt(activeCommandStartedAt) }
      : null,
    receipts,
    lines: lines.map((line) => ({
      ...line,
      remainingReturnableQuantity: remainingByItem.get(line.orderItemId) ?? 0,
    })),
    actions: actionsOf(header, receiptClaimed),
  };
}

export async function listOrderReturns(
  db: Database,
  orderId: string,
): Promise<OrderReturnView[]> {
  const headers = await db
    .select(returnHeaderFields)
    .from(orderReturns)
    .where(eq(orderReturns.orderId, orderId))
    .orderBy(sql`${orderReturns.createdAt} DESC`)
    .all();
  if (headers.length === 0) return [];
  const returnIds = headers.map((header) => header.id);
  const lines = await db
    .select({ returnId: orderReturnLines.returnId, ...returnLineFields })
    .from(orderReturnLines)
    .where(inJsonArray(orderReturnLines.returnId, returnIds))
    .orderBy(orderReturnLines.createdAt)
    .all();
  const receipts = await db
    .select({ returnId: orderReturnReceiptLines.returnId, ...returnReceiptFields })
    .from(orderReturnReceiptLines)
    .where(inJsonArray(orderReturnReceiptLines.returnId, returnIds))
    .orderBy(orderReturnReceiptLines.createdAt)
    .all();
  const linesByReturn = new Map<string, OrderReturnLineView[]>();
  const { remainingByItem } = await loadOrderReturnState(db, orderId);
  // Every return of the order is in `headers`: a claimed receipt on any of them holds them all.
  const orderReceiptClaimed = headers.some((header) => header.activeOrderKey !== null);
  for (const line of lines) {
    const { returnId, ...view } = line;
    const group = linesByReturn.get(returnId) ?? [];
    group.push({
      ...view,
      remainingReturnableQuantity: remainingByItem.get(view.orderItemId) ?? 0,
    });
    linesByReturn.set(returnId, group);
  }
  const receiptsByReturn = new Map<string, OrderReturnReceiptView[]>();
  for (const receipt of receipts) {
    const { returnId, ...view } = receipt;
    const group = receiptsByReturn.get(returnId) ?? [];
    group.push(view);
    receiptsByReturn.set(returnId, group);
  }
  return headers.map((header) => {
    const { activeOrderKey: _activeOrderKey, activeCommandKey, activeCommandStartedAt, ...publicHeader } = header;
    const returnLines = linesByReturn.get(header.id) ?? [];
    return {
      ...publicHeader,
      status: header.status as OrderReturnStatus,
      source: header.source as OrderReturnSource,
      receiptRecovery: activeCommandKey
        ? { required: true as const, startedAt: commandStartedAt(activeCommandStartedAt) }
        : null,
      receipts: receiptsByReturn.get(header.id) ?? [],
      lines: returnLines,
      actions: actionsOf(header, orderReceiptClaimed),
    };
  });
}

async function resultWithOrderStatus(
  db: Database,
  result: Omit<OrderReturnCommandResult, "wholeOrderReturned">,
): Promise<OrderReturnCommandResult> {
  const order = await db
    .select({ status: orders.status })
    .from(orders)
    .where(eq(orders.id, result.orderId))
    .get();
  return { ...result, wholeOrderReturned: order?.status === OrderStatus.RETURNED };
}

/** Whether units that were sent stay with the buyer once these come back too. */
async function buyerKeepsSome(db: Database, orderId: string, lines: CreateOrderReturnInput["lines"]): Promise<boolean> {
  const { remainingByItem } = await loadOrderReturnState(db, orderId);
  const units = (counts: Iterable<number>) => [...counts].reduce((sum, count) => sum + count, 0);
  return units(remainingByItem.values()) > units(lines.map((line) => line.quantity));
}

export async function createOrderReturn(
  db: Database,
  orderId: string,
  input: CreateOrderReturnInput,
  actor: OrderReturnActor,
  options: { source?: OrderReturnSource; sourceReferenceId?: string | null } = {},
): Promise<OrderReturnCommandResult> {
  uniqueIds(input.lines.map((line) => line.orderItemId), "Return lines");
  const source = options.source ?? "admin";
  const returnId = timeId("ret", nanoid(12));
  const identity = await buildCommandIdentity(
    orderId,
    "new",
    "create",
    input.commandKey,
    { ...input, source, sourceReferenceId: options.sourceReferenceId ?? null },
  );
  const replay = resolveReplay(
    await readCommandReplay(db, orderId, input.commandKey),
    identity.requestHash,
  );
  if (replay) return resultWithOrderStatus(db, replay);

  const order = await db
    .select({ id: orders.id, status: orders.status, version: orders.version })
    .from(orders)
    .where(eq(orders.id, orderId))
    .get();
  if (!order) throw new NotFoundError("Order not found");
  if (order.version !== input.expectedOrderVersion) {
    throw orderChanged("Order changed while the return was being prepared. Reload and try again.");
  }
  // A whole parcel still with the courier comes back as that parcel; a
  // return is for goods the customer received (R3-ORD-14), or for some items
  // the rider brought back from the door while the buyer kept the rest. They
  // may come back after the money did: a refunded order takes a return of
  // what it handed over.
  const partFromTheDoor = source === "admin" && order.status === OrderStatus.SHIPPED && await buyerKeepsSome(db, orderId, input.lines);
  if (!BUYER_RETURNABLE_STATUSES.has(order.status) && !partFromTheDoor) {
    throw new ValidationError(order.status === OrderStatus.SHIPPED
      ? "This order hasn't been delivered yet. If the whole parcel came back, press \"It is here\" on the parcel."
      : "Returns can be requested only after an order is delivered.");
  }

  // Nothing reached the buyer yet, so what comes back is what the rider brought: it is here, and nobody is left to ask for it.
  const itemsHere = input.itemsHere === true || (partFromTheDoor && !await db.select({ id: deliveryShipments.id }).from(deliveryShipments)
    .where(and(eq(deliveryShipments.orderId, orderId), inArray(deliveryShipments.status, [ShipmentStatus.DELIVERED, ShipmentStatus.PARTIAL_DELIVERED]))).limit(1).get());
  const status: OrderReturnStatus = itemsHere ? "approved" : "requested";

  const requestedIds = input.lines.map((line) => line.orderItemId);
  const itemRows = await db
    .select({
      id: orderItems.id,
      ...returnableLineColumns,
      variantId: orderItems.variantId,
      inventoryTracked: orderItems.inventoryTracked,
    })
    .from(orderItems)
    .where(and(eq(orderItems.orderId, orderId), inJsonArray(orderItems.id, requestedIds)))
    .all();
  if (itemRows.length !== requestedIds.length) {
    throw new ValidationError("One or more return lines no longer belong to this order.");
  }
  const itemById = new Map(itemRows.map((item) => [item.id, item]));
  for (const line of input.lines) {
    const item = itemById.get(line.orderItemId)!;
    if (handedOverQuantity(item) <= 0) {
      throw new ValidationError(comesBack(item)
        ? "Only items that were sent or picked up can be returned."
        : "Services and digital items can't be returned; refund them instead.", {
        orderItemId: item.id,
      });
    }
    if (item.inventoryTracked && !item.variantId) {
      throw new ValidationError("Tracked order item is missing its sellable SKU identity.", {
        orderItemId: item.id,
      });
    }
  }

  const existing = await db
    .select({
      orderItemId: orderReturnLines.orderItemId,
      requestedQuantity: orderReturnLines.requestedQuantity,
      approvedQuantity: orderReturnLines.approvedQuantity,
      status: orderReturns.status,
    })
    .from(orderReturnLines)
    .innerJoin(orderReturns, eq(orderReturns.id, orderReturnLines.returnId))
    .where(and(
      eq(orderReturnLines.orderId, orderId),
      inJsonArray(orderReturnLines.orderItemId, requestedIds),
    ))
    .all();
  const committedByItem = new Map<string, number>();
  for (const row of existing) {
    const committed = row.status === "requested"
      ? row.requestedQuantity
      : row.status === "approved" || row.status === "receiving" || row.status === "completed"
        ? row.approvedQuantity
        : 0;
    committedByItem.set(
      row.orderItemId,
      (committedByItem.get(row.orderItemId) ?? 0) + committed,
    );
  }
  for (const line of input.lines) {
    const item = itemById.get(line.orderItemId)!;
    if ((committedByItem.get(line.orderItemId) ?? 0) + line.quantity > handedOverQuantity(item)) {
      throw new ValidationError("That's more than was sent and not already returned.", {
        orderItemId: line.orderItemId,
        fulfilledQuantity: handedOverQuantity(item),
      });
    }
  }

  const baseResult: Omit<OrderReturnCommandResult, "wholeOrderReturned"> = {
    orderId,
    returnId,
    status,
    version: 1,
    restockedQuantity: 0,
  };
  const responsePayload = JSON.stringify({ ...baseResult, wholeOrderReturned: false });
  const activeClaim = db
    .select({ value: sql<number>`1` })
    .from(orderReturns)
    .where(and(eq(orderReturns.orderId, orderId), isNotNull(orderReturns.activeOrderKey)));
  const guardedHeaderInsert = db.insert(orderReturns).select(
    db.select({
      id: sql<string>`${returnId}`.as("id"),
      orderId: orders.id,
      status: sql<OrderReturnStatus>`${status}`.as("status"),
      reason: sql<string>`${input.reason}`.as("reason"),
      notes: sql<string | null>`${input.notes ?? null}`.as("notes"),
      actorType: sql<OrderReturnActor["type"]>`${actor.type}`.as("actor_type"),
      actorId: sql<string | null>`${actor.id ?? null}`.as("actor_id"),
      source: sql<OrderReturnSource>`${source}`.as("source"),
      sourceReferenceId: sql<string | null>`${options.sourceReferenceId ?? null}`.as("source_reference_id"),
      version: sql<number>`1`.as("version"),
      activeOrderKey: sql<string | null>`NULL`.as("active_order_key"),
      activeCommandKey: sql<string | null>`NULL`.as("active_command_key"),
      activeCommandHash: sql<string | null>`NULL`.as("active_command_hash"),
      activeCommandType: sql<string | null>`NULL`.as("active_command_type"),
      activeCommandStartedAt: sql<number | null>`NULL`.as("active_command_started_at"),
      owesRefund: sql<boolean>`0`.as("owes_refund"),
      requestedAt: sql<Date>`unixepoch()`.as("requested_at"),
      approvedAt: (itemsHere ? sql<Date | null>`unixepoch()` : sql<Date | null>`NULL`).as("approved_at"),
      receivingStartedAt: sql<Date | null>`NULL`.as("receiving_started_at"),
      completedAt: sql<Date | null>`NULL`.as("completed_at"),
      rejectedAt: sql<Date | null>`NULL`.as("rejected_at"),
      cancelledAt: sql<Date | null>`NULL`.as("cancelled_at"),
      createdAt: sql<Date>`unixepoch()`.as("created_at"),
      updatedAt: sql<Date>`unixepoch()`.as("updated_at"),
    })
      .from(orders)
      .where(and(
        eq(orders.id, orderId),
        eq(orders.version, input.expectedOrderVersion),
        notExists(activeClaim),
      )),
  ).returning({ id: orderReturns.id });
  const lineInserts = input.lines.map((line) => {
    const item = itemById.get(line.orderItemId)!;
    return db.insert(orderReturnLines).values({
      id: `rtl_${nanoid(20)}`,
      returnId,
      orderId,
      orderItemId: item.id,
      variantId: item.variantId,
      inventoryTracked: item.inventoryTracked,
      requestedQuantity: line.quantity,
      ...(itemsHere ? { approvedQuantity: line.quantity } : {}),
      reason: line.reason ?? null,
      notes: line.notes ?? null,
      createdAt: sql`unixepoch()`,
      updatedAt: sql`unixepoch()`,
    }).returning({ id: orderReturnLines.id });
  });
  const commandInsert = db.insert(orderReturnCommands).values({
    id: identity.commandId,
    orderId,
    returnId,
    commandKey: input.commandKey,
    commandType: "create",
    requestHash: identity.requestHash,
    status: "committed",
    responsePayload,
    actorType: actor.type,
    actorId: actor.id ?? null,
    createdAt: sql`unixepoch()`,
    updatedAt: sql`unixepoch()`,
  }).returning({ id: orderReturnCommands.id });
  const orderVersionUpdate = db.update(orders).set({
    version: input.expectedOrderVersion + 1,
    updatedAt: sql`unixepoch()`,
  }).where(and(
    eq(orders.id, orderId),
    eq(orders.version, input.expectedOrderVersion),
  )).returning({ id: orders.id });

  try {
    const results = await writeOrderRows(db, orderId, [guardedHeaderInsert, ...lineInserts, commandInsert, orderVersionUpdate]) as { id: string }[][];
    if (!results[0]?.length || !results.at(-1)?.length) {
      throw orderChanged("Order changed while the return was being created. Reload and try again.");
    }
  } catch (error) {
    if (isDatabaseError(error, CONSTRAINT_KINDS)) {
      const racedReplay = resolveReplay(
        await readCommandReplay(db, orderId, input.commandKey),
        identity.requestHash,
      );
      if (racedReplay) return resultWithOrderStatus(db, racedReplay);
      throw commandRunning("Return quantity or command identity conflicted with another request.");
    }
    throw error;
  }
  return resultWithOrderStatus(db, baseResult);
}

async function loadReturnCommandContext(db: Database, orderId: string, returnId: string) {
  const header = await db
    .select({
      id: orderReturns.id,
      status: orderReturns.status,
      version: orderReturns.version,
      activeOrderKey: orderReturns.activeOrderKey,
      activeCommandKey: orderReturns.activeCommandKey,
      activeCommandHash: orderReturns.activeCommandHash,
    })
    .from(orderReturns)
    .where(and(eq(orderReturns.id, returnId), eq(orderReturns.orderId, orderId)))
    .get();
  if (!header) throw new NotFoundError("Order return not found");
  const order = await db
    .select({ status: orders.status, version: orders.version, inventoryPool: orders.inventoryPool, heldPaymentId: heldPaymentIdSql(orderId) })
    .from(orders)
    .where(eq(orders.id, orderId))
    .get();
  if (!order) throw new NotFoundError("Order not found");
  const lines = await db
    .select({
      id: orderReturnLines.id,
      orderItemId: orderReturnLines.orderItemId,
      variantId: orderReturnLines.variantId,
      inventoryTracked: orderReturnLines.inventoryTracked,
      requestedQuantity: orderReturnLines.requestedQuantity,
      approvedQuantity: orderReturnLines.approvedQuantity,
      receivedQuantity: orderReturnLines.receivedQuantity,
      restockQuantity: orderReturnLines.restockQuantity,
      damagedQuantity: orderReturnLines.damagedQuantity,
      rejectedQuantity: orderReturnLines.rejectedQuantity,
      notes: orderReturnLines.notes,
    })
    .from(orderReturnLines)
    .where(eq(orderReturnLines.returnId, returnId))
    .all();
  return { header, order, lines };
}

function commandExists(db: Database, commandId: string) {
  return db
    .select({ value: sql<number>`1` })
    .from(orderReturnCommands)
    .where(eq(orderReturnCommands.id, commandId));
}

export async function approveOrderReturn(
  db: Database,
  orderId: string,
  returnId: string,
  input: ApproveOrderReturnInput,
  actor: OrderReturnActor,
): Promise<OrderReturnCommandResult> {
  uniqueIds(input.lines.map((line) => line.lineId), "Approval lines");
  const identity = await buildCommandIdentity(orderId, returnId, "approve", input.commandKey, input);
  const replay = resolveReplay(await readCommandReplay(db, orderId, input.commandKey), identity.requestHash);
  if (replay) return resultWithOrderStatus(db, replay);
  const context = await loadReturnCommandContext(db, orderId, returnId);
  if (context.header.version !== input.expectedVersion) {
    throw returnChanged("Return changed while approval was being prepared. Reload and try again.");
  }
  assertCommand(context.header.status, "approve", "approved or rejected");
  if (input.lines.length !== context.lines.length) {
    throw new ValidationError("Approval must decide every line in the return.");
  }
  const decisionById = new Map(input.lines.map((line) => [line.lineId, line]));
  let approvedTotal = 0;
  for (const line of context.lines) {
    const decision = decisionById.get(line.id);
    if (!decision) throw new ValidationError("Approval contains a line that does not belong to this return.");
    if (decision.approvedQuantity + decision.rejectedQuantity !== line.requestedQuantity) {
      throw new ValidationError("Approved and rejected quantities must decide every requested unit.", {
        lineId: line.id,
      });
    }
    approvedTotal += decision.approvedQuantity;
  }
  const nextStatus: OrderReturnStatus = approvedTotal > 0 ? "approved" : "rejected";
  const baseResult: Omit<OrderReturnCommandResult, "wholeOrderReturned"> = {
    orderId,
    returnId,
    status: nextStatus,
    version: input.expectedVersion + 1,
    restockedQuantity: 0,
  };
  const responsePayload = JSON.stringify({ ...baseResult, wholeOrderReturned: false });
  const activeClaim = db.select({ value: sql<number>`1` }).from(orderReturns).where(and(
    eq(orderReturns.orderId, orderId),
    isNotNull(orderReturns.activeOrderKey),
  ));
  const commandGuard = db.insert(orderReturnCommands).select(
    db.select({
      id: sql<string>`${identity.commandId}`.as("id"),
      orderId: orderReturns.orderId,
      returnId: orderReturns.id,
      commandKey: sql<string>`${input.commandKey}`.as("command_key"),
      commandType: sql<ReturnCommandType>`'approve'`.as("command_type"),
      requestHash: sql<string>`${identity.requestHash}`.as("request_hash"),
      requestPayload: sql<string | null>`NULL`.as("request_payload"),
      status: sql<string>`'committed'`.as("status"),
      responsePayload: sql<string>`${responsePayload}`.as("response_payload"),
      actorType: sql<OrderReturnActor["type"]>`${actor.type}`.as("actor_type"),
      actorId: sql<string | null>`${actor.id ?? null}`.as("actor_id"),
      createdAt: sql<Date>`unixepoch()`.as("created_at"),
      updatedAt: sql<Date>`unixepoch()`.as("updated_at"),
    })
      .from(orderReturns)
      .innerJoin(orders, eq(orders.id, orderReturns.orderId))
      .where(and(
        eq(orderReturns.id, returnId),
        eq(orderReturns.orderId, orderId),
        inArray(orderReturns.status, sourcesOf("approve")),
        eq(orderReturns.version, input.expectedVersion),
        eq(orders.version, context.order.version),
        notExists(activeClaim),
      )),
  ).returning({ id: orderReturnCommands.id });
  const commandRecordExists = commandExists(db, identity.commandId);
  const lineUpdates = context.lines.map((line) => {
    const decision = decisionById.get(line.id)!;
    return db.update(orderReturnLines).set({
      approvedQuantity: decision.approvedQuantity,
      rejectedQuantity: decision.rejectedQuantity,
      notes: decision.notes ?? line.notes,
      updatedAt: sql`unixepoch()`,
    }).where(and(
      eq(orderReturnLines.id, line.id),
      eq(orderReturnLines.returnId, returnId),
      exists(commandRecordExists),
    )).returning({ id: orderReturnLines.id });
  });
  const headerUpdate = db.update(orderReturns).set({
    status: nextStatus,
    version: input.expectedVersion + 1,
    notes: input.notes ?? undefined,
    approvedAt: nextStatus === "approved" ? sql`unixepoch()` : null,
    rejectedAt: nextStatus === "rejected" ? sql`unixepoch()` : null,
    updatedAt: sql`unixepoch()`,
  }).where(and(
    eq(orderReturns.id, returnId),
    inArray(orderReturns.status, sourcesOf("approve")),
    eq(orderReturns.version, input.expectedVersion),
    exists(commandRecordExists),
  )).returning({ id: orderReturns.id });
  const orderUpdate = db.update(orders).set({
    version: context.order.version + 1,
    updatedAt: sql`unixepoch()`,
  }).where(and(
    eq(orders.id, orderId),
    eq(orders.version, context.order.version),
    exists(commandRecordExists),
  )).returning({ id: orders.id });
  try {
    const results = await writeOrderRows(db, orderId, [commandGuard, ...lineUpdates, headerUpdate, orderUpdate]) as { id: string }[][];
    if (!results[0]?.length || !results.at(-1)?.length) {
      throw returnChanged("Return changed while approval was being committed. Reload and try again.");
    }
  } catch (error) {
    if (isDatabaseError(error, CONSTRAINT_KINDS)) {
      const racedReplay = resolveReplay(await readCommandReplay(db, orderId, input.commandKey), identity.requestHash);
      if (racedReplay) return resultWithOrderStatus(db, racedReplay);
    }
    throw error;
  }
  return resultWithOrderStatus(db, baseResult);
}

/**
 * The parcels of an order whose units are all in the shop, whichever return
 * brought them, for the batch that received the last: nobody is asked about
 * them any more. One that shares an item with units still out waits for the
 * press, which finds nothing in it.
 */
export function endParcelsWithNothingOut(db: Database, orderId: string) {
  const empty = sql`EXISTS (SELECT 1 FROM ${orderFulfillments} WHERE ${qualifiedColumn(orderFulfillments.shipmentId)} = ${qualifiedColumn(deliveryShipments.id)} AND ${qualifiedColumn(orderFulfillments.status)} = 'active')
    AND NOT EXISTS (SELECT 1 FROM ${orderFulfillments}
      INNER JOIN ${orderFulfillmentLines} ON ${qualifiedColumn(orderFulfillmentLines.fulfillmentId)} = ${qualifiedColumn(orderFulfillments.id)}
      INNER JOIN ${orderItems} ON ${qualifiedColumn(orderItems.id)} = ${qualifiedColumn(orderFulfillmentLines.orderItemId)}
      WHERE ${qualifiedColumn(orderFulfillments.shipmentId)} = ${qualifiedColumn(deliveryShipments.id)} AND ${qualifiedColumn(orderFulfillments.status)} = 'active' AND ${unitsOutSql()} > 0)`;
  return [
    shipmentMove(db, ShipmentStatus.RETURNED, "courier", and(eq(deliveryShipments.orderId, orderId), notInArray(deliveryShipments.status, [ShipmentStatus.DELIVERED, ShipmentStatus.RETURNED]), empty), { returningAt: null, pickedUpAt: null }),
    // One that ended by name, or was delivered in part, keeps its state.
    db.update(deliveryShipments).set({ returningAt: null, pickedUpAt: null }).where(and(eq(deliveryShipments.orderId, orderId), isNotNull(deliveryShipments.returningAt), empty)),
  ];
}

/** A download, a service or a gift card stays with the buyer: an order that has one is never returned as a whole. */
async function shouldMarkWholeOrderReturned(
  db: Database,
  orderId: string,
  returnId: string,
  nextReceivedByLineId: ReadonlyMap<string, number>,
): Promise<boolean> {
  const items = await db
    .select({ id: orderItems.id, ...returnableLineColumns })
    .from(orderItems)
    .where(eq(orderItems.orderId, orderId))
    .all();
  if (!items.every((item) => comesBack(item))) return false;
  const fulfilledItems = items
    .map((item) => ({ id: item.id, handedOver: handedOverQuantity(item) }))
    .filter((item) => item.handedOver > 0);
  if (fulfilledItems.length === 0) return false;
  const receivedRows = await db
    .select({
      returnId: orderReturnLines.returnId,
      lineId: orderReturnLines.id,
      orderItemId: orderReturnLines.orderItemId,
      receivedQuantity: orderReturnLines.receivedQuantity,
      status: orderReturns.status,
    })
    .from(orderReturnLines)
    .innerJoin(orderReturns, eq(orderReturns.id, orderReturnLines.returnId))
    .where(eq(orderReturnLines.orderId, orderId))
    .all();
  const receivedByItem = new Map<string, number>();
  for (const row of receivedRows) {
    if (row.status === "cancelled" || row.status === "rejected") continue;
    const received = row.returnId === returnId
      ? (nextReceivedByLineId.get(row.lineId) ?? row.receivedQuantity)
      : row.receivedQuantity;
    receivedByItem.set(
      row.orderItemId,
      (receivedByItem.get(row.orderItemId) ?? 0) + received,
    );
  }
  return fulfilledItems.every((item) => (receivedByItem.get(item.id) ?? 0) === item.handedOver);
}

/**
 * The store's own warranties end with the goods: once every unit of a line that was handed over is
 * back. An app ends its own coverage unit by unit (`voidAppWarranties`).
 */
function endReturnedWarranties(db: Database, orderId: string) {
  const itemId = qualifiedColumn(orderItemWarranties.orderItemId);
  return db.update(orderItemWarranties).set({ voidedAt: sql`unixepoch()` }).where(and(
    eq(orderItemWarranties.orderId, orderId),
    isNull(orderItemWarranties.appId),
    isNull(orderItemWarranties.voidedAt),
    sql`(SELECT sum(back.received_quantity) FROM ${orderReturnLines} AS back WHERE back.order_item_id = ${itemId})
      >= (SELECT sold.fulfilled_quantity FROM ${orderItems} AS sold WHERE sold.id = ${itemId})`,
  ));
}

/** What is due, held and owed once goods came back, for the batch that receives them, after its receipt. */
async function moneyAfterGoodsCameBack(db: Database, orderId: string, heldPaymentId: string | null) {
  return [
    // What came back is not part of what the buyer pays for: a page open for the amount before is closed.
    requestSessionCancelStatement(db, orderId, sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${orders.id} = ${orderId} AND ${orders.balanceDueMinor} > 0)`),
    owesLessForReturnedGoods(db, orderId),
    ...await letHoldGoStatements(db, {
      orderId,
      heldPaymentId,
      reason: "Nothing is due once the goods came back",
      when: sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${orders.id} = ${orderId} AND (${orders.balanceDueMinor} = 0 OR ${inArray(orders.status, [...PAYMENT_BLOCKED_ORDER_STATUSES])}))`,
    }),
    ...markMoneyOwedBack(db, orderId),
  ];
}

/** Units of a parcel in the store's hands again. */
export interface ReceivedParcelLine {
  orderItemId: string;
  variantId: string | null;
  inventoryTracked: boolean;
  receivedQuantity: number;
  /** Of them, those on the shelf again (a tracked item). */
  restockQuantity: number;
  /** Those that cannot be sold again, damaged or missing, of an item without counted stock too. */
  damagedQuantity: number;
  movementId: string | null;
  locationId: string | null;
}

const backText = (key: string): SQL => sql.raw(`CAST(json_extract(back_line.value, '$.${key}') AS TEXT)`);
const backUnits = (key: string): SQL => sql.raw(`CAST(json_extract(back_line.value, '$.${key}') AS INTEGER)`);
const item = { id: qualifiedColumn(orderItems.id), variantId: qualifiedColumn(orderItems.variantId), inventoryTracked: qualifiedColumn(orderItems.inventoryTracked) };

/**
 * A parcel the courier brought back, as a return received whole in the
 * caller's own batch: asked for, approved and received at once, then the
 * warranties and the money that follow it. The caller proves the order and
 * the parcel, and moves both.
 */
export async function receivedParcelReturn(
  db: Database,
  input: { orderId: string; shipmentId: string; commandKey: string; heldPaymentId: string | null; notes: string | null; actorId: string | null; lines: readonly ReceivedParcelLine[] },
) {
  const { orderId, shipmentId, commandKey } = input;
  const returnId = timeId("ret", nanoid(12));
  const actor = { actorType: input.actorId ? "admin" as const : "system" as const, actorId: input.actorId };
  const identity = await buildCommandIdentity(orderId, returnId, "receive", commandKey, input.lines);
  const now = sql`unixepoch()`;
  const lines = input.lines.map((line) => ({ ...line, id: `rtl_${nanoid(20)}` }));
  const rows = JSON.stringify(lines.map((line) => ({
    id: line.id, receipt: `rrl_${nanoid(20)}`, item: line.orderItemId, units: line.receivedQuantity, good: line.restockQuantity,
    damaged: line.damagedQuantity, untracked: line.receivedQuantity - line.restockQuantity - line.damagedQuantity,
    by: input.actorId, movement: line.movementId, location: line.locationId,
  })));
  const total = (pick: (line: ReceivedParcelLine) => number) => input.lines.reduce((sum, line) => sum + pick(line), 0);
  const result: OrderReturnCommandResult = {
    orderId, returnId, status: "completed", version: 2, restockedQuantity: total((line) => line.restockQuantity), wholeOrderReturned: false,
  };
  const statements = [
    db.insert(orderReturns).values({ id: returnId, orderId, status: "requested", reason: "Returned by the courier", notes: input.notes, ...actor, source: "courier_return", sourceReferenceId: shipmentId }),
    // One statement each for all the lines, as the order's own commit writes them.
    db.insert(orderReturnLines).select(sql`
      SELECT ${backText("id")}, ${returnId}, ${orderId}, ${item.id}, ${item.variantId}, ${item.inventoryTracked}, ${backUnits("units")}, ${backUnits("units")}, 0, 0, 0, 0, NULL, NULL, ${now}, ${now}, 0
      FROM json_each(${rows}) AS back_line CROSS JOIN ${orderItems} WHERE ${item.id} = ${backText("item")}`),
    db.update(orderReturns).set({
      status: "approved", approvedAt: now, receivingStartedAt: now, activeOrderKey: orderId, activeCommandKey: commandKey,
      activeCommandHash: identity.requestHash, activeCommandType: "receive", activeCommandStartedAt: now,
    }).where(eq(orderReturns.id, returnId)),
    db.insert(orderReturnCommands).values({
      id: identity.commandId, orderId, returnId, commandKey, commandType: "receive", requestHash: identity.requestHash,
      requestPayload: stableStringify(input.lines), status: "processing", ...actor,
    }),
    db.insert(orderReturnReceiptLines).select(sql`
      SELECT ${backText("receipt")}, ${identity.commandId}, ${returnId}, ${backText("id")}, ${orderId}, ${item.variantId}, ${backUnits("units")}, ${backUnits("good")}, ${backUnits("damaged")},
        ${actor.actorType}, ${backText("by")}, ${backText("movement")}, NULL, ${now}, ${backText("location")}, ${backUnits("untracked")}
      FROM json_each(${rows}) AS back_line CROSS JOIN ${orderItems} WHERE ${item.id} = ${backText("item")}`),
    db.update(orderReturns).set({
      status: "completed", version: 2, completedAt: now, updatedAt: now,
      activeOrderKey: null, activeCommandKey: null, activeCommandHash: null, activeCommandType: null, activeCommandStartedAt: null,
    }).where(eq(orderReturns.id, returnId)),
    db.update(orderReturnCommands).set({ status: "committed", responsePayload: JSON.stringify(result), updatedAt: now }).where(eq(orderReturnCommands.id, identity.commandId)),
    endReturnedWarranties(db, orderId),
    ...await moneyAfterGoodsCameBack(db, orderId, input.heldPaymentId),
  ];
  return { returnId, statements };
}

/** An untracked item's received units that are neither restocked nor marked damaged. */
function untrackedReceiptQuantity(
  line: { inventoryTracked: boolean },
  receipt: { receivedQuantity: number; restockQuantity: number; damagedQuantity: number },
): number {
  return line.inventoryTracked ? 0 : receipt.receivedQuantity - receipt.restockQuantity - receipt.damagedQuantity;
}

export async function receiveOrderReturn(
  db: Database,
  orderId: string,
  returnId: string,
  input: ReceiveOrderReturnInput,
  actor: OrderReturnActor,
): Promise<OrderReturnCommandResult> {
  uniqueIds(input.lines.map((line) => line.lineId), "Receipt lines");
  const identity = await buildCommandIdentity(orderId, returnId, "receive", input.commandKey, input);
  const existingCommand = await readCommandReplay(db, orderId, input.commandKey);
  if (existingCommand?.status === "committed") {
    // The stored result says whether this receipt returned the order.
    return resolveReplay(existingCommand, identity.requestHash)!;
  }
  // A receipt still processing (running, or its Worker died) is resumed only by the same request.
  if (existingCommand && existingCommand.requestHash !== identity.requestHash) {
    throw commandRunning("Return receipt is still processing under this command key. Retry it shortly.");
  }
  const receiptActor: OrderReturnActor = existingCommand
    ? { type: existingCommand.actorType, id: existingCommand.actorId }
    : actor;

  let context = await loadReturnCommandContext(db, orderId, returnId);
  if (context.header.version !== input.expectedVersion) {
    throw returnChanged("Return changed while receipt was being prepared. Reload and try again.");
  }
  assertCommand(context.header.status, "receive", "received");
  const receiptById = new Map(input.lines.map((line) => [line.lineId, line]));
  for (const receipt of input.lines) {
    const line = context.lines.find((candidate) => candidate.id === receipt.lineId);
    if (!line) throw new ValidationError("Receipt contains a line that does not belong to this return.");
    if (receipt.receivedQuantity > line.approvedQuantity - line.receivedQuantity) {
      throw new ValidationError("Received quantity exceeds the approved quantity still outstanding.", {
        lineId: line.id,
      });
    }
    if (receipt.restockQuantity > 0 && (!line.inventoryTracked || !line.variantId)) {
      throw new ValidationError("Stock isn't tracked for this item, so it can't go back into stock.", {
        lineId: line.id,
      });
    }
    // Stock that is counted needs every unit's disposition; an untracked item's
    // other units are only received (`untrackedQuantity`), never assumed damaged.
    if (line.inventoryTracked && receipt.restockQuantity + receipt.damagedQuantity !== receipt.receivedQuantity) {
      throw new ValidationError("Restock and damaged quantities must account for every received unit.", {
        lineId: line.id,
      });
    }
  }

  if (!existingCommand) {
    const activeClaim = db.select({ value: sql<number>`1` }).from(orderReturns).where(and(
      eq(orderReturns.orderId, orderId),
      isNotNull(orderReturns.activeOrderKey),
    ));
    const commandClaim = db.insert(orderReturnCommands).select(
      db.select({
        id: sql<string>`${identity.commandId}`.as("id"),
        orderId: orderReturns.orderId,
        returnId: orderReturns.id,
        commandKey: sql<string>`${input.commandKey}`.as("command_key"),
        commandType: sql<ReturnCommandType>`'receive'`.as("command_type"),
        requestHash: sql<string>`${identity.requestHash}`.as("request_hash"),
        requestPayload: sql<string>`${stableStringify(input)}`.as("request_payload"),
        status: sql<string>`'processing'`.as("status"),
        responsePayload: sql<string | null>`NULL`.as("response_payload"),
        actorType: sql<OrderReturnActor["type"]>`${actor.type}`.as("actor_type"),
        actorId: sql<string | null>`${actor.id ?? null}`.as("actor_id"),
        createdAt: sql<Date>`unixepoch()`.as("created_at"),
        updatedAt: sql<Date>`unixepoch()`.as("updated_at"),
      })
        .from(orderReturns)
        .innerJoin(orders, eq(orders.id, orderReturns.orderId))
        .where(and(
          eq(orderReturns.id, returnId),
          eq(orderReturns.orderId, orderId),
          inArray(orderReturns.status, sourcesOf("receive")),
          eq(orderReturns.version, input.expectedVersion),
          eq(orders.version, context.order.version),
          notExists(activeClaim),
        )),
    ).returning({ id: orderReturnCommands.id });
    const commandRecordExists = commandExists(db, identity.commandId);
    const headerClaim = db.update(orderReturns).set({
      activeOrderKey: orderId,
      activeCommandKey: input.commandKey,
      activeCommandHash: identity.requestHash,
      activeCommandType: "receive",
      activeCommandStartedAt: sql`unixepoch()`,
      updatedAt: sql`unixepoch()`,
    }).where(and(
      eq(orderReturns.id, returnId),
      eq(orderReturns.version, input.expectedVersion),
      exists(commandRecordExists),
    )).returning({ id: orderReturns.id });
    const orderClaim = db.update(orders).set({
      version: context.order.version + 1,
      updatedAt: sql`unixepoch()`,
    }).where(and(
      eq(orders.id, orderId),
      eq(orders.version, context.order.version),
      exists(commandRecordExists),
    )).returning({ id: orders.id });
    try {
      const claimResults = await writeOrderRows(db, orderId, [commandClaim, headerClaim, orderClaim]) as { id: string }[][];
      if (!claimResults.every((result) => result?.length)) {
        throw commandRunning("Another return or order command won the receipt claim. Reload and try again.");
      }
    } catch (error) {
      if (isDatabaseError(error, CONSTRAINT_KINDS)) {
        const raced = await readCommandReplay(db, orderId, input.commandKey);
        if (!raced || raced.requestHash !== identity.requestHash) {
          throw commandRunning("Another return receipt is already in progress for this order.");
        }
      } else {
        throw error;
      }
    }
    context = await loadReturnCommandContext(db, orderId, returnId);
  } else if (
    context.header.activeCommandKey !== input.commandKey
    || context.header.activeCommandHash !== identity.requestHash
  ) {
    throw new ServiceUnavailableError(
      "Return receipt claim requires reconciliation. Retry the original command key.",
    );
  }

  const movementByLineId = new Map<string, string | null>();
  const restockLocationByLineId = new Map<string, string | null>();
  const availabilityTransitionVariantIds = new Set<string>();
  const inventoryPool = context.order.inventoryPool === "preorder"
    || context.order.inventoryPool === "backorder"
    ? context.order.inventoryPool
    : "regular";
  for (const line of context.lines) {
    const receipt = receiptById.get(line.id);
    if (!receipt || receipt.restockQuantity === 0) continue;
    const impact = await applyClaimedInventoryEntryBatchWithImpact(db, {
      orderId,
      operation: "restore",
      entries: [{ variantId: line.variantId!, quantity: receipt.restockQuantity }],
      claimKey: `return-receipt:v1:${returnId}:${input.commandKey}:${line.id}`,
      pool: inventoryPool,
      createdBy: receiptActor.id ?? null,
      locationId: input.restockLocationId ?? null,
    });
    movementByLineId.set(line.id, impact.movementIds[0] ?? null);
    restockLocationByLineId.set(line.id, impact.locationIdByVariant[line.variantId!] ?? null);
    for (const variantId of impact.availabilityTransitionVariantIds) {
      availabilityTransitionVariantIds.add(variantId);
    }
  }

  const nextReceivedByLineId = new Map<string, number>();
  for (const line of context.lines) {
    const receipt = receiptById.get(line.id);
    nextReceivedByLineId.set(
      line.id,
      line.receivedQuantity + (receipt?.receivedQuantity ?? 0),
    );
  }
  const completed = context.lines.every(
    (line) => nextReceivedByLineId.get(line.id) === line.approvedQuantity,
  );
  const nextStatus: OrderReturnStatus = completed ? "completed" : "receiving";
  // Only a receipt that closes a still-open order returns it (and tells the
  // buyer). A courier return already marked the order returned and sent that
  // message; receiving the parcel is warehouse work (R2-ORD-08).
  const wholeOrderReturned = completed
    && WHOLE_RETURN_FROM_STATUSES.includes(context.order.status as never)
    && await shouldMarkWholeOrderReturned(
    db,
    orderId,
    returnId,
    nextReceivedByLineId,
  );
  const restockedQuantity = input.lines.reduce((total, line) => total + line.restockQuantity, 0);
  const baseResult: Omit<OrderReturnCommandResult, "wholeOrderReturned"> = {
    orderId,
    returnId,
    status: nextStatus,
    version: input.expectedVersion + 1,
    restockedQuantity,
    availabilityTransitionVariantIds: [...availabilityTransitionVariantIds],
  };
  const responsePayload = JSON.stringify({ ...baseResult, wholeOrderReturned });
  const activePredicate = and(
    eq(orderReturns.id, returnId),
    inArray(orderReturns.status, sourcesOf("receive")),
    eq(orderReturns.version, input.expectedVersion),
    eq(orderReturns.activeCommandKey, input.commandKey),
    eq(orderReturns.activeCommandHash, identity.requestHash),
  );
  const receiptInserts = context.lines.flatMap((line) => {
    const receipt = receiptById.get(line.id);
    if (!receipt) return [];
    return [db.insert(orderReturnReceiptLines).select(
      db.select({
        id: sql<string>`${`rrl_${nanoid(20)}`}`.as("id"),
        commandId: orderReturnCommands.id,
        returnId: orderReturns.id,
        returnLineId: orderReturnLines.id,
        orderId: orderReturns.orderId,
        variantId: orderReturnLines.variantId,
        receivedQuantity: sql<number>`${receipt.receivedQuantity}`.as("received_quantity"),
        restockQuantity: sql<number>`${receipt.restockQuantity}`.as("restock_quantity"),
        damagedQuantity: sql<number>`${receipt.damagedQuantity}`.as("damaged_quantity"),
        actorType: sql<OrderReturnActor["type"]>`${receiptActor.type}`.as("actor_type"),
        actorId: sql<string | null>`${receiptActor.id ?? null}`.as("actor_id"),
        inventoryMovementId: sql<string | null>`${movementByLineId.get(line.id) ?? null}`.as("inventory_movement_id"),
        notes: sql<string | null>`${receipt.notes ?? null}`.as("notes"),
        createdAt: sql<Date>`unixepoch()`.as("created_at"),
        restockLocationId: sql<string | null>`${restockLocationByLineId.get(line.id) ?? null}`.as("restock_location_id"),
        untrackedQuantity: sql<number>`${untrackedReceiptQuantity(line, receipt)}`.as("untracked_quantity"),
      })
        .from(orderReturnLines)
        .innerJoin(orderReturns, eq(orderReturns.id, orderReturnLines.returnId))
        .innerJoin(orderReturnCommands, eq(orderReturnCommands.id, identity.commandId))
        .where(and(
          eq(orderReturnLines.id, line.id),
          eq(orderReturnLines.returnId, returnId),
          activePredicate,
          eq(orderReturnCommands.status, "processing"),
          eq(orderReturnCommands.requestHash, identity.requestHash),
        )),
    ).returning({ id: orderReturnReceiptLines.id })];
  });
  const headerFinalize = db.update(orderReturns).set({
    status: nextStatus,
    version: input.expectedVersion + 1,
    notes: input.notes ?? undefined,
    activeOrderKey: null,
    activeCommandKey: null,
    activeCommandHash: null,
    activeCommandType: null,
    activeCommandStartedAt: null,
    receivingStartedAt: context.header.status === "approved" ? sql`unixepoch()` : undefined,
    completedAt: completed ? sql`unixepoch()` : null,
    updatedAt: sql`unixepoch()`,
  }).where(activePredicate).returning({ id: orderReturns.id });
  const commandFinalize = db.update(orderReturnCommands).set({
    status: "committed",
    responsePayload,
    updatedAt: sql`unixepoch()`,
  }).where(and(
    eq(orderReturnCommands.id, identity.commandId),
    eq(orderReturnCommands.status, "processing"),
    eq(orderReturnCommands.requestHash, identity.requestHash),
  )).returning({ id: orderReturnCommands.id });
  // The order moves from the status the result was decided on; any other change to it (its notes, its
  // money) doesn't matter. A status that moved meanwhile decides the receipt again, from the claim.
  const orderStillReturnable = and(eq(orders.id, orderId), eq(orders.status, context.order.status));
  const finalQueries = [
    ...receiptInserts,
    headerFinalize,
    commandFinalize,
    endReturnedWarranties(db, orderId),
    ...endParcelsWithNothingOut(db, orderId),
    ...(wholeOrderReturned
      ? [
          buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${orderStillReturnable})`, RETURN_ORDER_MOVED),
          db.update(orders).set({
            status: OrderStatus.RETURNED,
            version: sql`${orders.version} + 1`,
            updatedAt: sql`unixepoch()`,
          }).where(eq(orders.id, orderId)),
          requestSessionCancelStatement(db, orderId, sql`1 = 1`),
        ]
      // Units that came back cost the store nothing any more: the order reads as changed.
      : [db.update(orders).set({ updatedAt: sql`unixepoch()` }).where(eq(orders.id, orderId))]),
    ...await moneyAfterGoodsCameBack(db, orderId, context.order.heldPaymentId),
  ];
  let finalizeResults: { id: string }[][];
  try {
    finalizeResults = await writeOrderRows(db, orderId, finalQueries) as { id: string }[][];
  } catch (error) {
    if (!isBatchGuardError(error, RETURN_ORDER_MOVED)) throw error;
    return receiveOrderReturn(db, orderId, returnId, input, actor);
  }
  const headerIndex = receiptInserts.length;
  const commandIndex = headerIndex + 1;
  if (
    finalizeResults.slice(0, receiptInserts.length).some((result) => !result?.length)
    || !finalizeResults[headerIndex]?.length
    || !finalizeResults[commandIndex]?.length
  ) {
    throw new ServiceUnavailableError(
      "Return stock was reconciled but receipt finalization requires retry with the same command key.",
    );
  }
  return { ...baseResult, wholeOrderReturned };
}

/**
 * Resume a claimed receipt from durable server state. This is intentionally
 * keyed by the return rather than a browser-held idempotency key: an operator
 * can recover after a lost response or page reload without re-entering a
 * disposition that may already have changed stock.
 */
export async function reconcileOrderReturnReceipt(
  db: Database,
  orderId: string,
  returnId: string,
): Promise<OrderReturnCommandResult> {
  const active = await db
    .select({
      commandKey: orderReturns.activeCommandKey,
      commandHash: orderReturns.activeCommandHash,
    })
    .from(orderReturns)
    .where(and(eq(orderReturns.id, returnId), eq(orderReturns.orderId, orderId)))
    .get();
  if (!active) throw new NotFoundError("Order return not found");
  if (!active.commandKey || !active.commandHash) {
    throw new ValidationError("This return has no receipt reconciliation in progress.");
  }

  const command = await db
    .select({
      requestHash: orderReturnCommands.requestHash,
      requestPayload: orderReturnCommands.requestPayload,
      status: orderReturnCommands.status,
      responsePayload: orderReturnCommands.responsePayload,
      actorType: orderReturnCommands.actorType,
      actorId: orderReturnCommands.actorId,
    })
    .from(orderReturnCommands)
    .where(and(
      eq(orderReturnCommands.orderId, orderId),
      eq(orderReturnCommands.returnId, returnId),
      eq(orderReturnCommands.commandKey, active.commandKey),
      eq(orderReturnCommands.commandType, "receive"),
    ))
    .get();
  if (!command || command.requestHash !== active.commandHash) {
    throw new ServiceUnavailableError(
      "Return receipt recovery evidence is incomplete and requires manual reconciliation.",
    );
  }
  if (command.status === "committed") {
    return parseCommandResult(command.responsePayload);
  }
  if (!command.requestPayload) {
    throw new ServiceUnavailableError(
      "Return receipt recovery payload is missing and requires manual reconciliation.",
    );
  }

  let rawInput: unknown;
  try {
    rawInput = JSON.parse(command.requestPayload);
  } catch {
    throw new ServiceUnavailableError(
      "Return receipt recovery payload is unreadable and requires manual reconciliation.",
    );
  }
  const parsed = receiveOrderReturnSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new ServiceUnavailableError(
      "Return receipt recovery payload is invalid and requires manual reconciliation.",
    );
  }
  return receiveOrderReturn(db, orderId, returnId, parsed.data, {
    type: command.actorType,
    id: command.actorId,
  });
}

export async function cancelOrderReturn(
  db: Database,
  orderId: string,
  returnId: string,
  input: CancelOrderReturnInput,
  actor: OrderReturnActor,
): Promise<OrderReturnCommandResult> {
  const identity = await buildCommandIdentity(orderId, returnId, "cancel", input.commandKey, input);
  const replay = resolveReplay(await readCommandReplay(db, orderId, input.commandKey), identity.requestHash);
  if (replay) return resultWithOrderStatus(db, replay);
  const context = await loadReturnCommandContext(db, orderId, returnId);
  if (context.header.version !== input.expectedVersion) {
    throw returnChanged("Return changed while cancellation was being prepared. Reload and try again.");
  }
  // A received unit moves the return to receiving, which no cancel leaves.
  assertCommand(context.header.status, "cancel", "cancelled");
  const baseResult: Omit<OrderReturnCommandResult, "wholeOrderReturned"> = {
    orderId,
    returnId,
    status: "cancelled",
    version: input.expectedVersion + 1,
    restockedQuantity: 0,
  };
  const responsePayload = JSON.stringify({ ...baseResult, wholeOrderReturned: false });
  const commandGuard = db.insert(orderReturnCommands).select(
    db.select({
      id: sql<string>`${identity.commandId}`.as("id"),
      orderId: orderReturns.orderId,
      returnId: orderReturns.id,
      commandKey: sql<string>`${input.commandKey}`.as("command_key"),
      commandType: sql<ReturnCommandType>`'cancel'`.as("command_type"),
      requestHash: sql<string>`${identity.requestHash}`.as("request_hash"),
      requestPayload: sql<string | null>`NULL`.as("request_payload"),
      status: sql<string>`'committed'`.as("status"),
      responsePayload: sql<string>`${responsePayload}`.as("response_payload"),
      actorType: sql<OrderReturnActor["type"]>`${actor.type}`.as("actor_type"),
      actorId: sql<string | null>`${actor.id ?? null}`.as("actor_id"),
      createdAt: sql<Date>`unixepoch()`.as("created_at"),
      updatedAt: sql<Date>`unixepoch()`.as("updated_at"),
    }).from(orderReturns).innerJoin(orders, eq(orders.id, orderReturns.orderId)).where(and(
      eq(orderReturns.id, returnId),
      eq(orderReturns.orderId, orderId),
      inArray(orderReturns.status, sourcesOf("cancel")),
      eq(orderReturns.version, input.expectedVersion),
      eq(orders.version, context.order.version),
      notExists(db.select({ value: sql<number>`1` }).from(orderReturns).where(and(
        eq(orderReturns.orderId, orderId),
        isNotNull(orderReturns.activeOrderKey),
      ))),
    )),
  ).returning({ id: orderReturnCommands.id });
  const commandRecordExists = commandExists(db, identity.commandId);
  const headerUpdate = db.update(orderReturns).set({
    status: "cancelled",
    version: input.expectedVersion + 1,
    notes: input.notes ?? undefined,
    cancelledAt: sql`unixepoch()`,
    updatedAt: sql`unixepoch()`,
  }).where(and(
    eq(orderReturns.id, returnId),
    inArray(orderReturns.status, sourcesOf("cancel")),
    eq(orderReturns.version, input.expectedVersion),
    exists(commandRecordExists),
  )).returning({ id: orderReturns.id });
  const orderUpdate = db.update(orders).set({
    version: context.order.version + 1,
    updatedAt: sql`unixepoch()`,
  }).where(and(
    eq(orders.id, orderId),
    eq(orders.version, context.order.version),
    exists(commandRecordExists),
  )).returning({ id: orders.id });
  const results = await writeOrderRows(db, orderId, [commandGuard, headerUpdate, orderUpdate]) as { id: string }[][];
  if (!results.every((result) => result?.length)) {
    throw returnChanged("Return changed while cancellation was being committed. Reload and try again.");
  }
  return resultWithOrderStatus(db, baseResult);
}

export async function assertNoActiveReturnReceipt(
  db: Database,
  orderId: string,
): Promise<void> {
  const row = await db
    .select({ id: orderReturns.id, commandKey: orderReturns.activeCommandKey })
    .from(orderReturns)
    .where(and(eq(orderReturns.orderId, orderId), isNotNull(orderReturns.activeOrderKey)))
    .get();
  if (row) {
    throw commandRunning("A return receipt is being reconciled. Retry the order action after it completes.");
  }
}
