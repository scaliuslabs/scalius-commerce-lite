// Multi-SKU stock commands (migration 0109): receiving a purchase order and
// shipping, receiving or cancelling a transfer.
//
// One command commits as ONE batch, or not at all:
//   1. a subject guard (the purchase order or transfer, held, is still at the
//      revision and status the command was planned from);
//   2. the units, by so much for each SKU (stock-moves.ts): what buyers did
//      since the command was planned stands in nobody's way;
//   3. the inventory_commands replay row under the merchant's operation key;
//   4. the command's own document writes (line progress, receipt/transfer
//      links, unit costs, the subject's status and revision);
//   5. the product buyer-state refresh for the SKUs it moved.
// The level triggers keep sum(levels) = stock: a removal at a location
// without the units aborts the batch (INVENTORY_LEVEL_SHORTFALL). An exact
// retry replays the committed result; a changed request under the same key is
// refused. A lost race re-plans from fresh reads (bounded retries).

import type { BatchItem } from "drizzle-orm/batch";
import { eq, inArray, sql, type SQL } from "drizzle-orm";
import { buildBatchGuard, holdRows, isBatchGuardError, safeBatch, D1_ID_CHUNK_SIZE, isDatabaseError, type Database } from "@scalius/database/client";
import {
  inventoryCommands,
  inventoryLevels,
  inventoryLocations,
  inventoryMovements,
  productVariants,
  type InventoryCommandType,
} from "@scalius/database/schema";
import { AppError, ConflictError, NotFoundError, ServiceUnavailableError, ValidationError } from "@scalius/core/errors";
import { movedInteger, movedSku, movedText, stockMoveStatements, type StockMoveType } from "./stock-moves";
import {
  assertInventoryLocationCovers,
  inventoryLocationErrorFrom,
  isInventoryLevelShortfallError,
  isInventoryLocationRequiredError,
  type InventoryLocationRef,
} from "./locations";
import { normalizeInventoryOperationKey } from "./inventory-operations";
import { refreshLowStockAlerts } from "./alerts";
import { catalogBuyerStateRefreshStatementsForSkus, digitalStockError, isDigitalKind } from "../products";

const MAX_ATTEMPTS = 3;
const BASE_BACKOFF_MS = 40;
/** A command moves at most this many SKUs (one batch; purchase orders and transfers cap their lines). */
export const STOCK_COMMAND_MAX_LINES = 100;
/** A SKU no longer allows its line: planned again, which says why. */
const REFUSED_MARKER = "STOCK_COMMAND_REFUSED";
const SUBJECT_MARKER = "stock_command_subject_stale";

export interface StockCommandSkuState {
  id: string;
  sku: string;
  productId: string;
  stock: number;
  reservedStock: number;
  preorderStock: number;
  stockVersion: number;
  costMinor: number | null;
  fulfillmentKind: string;
  deletedAt: Date | null;
}

export interface StockCommandLine {
  variantId: string;
  location: InventoryLocationRef;
  type: Extract<StockMoveType, "received" | "transfer_out" | "transfer_in" | "transfer_lost" | "adjusted">;
  /**
   * Units moved; the type gives the sign (transfer_out removes, and
   * transfer_lost changes no counter: its units left when they shipped). An
   * `adjusted` line (a counted quantity set by a bulk stock run) carries its
   * own sign: a non-zero delta at its location.
   */
  quantity: number;
  notes: string;
  /** Units already on the road may still arrive for a SKU retired meanwhile. */
  allowRetired?: boolean;
  /**
   * The on-hand at the line's location its count was taken from (`adjusted`):
   * the line books the count less that, so it books only on that number. Units
   * that moved there since refuse the command (409 `stock_version_conflict`,
   * naming the SKU); orders that only hold units do not.
   */
  expectedOnHand?: number;
  /** The SKU's `stockVersion` a person's count was made against: any stock change since refuses the command in the same way. */
  expectedStockVersion?: number;
}

export interface StockCommandEdge {
  line: StockCommandLine;
  movementId: string;
  before: StockCommandSkuState;
  /** As planned from the read: what a command answers is what the rows say (`landed`). */
  stockAfter: number;
}

export interface StockCommandPlan<R> {
  lines: StockCommandLine[];
  /** The subject's row, held (`holdRows`): the batch's first statements. */
  holds: BatchItem<"sqlite">[];
  /** True while the subject is still what this plan was built from. */
  subjectGuard: SQL;
  /** The subject's revision once this command commits (orders its commands; unique per subject). */
  subjectRevisionAfter: number;
  /** The command's document writes, committed after the counter edges. */
  documentStatements: (edges: readonly StockCommandEdge[]) => BatchItem<"sqlite">[];
  /** The result: stored with the operation key and returned with what `landed` reads; the same again on replay. */
  result: (edges: readonly StockCommandEdge[]) => R;
}

export interface StockCommandInput<R> {
  operationKey: string;
  /**
   * What makes a retry safe. `"operation_key"` (the default): the
   * `inventory_commands` row, replayed by key and request hash. `"subject"`:
   * the subject guard alone, for a subject that advances its own revision in
   * `documentStatements` (a bulk run's chunk counter); no command row is
   * written, and a lost subject race throws {@link StockCommandSubjectMovedError}.
   */
  replay?: "operation_key" | "subject";
  /** A row's command type; `bulk_set_quantities` (a bulk stock run's chunk) only with `replay: "subject"`. */
  commandType: InventoryCommandType | "bulk_set_quantities";
  subjectId: string;
  /** The canonical request (without the key): its hash is the replay identity. */
  request: unknown;
  createdBy?: string | null;
  /** Re-read the subject and plan the command; called again after a lost race. */
  plan: () => Promise<StockCommandPlan<R>>;
  /**
   * Reads what the saved rows say of each movement (`movementId` and the fields of its line): it stands in the answer
   * instead of what the plan expected, since a buyer may have moved the stock in between.
   */
  landed?: (movementIds: readonly string[]) => BatchItem<"sqlite">;
  /**
   * Refresh the moved SKUs' low-stock alerts after the commit (default). A
   * caller committing many commands in one request refreshes them once, after
   * the last (`refreshLowStockAlerts`), instead.
   */
  refreshAlerts?: boolean;
}

/**
 * The quantity a document line gains in this command, as a correlated
 * subquery over one JSON parameter (`[{id, quantity}]`): every line's
 * progress in a single UPDATE. `table` qualifies the outer row explicitly
 * (json_each has an `id` column of its own).
 */
export function addedQuantitySql(entries: ReadonlyArray<{ id: string; quantity: number }>, table: string): SQL<number> {
  const json = JSON.stringify(entries.map((entry) => ({ id: entry.id, q: entry.quantity })));
  return sql<number>`COALESCE((
    SELECT CAST(json_extract(added.value, '$.q') AS INTEGER) FROM json_each(${json}) AS added
    WHERE CAST(json_extract(added.value, '$.id') AS TEXT) = ${sql.raw(`"${table}"."id"`)}
  ), 0)`;
}

/**
 * The admin behind a command: its `created_by`, or the admin a scanner
 * session acts for (`scanner:<adminId>`), so receipts made by scan show who.
 */
/**
 * How a stock document's activity names who made a step: the staff member,
 * an app by its id (`app:<id>`), "Former admin" for a removed account and
 * "System" for none.
 */
export function commandActorName(createdBy: string | null, staffName: string | null | undefined): string {
  if (!createdBy) return "System";
  if (createdBy.startsWith("app:")) return createdBy.slice(4);
  return staffName ?? "Former admin";
}

/** Who made a stock step, as a kind the dashboard words in its own language: `actorName` is the staff name or the app id. */
export type CommandActorType = "system" | "app" | "admin" | "former_admin";

/** The kind of actor `commandActorName` names: none, an app (`app:<id>`), a staff member, or a removed account. */
export function commandActorType(createdBy: string | null, staffName: string | null | undefined): CommandActorType {
  if (!createdBy) return "system";
  if (createdBy.startsWith("app:")) return "app";
  return staffName ? "admin" : "former_admin";
}

export function commandActorUserIdSql(): SQL<string | null> {
  return sql<string | null>`(CASE WHEN ${inventoryCommands.createdBy} LIKE 'scanner:%' THEN substr(${inventoryCommands.createdBy}, 9) ELSE ${inventoryCommands.createdBy} END)`;
}

/** The ids in one JSON parameter, for `id IN (...)`. */
export function idsFromJsonSql(ids: readonly string[]): SQL {
  return sql`SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(ids)})`;
}

export async function hashStockCommandRequest(commandType: StockCommandInput<unknown>["commandType"], subjectId: string, request: unknown): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify({ commandType, subjectId, request })),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function movementIdFor(operationKey: string, variantId: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`stock-command:${operationKey}:${variantId}`),
  );
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `imov_${hex.slice(0, 48)}`;
}

/** The stock each line's movement left, from the movement itself (`landed`). */
export const landedStock = (db: Database) => (movementIds: readonly string[]): BatchItem<"sqlite"> =>
  db.select({ movementId: inventoryMovements.id, stockAfter: inventoryMovements.newStock }).from(inventoryMovements)
    .where(sql`${inventoryMovements.id} IN (${idsFromJsonSql(movementIds)})`) as unknown as BatchItem<"sqlite">;

type AnsweredLines = { lines: ReadonlyArray<{ movementId: string }> };

function withLanded<R>(result: R, rows: ReadonlyArray<{ movementId: string }>): R {
  const landed = new Map(rows.map(({ movementId, ...left }) => [movementId, left]));
  return { ...result, lines: (result as AnsweredLines).lines.map((line) => ({ ...line, ...landed.get(line.movementId) })) };
}

/** A subject-replayed command lost its subject race: another writer committed the subject's next revision. */
export class StockCommandSubjectMovedError extends ConflictError {
  constructor() {
    super("The subject of this stock command moved on while it was being saved.");
    this.name = "StockCommandSubjectMovedError";
  }
}

export async function readStockCommandSkus(
  db: Database,
  variantIds: readonly string[],
): Promise<Map<string, StockCommandSkuState>> {
  const unique = [...new Set(variantIds)];
  const states = new Map<string, StockCommandSkuState>();
  for (let index = 0; index < unique.length; index += D1_ID_CHUNK_SIZE) {
    const rows = await db.select({
      id: productVariants.id,
      sku: productVariants.sku,
      productId: productVariants.productId,
      stock: productVariants.stock,
      reservedStock: productVariants.reservedStock,
      preorderStock: productVariants.preorderStock,
      stockVersion: productVariants.stockVersion,
      costMinor: productVariants.costMinor,
      fulfillmentKind: productVariants.fulfillmentKind,
      deletedAt: productVariants.deletedAt,
    })
      .from(productVariants)
      .where(inArray(productVariants.id, unique.slice(index, index + D1_ID_CHUNK_SIZE)))
      .all();
    for (const row of rows) states.set(row.id, row);
  }
  return states;
}

type StoredCommand = { requestHash: string; commandType: string; subjectId: string; resultPayload: string };

async function readCommand(db: Database, operationKey: string): Promise<StoredCommand | null> {
  const row = await db.select({
    requestHash: inventoryCommands.requestHash,
    commandType: inventoryCommands.commandType,
    subjectId: inventoryCommands.subjectId,
    resultPayload: inventoryCommands.resultPayload,
  }).from(inventoryCommands).where(eq(inventoryCommands.operationKey, operationKey)).get();
  return row ?? null;
}

function replay<R>(row: StoredCommand, commandType: string, subjectId: string, requestHash: string): R {
  if (row.commandType !== commandType || row.subjectId !== subjectId || row.requestHash !== requestHash) {
    throw new AppError(422, "idempotency_key_reused", "This request key was already used for a different stock command. Use a new key.");
  }
  try {
    return JSON.parse(row.resultPayload) as R;
  } catch {
    throw new ServiceUnavailableError("The committed inventory command result is unreadable; nothing was retried.");
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assertLinesMovable(lines: readonly StockCommandLine[], skus: Map<string, StockCommandSkuState>): void {
  if (lines.length === 0) throw new ValidationError("Choose at least one line to move.");
  if (lines.length > STOCK_COMMAND_MAX_LINES) {
    throw new ValidationError(`A single stock command moves at most ${STOCK_COMMAND_MAX_LINES} SKUs.`);
  }
  const seen = new Set<string>();
  for (const line of lines) {
    if (seen.has(line.variantId)) throw new ValidationError("Each SKU appears once in a stock command.");
    seen.add(line.variantId);
    if (
      !Number.isSafeInteger(line.quantity) ||
      (line.type === "adjusted" ? line.quantity === 0 : line.quantity < 1)
    ) {
      throw new ValidationError(line.type === "adjusted"
        ? "A counted quantity line changes the stock."
        : "Quantities are whole numbers of at least 1.");
    }
    const sku = skus.get(line.variantId);
    if (!sku) throw new NotFoundError("A SKU on this document no longer exists.");
    if (line.expectedStockVersion !== undefined && sku.stockVersion !== line.expectedStockVersion) throw countIsStale(sku);
    if (sku.deletedAt && !line.allowRetired) {
      throw new AppError(409, "variant_retired", `SKU ${sku.sku} was removed from its product. Restore it, or leave it out.`);
    }
    // A digital SKU's stock is its licence keys: no receipt or transfer moves it.
    if (isDigitalKind(sku.fulfillmentKind)) throw digitalStockError({ sku: sku.sku, variantId: sku.id });
    if (sku.fulfillmentKind !== "physical") {
      throw new ValidationError(`SKU ${sku.sku} is not a physical item, so it has no stock to move.`);
    }
    if (lineDelta(line) < 0) {
      const after = sku.stock + lineDelta(line);
      if (after < sku.reservedStock) {
        throw new AppError(
          409,
          "stock_committed",
          `SKU ${sku.sku} has ${Math.max(0, sku.stock - sku.reservedStock)} units free to move: ${sku.reservedStock} of its ${sku.stock} on hand are committed to orders.`,
        );
      }
    }
  }
}

/** The signed change a line makes to the SKU's stock. */
function lineDelta(line: StockCommandLine): number {
  if (line.type === "transfer_lost") return 0;
  return line.type === "transfer_out" ? -line.quantity : line.quantity;
}

async function planEdges(
  operationKey: string,
  lines: readonly StockCommandLine[],
  skus: Map<string, StockCommandSkuState>,
): Promise<StockCommandEdge[]> {
  return Promise.all(lines.map(async (line) => {
    const before = skus.get(line.variantId)!;
    return { line, movementId: await movementIdFor(operationKey, line.variantId), before, stockAfter: before.stock + lineDelta(line) };
  }));
}

/**
 * The units of a command's lines. Each SKU is still a live physical one
 * (digital stock is its licence keys), keeps what orders hold, and, for a
 * count, still has the on-hand the count was taken from. The location is held:
 * it is not put away while units arrive at it.
 */
function lineMoveStatements(db: Database, edges: readonly StockCommandEdge[], createdBy: string | null): BatchItem<"sqlite">[] {
  const lines = new Map(edges.map(({ line }) => [line.variantId, line]));
  return [
    ...holdRows(db, inventoryLocations, edges.map(({ line }) => line.location.id)),
    ...stockMoveStatements(db, edges.map(({ line, movementId }) => ({
      id: movementId,
      variantId: line.variantId,
      type: line.type,
      quantity: line.type === "transfer_lost" || line.type === "transfer_out" ? -line.quantity : line.quantity,
      // Units lost on the road go to no shelf.
      locationId: line.type === "transfer_lost" ? null : line.location.id,
      notes: line.notes,
      createdBy,
    })), {
      marker: REFUSED_MARKER,
      perSku: (variantId) => {
        const line = lines.get(variantId)!;
        return { retired: line.allowRetired ? 1 : 0, leaves: lineDelta(line) < 0 ? 1 : 0, at: line.location.id, counted: line.expectedOnHand ?? null, version: line.expectedStockVersion ?? null };
      },
      allowed: sql`${sql.raw('"product_variants"."fulfillment_kind"')} = 'physical'
        AND (${movedInteger("retired")} = 1 OR ${sql.raw('"product_variants"."deleted_at"')} IS NULL)
        AND (${movedInteger("leaves")} = 0 OR ${movedSku.reservedStock} <= ${movedSku.stock})
        AND (${movedInteger("version")} IS NULL OR ${movedSku.stockVersion} = ${movedInteger("version")} + 1)
        AND (${movedInteger("counted")} IS NULL OR ${movedInteger("counted")} = COALESCE((
          SELECT counted_level.on_hand FROM inventory_levels AS counted_level
          WHERE counted_level.variant_id = ${movedSku.id} AND counted_level.location_id = ${movedText("at")}
        ), 0))`,
    }),
  ];
}

const countIsStale = (sku: StockCommandSkuState) =>
  new AppError(409, "stock_version_conflict", `SKU ${sku.sku}'s stock changed since it was counted. Reload it and count again.`, { variantId: sku.id });

/** Each counted line still has the on-hand it was counted from; the batch asks again. */
async function assertCountsStand(db: Database, lines: readonly StockCommandLine[], skus: ReadonlyMap<string, StockCommandSkuState>): Promise<void> {
  const counted = lines.filter((line) => line.expectedOnHand !== undefined);
  if (counted.length === 0) return;
  const levels = await db.select({ variantId: inventoryLevels.variantId, locationId: inventoryLevels.locationId, onHand: inventoryLevels.onHand })
    .from(inventoryLevels).where(sql`${inventoryLevels.variantId} IN (${idsFromJsonSql(counted.map((line) => line.variantId))})`).all();
  for (const line of counted) {
    const onHand = levels.find((level) => level.variantId === line.variantId && level.locationId === line.location.id)?.onHand ?? 0;
    if (onHand === line.expectedOnHand) continue;
    throw countIsStale(skus.get(line.variantId)!);
  }
}

async function assertLocationsCover(db: Database, lines: readonly StockCommandLine[]): Promise<void> {
  const byLocation = new Map<string, { location: InventoryLocationRef; removals: Array<{ variantId: string; quantity: number }> }>();
  for (const line of lines) {
    if (lineDelta(line) >= 0) continue;
    const group = byLocation.get(line.location.id) ?? { location: line.location, removals: [] };
    group.removals.push({ variantId: line.variantId, quantity: -lineDelta(line) });
    byLocation.set(line.location.id, group);
  }
  for (const group of byLocation.values()) await assertInventoryLocationCovers(db, group.location, group.removals);
}


/**
 * Plans and commits one multi-SKU stock command (see the file comment), or
 * replays the result committed earlier under the same operation key.
 */
export async function executeStockCommand<R>(db: Database, input: StockCommandInput<R>): Promise<R> {
  const operationKey = normalizeInventoryOperationKey(input.operationKey);
  const requestHash = await hashStockCommandRequest(input.commandType, input.subjectId, input.request);
  const keyed = (input.replay ?? "operation_key") === "operation_key";
  if (keyed && input.commandType === "bulk_set_quantities") {
    throw new ValidationError("A bulk stock chunk is replayed by its run, not an operation key.");
  }
  const { landed } = input;
  const replayed = async (command: Parameters<typeof replay>[0]): Promise<R> => {
    const result = replay<R>(command, input.commandType, input.subjectId, requestHash);
    if (!landed) return result;
    return withLanded(result, (await safeBatch(db, [landed((result as AnsweredLines).lines.map((line) => line.movementId))]))[0] as Array<{ movementId: string }>);
  };
  const existing = keyed ? await readCommand(db, operationKey) : null;
  if (existing) return replayed(existing);

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const plan = await input.plan();
    const skus = await readStockCommandSkus(db, plan.lines.map((line) => line.variantId));
    assertLinesMovable(plan.lines, skus);
    await assertCountsStand(db, plan.lines, skus);
    if (attempt === 0) await assertLocationsCover(db, plan.lines);
    const edges = await planEdges(operationKey, plan.lines, skus);
    const result = plan.result(edges);
    const statements: BatchItem<"sqlite">[] = [
      ...plan.holds,
      buildBatchGuard(db, plan.subjectGuard, SUBJECT_MARKER),
      ...lineMoveStatements(db, edges, input.createdBy ?? null),
      ...(keyed
        ? [db.insert(inventoryCommands).values({
          operationKey,
          requestHash,
          commandType: input.commandType as InventoryCommandType,
          subjectId: input.subjectId,
          subjectRevision: plan.subjectRevisionAfter,
          resultPayload: JSON.stringify(result),
          createdBy: input.createdBy ?? null,
          createdAt: sql`unixepoch()`,
        }) as unknown as BatchItem<"sqlite">]
        : []),
      ...plan.documentStatements(edges),
      ...catalogBuyerStateRefreshStatementsForSkus(db, edges.map((edge) => edge.before.id)),
      ...(landed ? [landed(edges.map((edge) => edge.movementId))] : []),
    ];

    let settled = result;
    try {
      const results = await safeBatch(db, statements as never) as unknown[];
      if (landed) settled = withLanded(result, results.at(-1) as Array<{ movementId: string }>);
    } catch (error) {
      if (isInventoryLevelShortfallError(error) || isInventoryLocationRequiredError(error)) {
        const removal = plan.lines.find((line) => lineDelta(line) < 0);
        throw inventoryLocationErrorFrom(error, removal?.location.name);
      }
      if (!keyed && isBatchGuardError(error, SUBJECT_MARKER)) throw new StockCommandSubjectMovedError();
      const raced = keyed ? await readCommand(db, operationKey) : null;
      if (raced) return replayed(raced);
      const lostRace = isBatchGuardError(error, REFUSED_MARKER) || isBatchGuardError(error, SUBJECT_MARKER) || isDatabaseError(error, "unique");
      if (!lostRace) throw error;
      if (attempt < MAX_ATTEMPTS - 1) await sleep(BASE_BACKOFF_MS * 2 ** attempt);
      continue;
    }

    if (input.refreshAlerts === false) return settled;
    try {
      await refreshLowStockAlerts(db, edges.map((edge) => edge.before.id));
    } catch (error) {
      // The command committed; an alert refresh never turns it into a failure.
      console.warn("[inventory/stock-command] low-stock refresh failed", error instanceof Error ? error.name : "unknown");
    }
    return settled;
  }
  throw new ConflictError("Stock changed while this was being saved. Reload and try again.");
}
