import type { Database } from "@scalius/database/client";
import { isBatchGuardError, safeBatch } from "@scalius/database/client";
import type { BatchItem } from "drizzle-orm/batch";
import {
  inventoryLevels,
  inventoryOperations,
  productVariants,
} from "@scalius/database/schema";
import {
  AppError,
  ConflictError,
  NotFoundError,
  ServiceUnavailableError,
  StockVersionConflictError,
  ValidationError,
} from "@scalius/core/errors";
import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import { checkAndAlertLowStock } from "./alerts";
import { movedSku, stockMoveStatements } from "./stock-moves";
import {
  activeLocationOnHandFrom,
  inventoryLocationErrorFrom,
  isInventoryLevelShortfallError,
  isInventoryLocationRequiredError,
  selectActiveLocationOnHand,
  type InventoryLocationRef,
} from "./locations";
import {
  catalogBuyerStateRefreshStatementsForSkus,
  digitalStockError,
  isDigitalKind,
  kitGuardRefusal,
  rethrowDigitalStockRuleViolation,
} from "../products";
import {
  validateAbsoluteStockCount,
  validateSignedStockAdjustment,
} from "./validation";
import { sha256Hex } from "@scalius/shared/hash";
import { countNote } from "./count-note";

/** The SKU as it was read refused the change, or was changed by a person meanwhile: read again and answer for what is there. */
const MAX_ATTEMPTS = 3;
const BASE_BACKOFF_MS = 50;
const OPERATION_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{15,127}$/;

export type InventoryOperationType =
  | "manual_adjustment"
  | "scanner_adjustment"
  | "stocktake"
  /** Licence keys imported into (+n) or revoked from (-n) a key pool: the pool is the variant's stock. */
  | "licence_keys";

const INVENTORY_OPERATION_TYPES: readonly InventoryOperationType[] = [
  "manual_adjustment",
  "scanner_adjustment",
  "stocktake",
  "licence_keys",
];

/** What the change was planned from no longer holds (`operationFacts`). */
const OPERATION_STALE = "INVENTORY_OPERATION_STALE";

export interface InventoryOperationOptions {
  /**
   * Statements that must commit in the same batch as the stock edge (the
   * licence keys an import adds or a revoke retires). They run before the
   * counter moves, as an order takes its keys before its units, and the whole
   * batch fails when it does not move. Only for operations that change the
   * counter (delta ≠ 0).
   */
  companionStatements?: readonly BatchItem<"sqlite">[];
  /**
   * Reads that ride at the end of the commit batch, so they see the committed
   * stock at no extra round trip (a stable stock write answering its SKU).
   * Their results land in `rows` only when this run's own batch committed; a
   * replay or a lost race leaves `rows` unset and the caller reads instead.
   */
  readAfter?: InventoryReadAfter;
}

export interface InventoryReadAfter {
  statements: readonly BatchItem<"sqlite">[];
  rows?: unknown[];
}

export type InventoryOperationPool = "stock" | "preorderStock";

export interface InventoryOperationResult {
  variantId: string;
  /** The SKU's on-hand across every location, before and after. */
  previousStock: number;
  newStock: number;
  delta: number;
  /** On-hand stock only: the location the units moved at, and its count before and after. */
  locationId?: string;
  locationPreviousStock?: number;
  locationNewStock?: number;
}

type InventoryOperationBase = {
  operationKey: string;
  operationType: InventoryOperationType;
  variantId: string;
  pool: InventoryOperationPool;
  reason: string;
  notes?: string;
  /**
   * On-hand stock only: the active location counted or adjusted (the default
   * when omitted). Part of the request hash; a stocktake counts that
   * location, and a relative change applies there.
   */
  locationId?: string | null;
  /**
   * The SKU's `stockVersion` the caller read: any stock change since refuses
   * (409) instead of applying. Exact: the write asks for that version again.
   * Omit to apply whatever happened since.
   */
  expectedStockVersion?: number;
};

export type InventoryOperationInput =
  | (InventoryOperationBase & { mode: "relative"; delta: number })
  | (InventoryOperationBase & {
    mode: "stocktake";
    newStock: number;
    /**
     * The on-hand at the counted location the count was made against (what
     * the person saw): a location whose on-hand moved since refuses the count
     * (409, reason `stock_count_changed`) instead of being overwritten. Exact:
     * the write asks for the on-hand it was compared with. A reservation never
     * moves it. Omit to count whatever is there.
     */
    expectedOnHand?: number;
  });

type InventoryVariantState = {
  id: string;
  stock: number;
  reservedStock: number;
  preorderStock: number;
  stockVersion: number;
  fulfillmentKind?: string;
};

type ExistingOperationRow = {
  requestHash: string;
  resultPayload: string;
};

export function normalizeInventoryOperationKey(value: string): string {
  const operationKey = value.trim();
  if (!OPERATION_KEY_PATTERN.test(operationKey)) {
    throw new ValidationError(
      "operationKey must be 16-128 characters using letters, numbers, dots, colons, underscores, or hyphens",
    );
  }
  return operationKey;
}

export async function buildInventoryOperationRequestHash(
  input: InventoryOperationInput,
): Promise<string> {
  const canonical = normalizeInventoryOperationRequest(input);
  return hashNormalizedRequest(canonical);
}

/**
 * Commits a merchant inventory command and its replay record as one batch.
 * No pending row is written before the counter edge, so an operation key can
 * never claim success without the matching ledger-v2 movement. A change by so
 * much applies to whatever is there when it runs; a count applies to the
 * on-hand it was compared with, and orders placed meanwhile stand in nobody's
 * way.
 */
export async function executeInventoryOperation(
  db: Database,
  input: InventoryOperationInput,
  adminUserId?: string,
  options: InventoryOperationOptions = {},
): Promise<InventoryOperationResult> {
  const companionStatements = options.companionStatements ?? [];
  const normalized = normalizeInventoryOperationRequest(input);
  const requestHash = await hashNormalizedRequest(normalized);
  const physical = normalized.pool === "stock";
  // One read batch (one D1 call): the key's earlier result, the SKU and, for
  // physical stock, the location with the SKU's on-hand there.
  const readState = async (withOperation: boolean) => {
    const rows = await safeBatch(db, [
      inventoryVariantQuery(db, normalized.variantId),
      ...(physical ? [selectActiveLocationOnHand(db, normalized.locationId, normalized.variantId)] : []),
      ...(withOperation ? [inventoryOperationQuery(db, normalized.operationKey)] : []),
    ] as never) as unknown[][];
    return {
      variant: (rows[0]?.[0] as InventoryVariantState | undefined) ?? null,
      location: physical ? rows[1] as Parameters<typeof activeLocationOnHandFrom>[0] : null,
      existing: withOperation ? (rows[physical ? 2 : 1]?.[0] as ExistingOperationRow | undefined) ?? null : null,
    };
  };
  let state = await readState(true);
  if (state.existing) {
    const replay = replayInventoryOperation(state.existing, requestHash);
    if (normalized.pool === "stock") {
      await checkAndAlertLowStock(db, normalized.variantId);
    }
    return replay;
  }

  const movementId = `imov_${(await sha256Hex(`inventory-operation:${normalized.operationKey}`)).slice(0, 48)}`;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) state = await readState(false);
    // Physical stock moves at a location; preorder allocation has none.
    const located = state.location ? activeLocationOnHandFrom(state.location, normalized.locationId) : null;
    const location: InventoryLocationRef | null = located ? { id: located.id, name: located.name } : null;
    const { variant } = state;
    if (!variant) throw new NotFoundError("Variant not found");
    if (input.expectedStockVersion !== undefined && variant.stockVersion !== input.expectedStockVersion) {
      throw new StockVersionConflictError();
    }
    const locationPreviousStock = located?.onHand;

    const previousStock = normalized.pool === "preorderStock"
      ? variant.preorderStock
      : variant.stock;
    // A stocktake counts the location; a relative change applies there.
    const counted = locationPreviousStock ?? previousStock;
    if (input.mode === "stocktake" && input.expectedOnHand !== undefined && counted !== input.expectedOnHand) {
      throw new ConflictError(`The stock here changed from ${input.expectedOnHand} to ${counted} since it was counted. Count it again, then save.`, {
        reason: "stock_count_changed",
        onHand: counted,
      });
    }
    const countedAfter = normalized.mode === "relative"
      ? counted + normalized.delta
      : normalized.newStock;
    // A digital SKU's stock is its licence keys: only key import and revoke
    // move it (a count that matches changes nothing and is fine).
    if (
      normalized.operationType !== "licence_keys"
      && isDigitalKind(variant.fulfillmentKind)
      && countedAfter !== counted
    ) {
      throw digitalStockError({ variantId: normalized.variantId });
    }
    if (location && countedAfter < 0) {
      throw new ValidationError(
        `${location.name} has ${counted} on hand, so at most ${counted} can be removed there.`,
      );
    }
    validateAbsoluteStockCount(countedAfter, "resulting stock");
    const delta = countedAfter - counted;
    const newStock = previousStock + delta;
    validateAbsoluteStockCount(newStock, "resulting stock");
    if (
      normalized.pool === "stock"
      && newStock < previousStock
      && newStock < variant.reservedStock
    ) {
      throw new ValidationError(
        `Resulting stock cannot be lower than ${variant.reservedStock} reserved units`,
      );
    }
    if (companionStatements.length > 0 && delta === 0) {
      throw new ValidationError("An inventory operation with companion statements must change the stock.");
    }
    try {
      const result = await commitOperation(db, {
        input: normalized,
        requestHash,
        delta,
        // A stocktake says what it found and what it left; the numbers of a change by so much are the write's own.
        notes: formatMovementNotes(normalized, counted, countedAfter),
        facts: operationFacts(normalized, { expectedStockVersion: input.expectedStockVersion, counted, locationId: location?.id ?? null, delta }),
        movementId,
        locationId: location?.id ?? null,
        adminUserId,
        companionStatements,
        readAfter: options.readAfter,
      });
      if (result) {
        if (normalized.pool === "stock") await checkAndAlertLowStock(db, normalized.variantId);
        return result;
      }
    } catch (error) {
      // The location lost the units (or was archived) since the read: the
      // whole batch rolled back, so say what the merchant can fix.
      if (isInventoryLevelShortfallError(error) || isInventoryLocationRequiredError(error)) {
        throw inventoryLocationErrorFrom(error, location?.name);
      }
      // The SKU turned digital since the read: its stock is now its keys.
      rethrowDigitalStockRuleViolation(error);
      // A bundle (kit) holds no stock of its own: its guard refused the movement.
      const kit = kitGuardRefusal(error);
      if (kit) throw new ValidationError(kit.message, kit.details);
      const racedOperation = await selectInventoryOperation(
        db,
        normalized.operationKey,
      );
      if (racedOperation) {
        const replay = replayInventoryOperation(racedOperation, requestHash);
        if (normalized.pool === "stock") {
          await checkAndAlertLowStock(db, normalized.variantId);
        }
        return replay;
      }
      if (!isBatchGuardError(error, OPERATION_STALE)) throw error;
    }

    if (attempt < MAX_ATTEMPTS - 1) {
      await new Promise((resolve) => {
        setTimeout(resolve, BASE_BACKOFF_MS * (2 ** attempt));
      });
    }
  }

  throw new ConflictError(
    `Failed to commit inventory operation after ${MAX_ATTEMPTS} tries due to concurrent modifications`,
  );
}

type NormalizedInventoryOperation = ReturnType<typeof normalizeInventoryOperationRequest>;

/** What the change was planned from and the write asks again, of the SKU's row after its counters moved. */
function operationFacts(
  input: NormalizedInventoryOperation,
  read: { expectedStockVersion?: number; counted: number; locationId: string | null; delta: number },
): SQL {
  const moves = read.delta === 0 ? 0 : 1;
  const facts = [
    sql`${sql.raw('"product_variants"."deleted_at"')} IS NULL`,
    read.expectedStockVersion === undefined ? undefined : sql`${movedSku.stockVersion} = ${read.expectedStockVersion + moves}`,
    // The levels move with the ledger's row, after this is asked.
    input.mode === "stocktake" && read.locationId ? sql`${locationOnHandSql(input.variantId, read.locationId)} = ${read.counted}` : undefined,
    // Only key import and revoke move a digital SKU: one that turned digital since is planned again, and refused by name.
    moves === 1 && input.operationType !== "licence_keys" ? sql`${sql.raw('"product_variants"."fulfillment_kind"')} <> 'digital'` : undefined,
    input.pool === "stock" && read.delta < 0 ? sql`${movedSku.reservedStock} <= ${movedSku.stock}` : undefined,
  ];
  return and(...facts)!;
}

function locationOnHandSql(variantId: string, locationId: string): SQL {
  return sql`COALESCE((SELECT ${inventoryLevels.onHand} FROM ${inventoryLevels}
    WHERE ${inventoryLevels.variantId} = ${variantId} AND ${inventoryLevels.locationId} = ${locationId}), 0)`;
}

/**
 * The change, its movement and the operation's record, all or nothing. The
 * record is written from the rows as they then stand, and is what the caller
 * is told: the same answer as a replay. Null when a count that changes nothing
 * is no longer true (its record is all there would be to write).
 */
async function commitOperation(
  db: Database,
  { input, requestHash, delta, notes, facts, movementId, locationId, adminUserId, companionStatements, readAfter }: {
    input: NormalizedInventoryOperation;
    requestHash: string;
    delta: number;
    notes: string;
    facts: SQL;
    movementId: string;
    locationId: string | null;
    adminUserId?: string;
    companionStatements: readonly BatchItem<"sqlite">[];
    readAfter?: InventoryReadAfter;
  },
): Promise<InventoryOperationResult | null> {
  const moved = delta !== 0;
  const counter = input.pool === "stock" ? movedSku.stock : movedSku.preorderStock;
  const onHand = locationId ? locationOnHandSql(input.variantId, locationId) : null;
  const statements: BatchItem<"sqlite">[] = [
    ...companionStatements,
    ...stockMoveStatements(db, moved ? [{
      id: movementId,
      variantId: input.variantId,
      type: "adjusted",
      pool: input.pool === "stock" ? "regular" : "preorder",
      quantity: delta,
      locationId,
      notes,
      createdBy: adminUserId ?? null,
    }] : [], { marker: OPERATION_STALE, allowed: facts }),
    // Buyer state reads the counter this batch just wrote.
    ...(moved ? catalogBuyerStateRefreshStatementsForSkus(db, [input.variantId]) : []),
    db.insert(inventoryOperations).select(sql`
      SELECT
        ${input.operationKey},
        ${requestHash},
        ${input.operationType},
        ${input.variantId},
        ${moved ? movementId : null},
        json_object(
          'variantId', CAST(${input.variantId} AS TEXT),
          'previousStock', ${counter} - ${delta},
          'newStock', ${counter},
          'delta', CAST(${delta} AS INTEGER)${onHand ? sql`,
          'locationId', CAST(${locationId} AS TEXT),
          'locationPreviousStock', ${onHand} - ${delta},
          'locationNewStock', ${onHand}` : sql``}
        ),
        ${movedSku.stockVersion} - ${moved ? 1 : 0},
        ${movedSku.stockVersion},
        ${adminUserId ?? null},
        unixepoch()
      FROM ${productVariants}
      WHERE ${productVariants.id} = ${input.variantId}
        ${moved ? sql`` : sql`AND ${facts}`}
    `).returning({ resultPayload: inventoryOperations.resultPayload }) as unknown as BatchItem<"sqlite">,
    ...(readAfter?.statements ?? []),
  ];
  const results = await safeBatch(db, statements as never) as unknown[];
  const afterCount = readAfter?.statements.length ?? 0;
  const [record] = results[results.length - afterCount - 1] as Array<{ resultPayload: string }>;
  if (!record) return null;
  if (readAfter && afterCount > 0) readAfter.rows = results.slice(-afterCount);
  return operationResult(record.resultPayload);
}

function inventoryVariantQuery(db: Database, variantId: string) {
  return db
    .select({
      id: productVariants.id,
      stock: productVariants.stock,
      reservedStock: productVariants.reservedStock,
      preorderStock: productVariants.preorderStock,
      stockVersion: productVariants.stockVersion,
      fulfillmentKind: productVariants.fulfillmentKind,
    })
    .from(productVariants)
    .where(and(
      eq(productVariants.id, variantId),
      isNull(productVariants.deletedAt),
    ));
}

function inventoryOperationQuery(db: Database, operationKey: string) {
  return db
    .select({
      requestHash: inventoryOperations.requestHash,
      resultPayload: inventoryOperations.resultPayload,
    })
    .from(inventoryOperations)
    .where(eq(inventoryOperations.operationKey, operationKey));
}

async function selectInventoryOperation(
  db: Database,
  operationKey: string,
): Promise<ExistingOperationRow | null> {
  return (await inventoryOperationQuery(db, operationKey).get()) ?? null;
}

function replayInventoryOperation(
  row: ExistingOperationRow,
  requestHash: string,
): InventoryOperationResult {
  if (row.requestHash !== requestHash) {
    throw new AppError(422, "idempotency_key_reused", "This request key was already used for a different request. Use a new key.");
  }

  return operationResult(row.resultPayload);
}

function operationResult(payload: string): InventoryOperationResult {
  try {
    const value = JSON.parse(payload) as Partial<InventoryOperationResult>;
    if (
      typeof value.variantId !== "string" ||
      !Number.isSafeInteger(value.previousStock) ||
      !Number.isSafeInteger(value.newStock) ||
      !Number.isSafeInteger(value.delta)
    ) {
      throw new Error("Invalid inventory operation result");
    }
    return {
      variantId: value.variantId,
      previousStock: value.previousStock!,
      newStock: value.newStock!,
      delta: value.delta!,
      ...(typeof value.locationId === "string"
        && Number.isSafeInteger(value.locationPreviousStock)
        && Number.isSafeInteger(value.locationNewStock)
        ? {
          locationId: value.locationId,
          locationPreviousStock: value.locationPreviousStock!,
          locationNewStock: value.locationNewStock!,
        }
        : {}),
    };
  } catch {
    throw new ServiceUnavailableError(
      "Committed inventory operation result is unreadable; no stock change was retried",
    );
  }
}

function normalizeInventoryOperationRequest(input: InventoryOperationInput) {
  const operationKey = normalizeInventoryOperationKey(input.operationKey);
  const variantId = input.variantId.trim();
  const reason = input.reason.trim();
  const notes = input.notes?.trim() || null;
  const locationId = input.locationId?.trim() || null;
  if (!INVENTORY_OPERATION_TYPES.includes(input.operationType)) {
    throw new ValidationError("Unsupported inventory operation type");
  }
  if (input.pool !== "stock" && input.pool !== "preorderStock") {
    throw new ValidationError("Unsupported inventory pool");
  }
  if (!variantId) throw new ValidationError("variantId is required");
  if (!reason) throw new ValidationError("reason is required");
  if (reason.length > 500 || (notes?.length ?? 0) > 500) {
    throw new ValidationError("Inventory operation reason and notes must be at most 500 characters");
  }
  if (input.operationType === "stocktake" && input.mode !== "stocktake") {
    throw new ValidationError("Stocktake operations require an absolute count");
  }
  if (input.operationType !== "stocktake" && input.mode !== "relative") {
    throw new ValidationError("Relative inventory operations require an adjustment delta");
  }
  if (locationId && input.pool !== "stock") {
    throw new ValidationError("Preorder stock isn't held at a location");
  }
  if (locationId && locationId.length > 100) {
    throw new ValidationError("locationId is invalid");
  }
  if (input.mode === "relative") {
    validateSignedStockAdjustment(input.delta);
    return {
      schemaVersion: 2 as const,
      operationKey,
      operationType: input.operationType,
      variantId,
      pool: input.pool,
      locationId,
      mode: input.mode,
      delta: input.delta,
      reason,
      notes,
    };
  }
  validateAbsoluteStockCount(input.newStock);
  if (input.pool !== "stock") {
    throw new ValidationError("Stocktake currently supports on-hand stock only");
  }
  return {
    schemaVersion: 2 as const,
    operationKey,
    operationType: input.operationType,
    variantId,
    pool: input.pool,
    locationId,
    mode: input.mode,
    newStock: input.newStock,
    reason,
    notes,
  };
}

function formatMovementNotes(
  input: NormalizedInventoryOperation,
  counted: number,
  countedAfter: number,
): string {
  const suffix = input.notes ? `: ${input.notes}` : "";
  if (input.operationType === "manual_adjustment") {
    return `Manual adjustment (${input.reason})${suffix}`;
  }
  if (input.operationType === "scanner_adjustment") {
    return `Scanner adjustment (${input.reason})${suffix}`;
  }
  if (input.operationType === "licence_keys") {
    return `Licence keys (${input.reason})${suffix}`;
  }
  // A stocktake counts one location: the note shows that location's count.
  return countNote(input.reason, counted, countedAfter, input.notes);
}

function hashNormalizedRequest(
  input: NormalizedInventoryOperation,
): Promise<string> {
  const { operationKey: _operationKey, ...canonicalRequest } = input;
  return sha256Hex(JSON.stringify(canonicalRequest));
}
