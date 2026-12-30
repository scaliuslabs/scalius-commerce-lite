// Stock an order holds: `reserved_stock` goes up, `stock` stays until the units leave the shelf.

import { catalogBuyerStateRefreshStatementsAfterReservation, noteSoldProducts, refreshSoldProducts, soldProductsOf, channelUnlinkedOnHandSql, effectiveLowStockThresholdSql } from "../products";
import { eq, and, sql, isNull, SQL, type SQLWrapper } from "drizzle-orm";
import { inventoryMovements, products, productVariants } from "@scalius/database/schema";
import { databaseError, isBatchGuardError, isDatabaseError, safeBatch, type Database } from "@scalius/database/client";
import type { BatchItem } from "drizzle-orm/batch";
import { resolveTrackedBuyerAvailabilityBand } from "@scalius/shared/buyer-availability";
import type { StockOperationResult } from "./types";
import { inJsonArray } from "../../utils/in-json-array";
import { validatePositiveQuantity } from "./validation";
import { INVENTORY_MOVEMENT_ID_UNIQUE, readStockMovementClaims } from "./stock-movement-claims";
import {
  getNextReservationGeneration,
  getReservationGenerationBalances,
  type InventoryLedgerV2Event,
} from "./ledger-v2";
import { movedSku, stockMoveStatements } from "./stock-moves";

const MAX_RETRIES = 3;
const BASE_BACKOFF_MS = 50;
const INVENTORY_RESERVATION_CONFLICT = "inventory_reservation_conflict";
type ReservationPool = "regular" | "preorder" | "backorder";
type SQLiteBatchItem = BatchItem<"sqlite">;

export type ReservationBatchItem = {
  variantId: string;
  quantity: number;
  orderId?: string;
  /**
   * Stable idempotency namespace for strict reservation movement claims.
   * Callers that omit this get random movement IDs.
   */
  reservationKey?: string;
  /**
   * Explicit movement claim ID. Prefer reservationKey for normal callers so
   * releases can advance the generated claim generation.
   */
  movementId?: string;
};

export interface ReserveStockBatchOptions {
  /**
   * Stable idempotency namespace for callers that need replay-safe reservation
   * claims. Queued checkout ingest uses this; admin/order-edit flows remain
   * non-deterministic unless they explicitly opt in.
   */
  reservationKey?: string;
  /**
   * Order identities proven to have no prior ledger edges. Checkout may set
   * this only for a new in-memory attempt whose attempt/order/inventory facts
   * will share one transaction. Retried identities must read their existing
   * generation.
   */
  freshOrderIds?: ReadonlySet<string>;
  /**
   * Counter rows already read by `selectReservationVariantStates` in the
   * caller's read batch. The batch asks the SKU itself again.
   */
  variantStates?: readonly ReservationVariantState[];
  /**
   * The products whose card this changes are noted in the batch and worked out by the caller once it is committed
   * (`workOutCards`): a checkout, whose buyers wait for each other on the SKU's row.
   */
  cardsLater?: boolean;
  /**
   * The sales channel the order sells from (`orders.sales_channel_id`,
   * MARKETS-DESIGN D6): a regular reservation needs the units at its linked
   * locations, less every reservation (`channelUnlinkedOnHandSql`, 0 while it
   * links every location). Required: every reservation belongs to an order's
   * channel, so no caller can reserve units its channel cannot sell.
   */
  salesChannelId: string;
}

export type ReserveStockBatchResult = {
  success: boolean;
  results: StockOperationResult[];
  error?: string;
  manualReconciliationRequired?: boolean;
};

/**
 * A validated reservation plan whose statements can be composed into a larger
 * atomic checkout batch. Preparing performs reads only; callers decide when to
 * execute the guarded ledger and counter writes.
 */
export interface PreparedStockReservationBatch extends ReserveStockBatchResult {
  statements: SQLiteBatchItem[];
  resolveIdempotentReplay(error: unknown): Promise<ReserveStockBatchResult | null>;
  /**
   * Variants whose buyer availability band changed, read from the counter
   * rows this plan's own statements returned (the committed after-state).
   */
  availabilityTransitions(statementResults: readonly unknown[]): string[];
  /** After the commit of a batch prepared with `cardsLater`: works out the cards it changed. What this leaves, the projection drain does. */
  workOutCards(statementResults: readonly unknown[]): Promise<void>;
}

const NO_RESERVATION_STATEMENTS = {
  statements: [],
  resolveIdempotentReplay: async () => null,
  availabilityTransitions: () => [],
  workOutCards: async () => undefined,
} satisfies Pick<
  PreparedStockReservationBatch,
  "statements" | "resolveIdempotentReplay" | "availabilityTransitions" | "workOutCards"
>;

function reservationAvailabilityTransitions(
  statementResults: readonly unknown[],
  entries: readonly ReservationBatchItem[],
  variants: ReadonlyMap<string, ReservationVariantState>,
): string[] {
  const quantities = new Map(entries.map((entry) => [entry.variantId, entry.quantity]));
  const transitions = new Set<string>();
  for (const result of statementResults) {
    if (!Array.isArray(result)) continue;
    for (const row of result as Array<Record<string, unknown>>) {
      const quantity = typeof row?.id === "string" ? quantities.get(row.id) : undefined;
      if (
        quantity === undefined
        || typeof row.stock !== "number"
        || typeof row.reservedStock !== "number"
      ) continue;
      const availableAfter = Math.max(0, row.stock - row.reservedStock);
      const lowStockThreshold = variants.get(row.id as string)?.lowStockThreshold ?? null;
      if (
        resolveTrackedBuyerAvailabilityBand(availableAfter + quantity, lowStockThreshold)
        !== resolveTrackedBuyerAvailabilityBand(availableAfter, lowStockThreshold)
      ) {
        transitions.add(row.id as string);
      }
    }
  }
  return [...transitions];
}

type ReservationMovementIdentity = {
  id: string;
  deterministic: boolean;
  variantId: string;
  orderId?: string;
  type: "reserved" | "preorder_reserved";
  quantity: number;
  reservationGeneration: number | null;
};

/**
 * Prepare guarded ledger-v2 reservation statements without executing them.
 * This is the checkout composition seam: inventory, order, promotion, outbox,
 * and idempotency writes can all share one database transaction.
 */
export async function prepareStockReservationBatch(
  db: Database,
  items: ReservationBatchItem[],
  pool: ReservationPool = "regular",
  options: ReserveStockBatchOptions,
): Promise<PreparedStockReservationBatch> {
  for (const item of items) validatePositiveQuantity(item.quantity);

  if (items.length === 0) {
    return {
      success: true,
      results: [],
      ...NO_RESERVATION_STATEMENTS,
    };
  }

  // Deduplicate stock counter updates by variant. Audit movements are grouped
  // separately by variant + order so every order keeps its own reservation trail.
  const entries = mergeReservationItemsByVariant(items);
  const movementEntries = groupReservationMovementsForAudit(items);
  const multiOrderVariant = findVariantWithMultipleReservationOrders(movementEntries);
  if (multiOrderVariant) {
    return {
      success: false,
      results: entries.map((entry) => ({
        success: false,
        variantId: entry.variantId,
        previousStock: 0,
        newStock: 0,
        error: `Variant ${multiOrderVariant} cannot be reserved for multiple orders in one counter mutation`,
      })),
      error: `Variant ${multiOrderVariant} cannot be reserved for multiple orders in one counter mutation`,
      manualReconciliationRequired: true,
      ...NO_RESERVATION_STATEMENTS,
    };
  }

  const variantLoad = resolveReservationVariantStates(entries, await reservationVariantStates(db, entries, options.variantStates));
  if (!variantLoad.success) {
    return {
      ...variantLoad,
      ...NO_RESERVATION_STATEMENTS,
    };
  }
  const variants = variantLoad.variants;

  const trackedEntries = entries.filter((entry) => variants.get(entry.variantId)?.trackInventory !== false);
  const trackedMovementEntries = movementEntries.filter((entry) => variants.get(entry.variantId)?.trackInventory !== false);
  const freshOrders = Boolean(options.freshOrderIds) &&
    trackedMovementEntries.every((entry) =>
      entry.orderId !== undefined && options.freshOrderIds!.has(entry.orderId)
    );
  const identities = await buildReservationMovementIdentities(db, trackedMovementEntries, pool, options);
  // A retry may have consumed the last unit itself. Fresh checkout attempts
  // already prove no prior claim; all other deterministic reservations check
  // replay before current policy/capacity and before constructing a new edge.
  if (!freshOrders) {
    const replay = await resolveCommittedReservationBatch(db, identities, entries, variants, pool);
    if (replay) return { ...replay, ...NO_RESERVATION_STATEMENTS };
  }
  const validationErrors = getStockAvailabilityErrors(entries, variants, pool);
  if (validationErrors.length > 0) {
    return {
      success: false,
      results: validationErrors,
      error: validationErrors[0]?.error,
      ...NO_RESERVATION_STATEMENTS,
    };
  }

  const results = buildReservationSuccessResults(entries, variants, pool);
  if (trackedEntries.length === 0) {
    return {
      success: true,
      results,
      ...NO_RESERVATION_STATEMENTS,
    };
  }

  const resolveIdempotentReplay = (error: unknown) => isDuplicateReservationMovementClaimError(error)
    ? resolveCommittedReservationBatch(db, identities, entries, variants, pool)
    : Promise.resolve(null);

  return {
    success: true,
    results,
    statements: [
      ...stockMoveStatements(db, identities.map((identity) => ({ ...identity, pool })), {
        marker: INVENTORY_RESERVATION_CONFLICT,
        allowed: reservableSql(pool, options.salesChannelId),
      }),
      // Buyer state reads the counters this batch just wrote; a checkout notes what it changed and works it out after.
      ...(options.cardsLater ? noteSoldProducts : catalogBuyerStateRefreshStatementsAfterReservation)(db, trackedEntries.map(({ variantId, quantity }) => ({ variantId, quantity }))),
    ] as SQLiteBatchItem[],
    resolveIdempotentReplay,
    availabilityTransitions: (statementResults) =>
      reservationAvailabilityTransitions(statementResults, entries, variants),
    workOutCards: async (statementResults) => {
      const sold = soldProductsOf(statementResults);
      if (sold.length > 0) await refreshSoldProducts(db, sold).catch((error: unknown) => console.error("[inventory/reserve] A sold product's card waits for the drain:", error));
    },
  };
}

/**
 * Reserve stock as a standalone atomic operation. Checkout uses the preparation
 * API above and composes these statements with its own durable writes.
 */
export async function reserveStockBatch(
  db: Database,
  items: ReservationBatchItem[],
  pool: ReservationPool = "regular",
  options: ReserveStockBatchOptions,
): Promise<ReserveStockBatchResult> {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const plan = await prepareStockReservationBatch(db, items, pool, options);
    if (!plan.success) return plan;
    if (plan.statements.length === 0) return { success: true, results: plan.results };

    try {
      await safeBatch(db, plan.statements);
      return { success: true, results: plan.results };
    } catch (error: unknown) {
      const idempotentResult = await plan.resolveIdempotentReplay(error);
      if (idempotentResult) return idempotentResult;

      if (isInventoryReservationConflictError(error) && attempt < MAX_RETRIES - 1) {
        const backoff = BASE_BACKOFF_MS * Math.pow(2, attempt);
        await new Promise((resolve) => setTimeout(resolve, backoff));
        continue;
      }

      if (!isInventoryReservationConflictError(error)) {
        console.error("[inventory/reserve] Batch execution failed:", error);
        return {
          success: false,
          results: plan.results.map((result) => ({
            ...result,
            success: false,
            error: "Batch execution failed",
          })),
          error: "Batch execution failed",
        };
      }

      return {
        success: false,
        results: plan.results.map((result) => ({
          ...result,
          success: false,
          error: `Concurrent inventory change for variant ${result.variantId}`,
        })),
        error: `Failed to reserve stock batch after ${MAX_RETRIES} retries due to concurrent modifications`,
      };
    }
  }

  return {
    success: false,
    results: [],
    error: `Failed to reserve stock batch after ${MAX_RETRIES} retries`,
  };
}

export type ReservationVariantState = {
  id: string;
  stock: number;
  reservedStock: number;
  preorderStock: number;
  allowPreorder: boolean;
  allowBackorder: boolean;
  backorderLimit: number;
  trackInventory: boolean;
  stockVersion: number;
  lowStockThreshold?: number | null;
  /** A key-delivered SKU's key-backed units ({@link licenceKeyStockSql}); null or absent for every other SKU. */
  keyStock?: number | null;
};

/**
 * The units a key-delivered SKU's licence keys stand behind, or NULL when it
 * has no ready key pool: its unused keys, plus the keys already handed to
 * stock-tracked lines of orders that still hold their reservation. Those
 * units stay in reserved stock until the order is sent, so counting their
 * keys here keeps a sold key from being counted twice (once as reserved, once
 * as gone from the pool). Compared with reserved stock, it is what checkout
 * may still sell, even where an old typed-in quantity outgrew the keys.
 *
 * The held keys are read from the store's open orders (the statuses that can
 * hold a reservation, by `orders_status_idx`; `CROSS JOIN` keeps SQLite from
 * starting at the SKU's lifetime of lines), then each order's lines of this
 * product (`order_items_order_product_idx`) and their keys
 * (`digital_licence_keys_order_item_idx`): the read grows with open orders,
 * never with past sales. A reserved order in any other status would only
 * count fewer held keys, refusing a sale, never overselling.
 */
export function licenceKeyStockSql(variantId: SQLWrapper): SQL {
  return sql`(CASE WHEN EXISTS (
      SELECT 1 FROM digital_assets rka
      WHERE rka.variant_id = ${variantId} AND rka.kind = 'licence_keys' AND rka.status = 'ready'
    ) THEN (
      SELECT count(*) FROM digital_licence_keys rkk
      JOIN digital_assets rka ON rka.id = rkk.asset_id
      WHERE rka.variant_id = ${variantId} AND rka.kind = 'licence_keys' AND rkk.status = 'available'
    ) + (
      SELECT count(*) FROM orders rko
      CROSS JOIN order_items rki
      JOIN digital_licence_keys rkh ON rkh.order_item_id = rki.id
      WHERE rko.status IN ('incomplete', 'pending', 'processing', 'confirmed')
        AND rko.inventory_action = 'reserved'
        AND rki.order_id = rko.id
        AND rki.product_id = (SELECT rkv.product_id FROM product_variants rkv WHERE rkv.id = ${variantId})
        AND rki.variant_id = ${variantId} AND rki.inventory_tracked = 1
        AND rkh.status = 'assigned'
    ) ELSE NULL END)`;
}

/**
 * The SKU may hold what it now holds, its counters moved: it is tracked and
 * live, its product on sale, and the pool covers every unit reserved. From the
 * regular pool that is what stands at the places the order's channel sells
 * from, and for a key-delivered SKU no more than its keys stand behind
 * ({@link licenceKeyStockSql}).
 */
function reservableSql(pool: ReservationPool, salesChannelId: string): SQL {
  const column = (name: string) => sql.raw(`"product_variants"."${name}"`);
  const covered = pool === "preorder"
    ? sql`${column("allow_preorder")} = 1`
    : pool === "backorder"
      ? sql`${column("allow_backorder")} = 1
          AND (${column("backorder_limit")} = 0 OR ${movedSku.reservedStock} <= ${column("backorder_limit")})`
      : sql`${movedSku.stock} - ${channelUnlinkedOnHandSql(movedSku.id, salesChannelId)} >= ${movedSku.reservedStock}
          AND (${column("fulfillment_kind")} <> 'digital'
            OR ${movedSku.reservedStock} <= COALESCE(${licenceKeyStockSql(movedSku.id)}, ${movedSku.reservedStock}))`;
  return sql`${column("track_inventory")} = 1
    AND ${column("deleted_at")} IS NULL
    AND ${sql.raw('"products"."is_active"')} = 1
    AND ${sql.raw('"products"."deleted_at"')} IS NULL
    AND ${covered}`;
}

/** The reservation's guard refused: the units are gone, or the SKU left sale, since they were read. Or the write lost a race the adapter's own retries did not outlast. */
export function isInventoryReservationConflictError(error: unknown): boolean {
  return isBatchGuardError(error, INVENTORY_RESERVATION_CONFLICT)
    // Not a wait for the row that took too long (PostgreSQL's 55P03): the next would be as long.
    || (isDatabaseError(error, "write_conflict") && databaseError(error)?.code !== "55P03");
}

function reservationMovementType(pool: ReservationPool): "reserved" | "preorder_reserved" {
  return pool === "preorder" ? "preorder_reserved" : "reserved";
}

async function createReservationMovementId(input: {
  reservationKey: string;
  orderId: string;
  variantId: string;
  pool: ReservationPool;
  generation: number;
}): Promise<string> {
  const payload = [
    input.reservationKey,
    input.orderId,
    input.variantId,
    input.pool,
    String(input.generation),
  ].join("\0");
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(payload),
  );
  const hex = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
  return `reservation:${hex}`;
}

/** The generation each order's next hold of each SKU is, by `order\0SKU`: read once for them all. */
async function loadReservationLedgerGenerations(
  db: Database,
  entries: ReadonlyArray<{ orderId: string; variantId: string }>,
  pool: ReservationPool,
): Promise<ReadonlyMap<string, number>> {
  if (entries.length === 0) return new Map();
  const rows = await db
    .select({
      id: inventoryMovements.id,
      variantId: inventoryMovements.variantId,
      orderId: inventoryMovements.orderId,
      type: inventoryMovements.type,
      ledgerVersion: inventoryMovements.ledgerVersion,
      pool: inventoryMovements.pool,
      reservationGeneration: inventoryMovements.reservationGeneration,
      stockVersionBefore: inventoryMovements.stockVersionBefore,
      stockVersionAfter: inventoryMovements.stockVersionAfter,
      previousStock: inventoryMovements.previousStock,
      newStock: inventoryMovements.newStock,
      stockDelta: inventoryMovements.stockDelta,
      previousReservedStock: inventoryMovements.previousReservedStock,
      newReservedStock: inventoryMovements.newReservedStock,
      reservedStockDelta: inventoryMovements.reservedStockDelta,
      previousPreorderStock: inventoryMovements.previousPreorderStock,
      newPreorderStock: inventoryMovements.newPreorderStock,
      preorderStockDelta: inventoryMovements.preorderStockDelta,
    })
    .from(inventoryMovements)
    .where(and(
      inJsonArray(inventoryMovements.orderId, [...new Set(entries.map((entry) => entry.orderId))]),
      inJsonArray(inventoryMovements.variantId, [...new Set(entries.map((entry) => entry.variantId))]),
      eq(inventoryMovements.ledgerVersion, 2),
      eq(inventoryMovements.pool, pool),
    ))
    .all() as InventoryLedgerV2Event[];
  return new Map(entries.map(({ orderId, variantId }) => {
    const own = rows.filter((row) => row.orderId === orderId && row.variantId === variantId);
    return [`${orderId}\0${variantId}`, own.length === 0 ? 1 : getNextReservationGeneration(getReservationGenerationBalances(own, { orderId, variantId, pool }))];
  }));
}

async function buildReservationMovementIdentities(
  db: Database,
  movementEntries: ReservationBatchItem[],
  pool: ReservationPool,
  options: ReserveStockBatchOptions,
): Promise<ReservationMovementIdentity[]> {
  const claims: ReservationMovementIdentity[] = [];
  const type = reservationMovementType(pool);
  const generations = await loadReservationLedgerGenerations(db, movementEntries.flatMap(({ orderId, variantId }) => orderId && !options.freshOrderIds?.has(orderId) ? [{ orderId, variantId }] : []), pool);

  for (const entry of movementEntries) {
    const reservationKey = entry.reservationKey ?? options.reservationKey;
    const deterministic = Boolean(entry.movementId || (reservationKey && entry.orderId));
    const reservationGeneration = entry.orderId
      ? generations.get(`${entry.orderId}\0${entry.variantId}`) ?? 1
      : null;
    // The movement id hashes the zero-based generation.
    const hashGeneration = reservationGeneration == null
      ? 0
      : reservationGeneration - 1;
    const id = entry.movementId
      ?? (reservationKey && entry.orderId
        ? await createReservationMovementId({
            reservationKey,
            orderId: entry.orderId,
            variantId: entry.variantId,
            pool,
            generation: hashGeneration,
          })
        : crypto.randomUUID());

    claims.push({ id, deterministic, variantId: entry.variantId, orderId: entry.orderId, type, quantity: entry.quantity, reservationGeneration });
  }
  return claims;
}

function findVariantWithMultipleReservationOrders(
  entries: ReservationBatchItem[],
): string | null {
  const ordersByVariant = new Map<string, Set<string>>();
  for (const entry of entries) {
    const orderKey = entry.orderId ?? "__no_order__";
    const orders = ordersByVariant.get(entry.variantId) ?? new Set<string>();
    orders.add(orderKey);
    ordersByVariant.set(entry.variantId, orders);
    if (orders.size > 1) return entry.variantId;
  }
  return null;
}

function isDuplicateReservationMovementClaimError(err: unknown): boolean {
  return isDatabaseError(err, "unique", INVENTORY_MOVEMENT_ID_UNIQUE);
}

async function resolveCommittedReservationBatch(
  db: Database,
  movementClaims: readonly ReservationMovementIdentity[],
  entries: ReservationBatchItem[],
  variants: Map<string, ReservationVariantState>,
  pool: ReservationPool,
): Promise<ReserveStockBatchResult | null> {
  const deterministicClaims = movementClaims.filter((claim) => claim.deterministic);
  if (deterministicClaims.length === 0 || deterministicClaims.length !== movementClaims.length) return null;
  const existingRows = await readStockMovementClaims(db, deterministicClaims.map((claim) => claim.id));
  if (existingRows.length === 0) return null;
  const existingById = new Map(existingRows.map((row) => [row.id, row]));
  const mismatched = deterministicClaims.find((claim) => {
    const row = existingById.get(claim.id);
    return !row ||
      row.variantId !== claim.variantId ||
      row.orderId !== (claim.orderId ?? null) ||
      row.type !== claim.type ||
      row.quantity !== claim.quantity ||
      row.pool !== pool;
  });

  if (mismatched) {
    return {
      success: false,
      results: entries.map((entry) => ({
        success: false,
        variantId: entry.variantId,
        previousStock: 0,
        newStock: 0,
        error: "Reservation claim mismatch requires manual inventory reconciliation",
      })),
      error: "Reservation claim mismatch requires manual inventory reconciliation",
      manualReconciliationRequired: true,
    };
  }

  const existingByVariant = new Map(existingRows.map((row) => [row.variantId, row]));
  return {
    success: true,
    results: entries.map((entry) => {
      const row = existingByVariant.get(entry.variantId);
      const variant = variants.get(entry.variantId)!;
      return {
        success: true,
        variantId: entry.variantId,
        previousStock: pool === "preorder" ? row?.previousPreorderStock ?? variant.preorderStock : row?.previousStock ?? variant.stock,
        newStock: pool === "preorder" ? row?.newPreorderStock ?? variant.preorderStock : row?.newStock ?? variant.stock,
      };
    }),
  };
}

function buildReservationSuccessResults(
  entries: ReservationBatchItem[],
  variants: Map<string, ReservationVariantState>,
  pool: ReservationPool,
): StockOperationResult[] {
  return entries.map((entry) => {
    const variant = variants.get(entry.variantId)!;
    return {
      success: true,
      variantId: entry.variantId,
      previousStock: pool === "preorder" ? variant.preorderStock : variant.stock,
      newStock:
        pool === "preorder" && variant.trackInventory
          ? variant.preorderStock - entry.quantity
          : variant.stock,
    };
  });
}

function mergeReservationItemsByVariant(items: ReservationBatchItem[]): ReservationBatchItem[] {
  const merged = new Map<string, ReservationBatchItem>();
  for (const item of items) {
    const existing = merged.get(item.variantId);
    if (existing) {
      existing.quantity += item.quantity;
    } else {
      merged.set(item.variantId, { ...item });
    }
  }
  return inLockOrder([...merged.values()]);
}

/**
 * Every write of several SKUs' stock names them in this one order: two orders
 * of the same two SKUs then wait for each other instead of locking each other
 * out (PostgreSQL ended one of them after a second, and both began again).
 */
export function inLockOrder<T extends { variantId: string }>(entries: T[]): T[] {
  return entries.sort((left, right) => (left.variantId < right.variantId ? -1 : left.variantId > right.variantId ? 1 : 0));
}

/**
 * The counter rows of the SKUs a reservation holds: the caller's prefetched
 * rows, and a read of any it did not prefetch. A prefetch keyed by other ids
 * (a cart's lines, where the order reserves a kit's items) costs a round trip,
 * never a refusal of a live SKU as not found.
 */
async function reservationVariantStates(
  db: Database,
  entries: readonly ReservationBatchItem[],
  prefetched: readonly ReservationVariantState[] | undefined,
): Promise<readonly ReservationVariantState[]> {
  const have = new Set(prefetched?.map((row) => row.id));
  const missing = entries.map((entry) => entry.variantId).filter((variantId) => !have.has(variantId));
  if (missing.length === 0) return prefetched!;
  const read = await selectReservationVariantStates(db, missing).all();
  return prefetched ? [...prefetched, ...read] : read;
}

/**
 * Buyer-sellable counter rows; composable into a caller's read batch. The ids
 * are a list or a `SELECT <id>` (a cart's SKUs with its kits' items), the
 * list riding one bound `json_each` set, never one parameter each: D1 allows
 * 100 bound parameters per statement and a cart can hold more lines than that.
 */
export function selectReservationVariantStates(
  db: Database,
  variantIds: readonly string[] | SQL,
) {
  return db
    .select({
      id: productVariants.id,
      stock: productVariants.stock,
      reservedStock: productVariants.reservedStock,
      preorderStock: productVariants.preorderStock,
      allowPreorder: productVariants.allowPreorder,
      allowBackorder: productVariants.allowBackorder,
      backorderLimit: productVariants.backorderLimit,
      trackInventory: productVariants.trackInventory,
      stockVersion: productVariants.stockVersion,
      lowStockThreshold: effectiveLowStockThresholdSql(),
      keyStock: sql<number | null>`CASE WHEN ${productVariants.fulfillmentKind} = 'digital' THEN ${licenceKeyStockSql(productVariants.id)} ELSE NULL END`,
    })
    .from(productVariants)
    .innerJoin(products, eq(products.id, productVariants.productId))
    .where(
      and(
        sql`${productVariants.id} IN (${variantIds instanceof SQL
          ? variantIds
          : sql`SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify([...new Set(variantIds)])})`})`,
        isNull(productVariants.deletedAt),
        // Filters, not indexes: the id set drives (no D1 statistics; an
        // is_active/deleted_at index walk reads every live product's SKUs).
        sql`+${products.isActive} = 1`,
        sql`+${products.deletedAt} IS NULL`,
      ),
    );
}

function resolveReservationVariantStates(
  entries: ReservationBatchItem[],
  rows: readonly ReservationVariantState[],
):
  | { success: true; variants: Map<string, ReservationVariantState> }
  | { success: false; results: StockOperationResult[]; error: string } {
  const variants = new Map<string, ReservationVariantState>(
    rows.map((variant) => [variant.id, variant]),
  );
  const missingEntries = entries.filter((entry) => !variants.has(entry.variantId));

  if (missingEntries.length > 0) {
    return {
      success: false,
      results: missingEntries.map((entry) => ({
        success: false,
        variantId: entry.variantId,
        previousStock: 0,
        newStock: 0,
        error: `Variant ${entry.variantId} not found`,
      })),
      error: `Variant ${missingEntries[0]!.variantId} not found`,
    };
  }

  return { success: true, variants };
}

function getStockAvailabilityErrors(
  entries: ReservationBatchItem[],
  variants: Map<string, ReservationVariantState>,
  pool: "regular" | "preorder" | "backorder",
): StockOperationResult[] {
  const validationErrors: StockOperationResult[] = [];
  for (const entry of entries) {
    const variant = variants.get(entry.variantId)!;
    const error = validateStockAvailability(variant, entry.quantity, pool);
    if (error) {
      validationErrors.push({
        success: false,
        variantId: entry.variantId,
        previousStock: pool === "preorder" ? variant.preorderStock : variant.stock,
        newStock: pool === "preorder" ? variant.preorderStock : variant.stock,
        error,
      });
    }
  }
  return validationErrors;
}

export function groupReservationMovementsForAudit(
  items: ReservationBatchItem[],
): ReservationBatchItem[] {
  const grouped = new Map<string, ReservationBatchItem>();

  for (const item of items) {
    const orderKey = item.orderId ?? "";
    const key = `${item.variantId}\0${orderKey}`;
    const existing = grouped.get(key);

    if (existing) {
      existing.quantity += item.quantity;
    } else {
      grouped.set(key, { ...item });
    }
  }

  return inLockOrder([...grouped.values()]);
}

/**
 * Validate stock availability for a single variant.
 * Returns an error string if insufficient, or null if OK.
 */
function validateStockAvailability(
  variant: {
    id: string;
    stock: number;
    reservedStock: number;
    preorderStock: number;
    allowPreorder: boolean;
    allowBackorder: boolean;
    backorderLimit: number;
    trackInventory: boolean;
    keyStock?: number | null;
  },
  quantity: number,
  pool: "regular" | "preorder" | "backorder"
): string | null {
  if (!variant.trackInventory) {
    return null;
  }

  if (pool === "preorder") {
    if (!variant.allowPreorder) {
      return `Pre-order not allowed for variant ${variant.id}`;
    }
    if (variant.preorderStock < quantity) {
      return `Insufficient pre-order stock for variant ${variant.id}. Available: ${variant.preorderStock}, Requested: ${quantity}`;
    }
  } else if (pool === "backorder") {
    if (!variant.allowBackorder) {
      return `Backorder not allowed for variant ${variant.id}`;
    }
    if (variant.backorderLimit > 0 && variant.reservedStock + quantity > variant.backorderLimit) {
      return `Backorder limit exceeded for variant ${variant.id}`;
    }
  } else {
    // A key-delivered SKU sells no more than its keys stand behind.
    const onHand = typeof variant.keyStock === "number" ? Math.min(variant.stock, variant.keyStock) : variant.stock;
    const available = onHand - variant.reservedStock;
    if (available < quantity) {
      return `Insufficient stock for variant ${variant.id}. Available: ${available}, Requested: ${quantity}`;
    }
  }
  return null;
}
