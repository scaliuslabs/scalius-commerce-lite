// An order's held units let go, prepared for a caller's batch: `reserved_stock`
// goes down (and a pre-order's units back to its pool).

import { and, eq, sql } from "drizzle-orm";
import { inventoryMovements, productVariants } from "@scalius/database/schema";
import { isBatchGuardError, type Database } from "@scalius/database/client";
import type { BatchItem } from "drizzle-orm/batch";
import { catalogBuyerStateRefreshStatementsForSkus } from "../products";
import type { ReservationEntry, StockOperationResult } from "./types";
import { validatePositiveQuantity } from "./validation";
import {
  getActiveReservationGeneration,
  getReservationGenerationBalances,
  type InventoryLedgerV2Event,
} from "./ledger-v2";
import { orderStockMoveStatements, type OrderStockMove } from "./stock-moves";

type ReservationPool = "regular" | "preorder" | "backorder";
type SQLiteBatchItem = BatchItem<"sqlite">;

interface ReleaseVariantState {
  id: string;
  stock: number;
  reservedStock: number;
  preorderStock: number;
  trackInventory: boolean;
}

interface ReleaseMovementStats {
  reservedQuantity: number;
  releasedQuantity: number;
  reservationGenerations: number;
  reservationGeneration: number;
}

interface StrictReleaseEntry {
  variantId: string;
  quantity: number;
  pool: ReservationPool;
}

export interface ReleaseReservedStockBatchOptions {
  releaseKey?: string;
  requireExact?: boolean;
}

export interface ReleaseReservedStockBatchResult {
  success: boolean;
  results: StockOperationResult[];
  error?: string;
  manualReconciliationRequired?: boolean;
}

const DEFAULT_RELEASE_KEY = "inventory-release:v1";
const INVENTORY_RELEASE_PLAN_CONFLICT = "inventory_release_plan_conflict";

export function isPreparedReservedStockReleaseConflictError(error: unknown): boolean {
  return isBatchGuardError(error, INVENTORY_RELEASE_PLAN_CONFLICT);
}

export interface PreparedReservedStockReleaseBatch extends ReleaseReservedStockBatchResult {
  statements: SQLiteBatchItem[];
}

/** Prepare strict ledger-v2 release statements for a larger atomic domain batch. */
export async function prepareReservedStockReleaseBatch(
  db: Database,
  entries: ReservationEntry[],
  orderId: string,
  options: ReleaseReservedStockBatchOptions = {},
): Promise<PreparedReservedStockReleaseBatch> {
  for (const entry of entries) validatePositiveQuantity(entry.quantity);
  if (entries.length === 0) return { success: true, results: [], statements: [] };

  const mergedEntries = mergeReleaseEntries(entries);
  const multiPoolVariant = findVariantWithMultipleReleasePools(mergedEntries);
  if (multiPoolVariant) {
    return {
      ...buildStrictReleaseFailure(
        mergedEntries,
        `Variant ${multiPoolVariant} cannot release multiple inventory pools in one counter mutation`,
        true,
      ),
      statements: [],
    };
  }

  const variantLoad = await loadReleaseVariantStates(db, mergedEntries);
  if (!variantLoad.success) return { ...variantLoad, statements: [] };
  const trackedEntries = mergedEntries.filter(
    (entry) => variantLoad.variants.get(entry.variantId)?.trackInventory !== false,
  );
  if (trackedEntries.length === 0) {
    return {
      success: true,
      results: buildReleaseSuccessResults(mergedEntries, variantLoad.variants, new Map()),
      statements: [],
    };
  }

  const stats = await loadReleaseMovementStats(db, orderId, trackedEntries);
  const entriesToRelease: StrictReleaseEntry[] = [];
  for (const entry of trackedEntries) {
    const stat = stats.get(entry.variantId);
    const outstandingQuantity = stat
      ? Math.max(0, stat.reservedQuantity - stat.releasedQuantity)
      : 0;
    if (
      !stat
      || stat.reservedQuantity <= 0
      || outstandingQuantity <= 0
      || (options.requireExact && outstandingQuantity < entry.quantity)
    ) {
      return {
        ...buildStrictReleaseFailure(
          mergedEntries,
          `Reservation evidence is insufficient for order ${orderId} and variant ${entry.variantId}`,
          true,
        ),
        statements: [],
      };
    }
    entriesToRelease.push({
      ...entry,
      quantity: Math.min(entry.quantity, outstandingQuantity),
    });
  }

  const releaseKey = options.releaseKey ?? DEFAULT_RELEASE_KEY;
  const moves = await Promise.all(entriesToRelease.map(async (entry): Promise<OrderStockMove> => {
    const stat = stats.get(entry.variantId)!;
    return {
      id: await createReleaseMovementId({
        releaseKey,
        orderId,
        variantId: entry.variantId,
        pool: entry.pool,
        generation: stat.reservationGenerations,
      }),
      variantId: entry.variantId,
      orderId,
      type: "released",
      quantity: -entry.quantity,
      pool: entry.pool,
      reservationGeneration: stat.reservationGeneration,
      locationId: null,
    };
  }));
  // Each pool's units are asked of the order's holds in that pool; a SKU has one (checked above).
  const pools = [...new Set(moves.map((move) => move.pool))];
  const statements: SQLiteBatchItem[] = [
    ...pools.flatMap((pool) => orderStockMoveStatements(db, orderId, moves.filter((move) => move.pool === pool), INVENTORY_RELEASE_PLAN_CONFLICT)),
    // Buyer state reads the counters this batch just wrote.
    ...catalogBuyerStateRefreshStatementsForSkus(db, entriesToRelease.map((entry) => entry.variantId)),
  ];

  return {
    success: true,
    results: buildReleaseSuccessResults(mergedEntries, variantLoad.variants, stats),
    statements,
  };
}

function mergeReleaseEntries(entries: ReservationEntry[]): StrictReleaseEntry[] {
  const merged = new Map<string, StrictReleaseEntry>();

  for (const entry of entries) {
    const pool = entry.pool ?? "regular";
    const key = `${entry.variantId}\0${pool}`;
    const existing = merged.get(key);
    if (existing) {
      existing.quantity += entry.quantity;
    } else {
      merged.set(key, {
        variantId: entry.variantId,
        quantity: entry.quantity,
        pool,
      });
    }
  }

  return Array.from(merged.values());
}

function findVariantWithMultipleReleasePools(entries: StrictReleaseEntry[]): string | null {
  const poolByVariant = new Map<string, ReservationPool>();
  for (const entry of entries) {
    const existing = poolByVariant.get(entry.variantId);
    if (existing && existing !== entry.pool) return entry.variantId;
    poolByVariant.set(entry.variantId, entry.pool);
  }
  return null;
}

async function loadReleaseVariantStates(
  db: Database,
  entries: StrictReleaseEntry[],
): Promise<
  | { success: true; variants: Map<string, ReleaseVariantState> }
  | { success: false; results: StockOperationResult[]; error: string; manualReconciliationRequired: true }
> {
  const variantIds = [...new Set(entries.map((entry) => entry.variantId))];
  const rows = await db
    .select({
      id: productVariants.id,
      stock: productVariants.stock,
      reservedStock: productVariants.reservedStock,
      preorderStock: productVariants.preorderStock,
      trackInventory: productVariants.trackInventory,
    })
    .from(productVariants)
    .where(sql`${productVariants.id} IN (SELECT value FROM json_each(${JSON.stringify(variantIds)}))`)
    .all();

  const variants = new Map<string, ReleaseVariantState>(rows.map((row) => [row.id, row]));
  const missingEntry = entries.find((entry) => !variants.has(entry.variantId));

  if (missingEntry) {
    return {
      success: false,
      results: entries.map((entry) => ({
        success: entry.variantId !== missingEntry.variantId,
        variantId: entry.variantId,
        previousStock: 0,
        newStock: 0,
        error: entry.variantId === missingEntry.variantId
          ? `Variant ${entry.variantId} not found`
          : undefined,
      })),
      error: `Variant ${missingEntry.variantId} not found`,
      manualReconciliationRequired: true,
    };
  }

  return { success: true, variants };
}

async function loadReleaseMovementStats(
  db: Database,
  orderId: string,
  entries: StrictReleaseEntry[],
): Promise<Map<string, ReleaseMovementStats>> {
  const stats = new Map<string, ReleaseMovementStats>();

  for (const entry of entries) {
    const v2Rows = await db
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
        eq(inventoryMovements.orderId, orderId),
        eq(inventoryMovements.variantId, entry.variantId),
        eq(inventoryMovements.ledgerVersion, 2),
        eq(inventoryMovements.pool, entry.pool),
      ))
      .all();

    const completeV2Rows = v2Rows.filter((row) => row.ledgerVersion === 2);
    if (completeV2Rows.length > 0) {
      const balances = getReservationGenerationBalances(
        completeV2Rows as InventoryLedgerV2Event[],
        { orderId, variantId: entry.variantId, pool: entry.pool },
      );
      const activeGeneration = getActiveReservationGeneration(balances);
      const generation = activeGeneration ?? balances.at(-1)?.generation ?? 1;
      const balance = balances.find((candidate) => candidate.generation === generation);
      stats.set(entry.variantId, {
        reservedQuantity: balance?.reserved ?? 0,
        releasedQuantity: balance?.consumed ?? 0,
        reservationGenerations: generation,
        reservationGeneration: generation,
      });
      continue;
    }

    stats.set(entry.variantId, { reservedQuantity: 0, releasedQuantity: 0, reservationGenerations: 0, reservationGeneration: 1 });
  }

  return stats;
}

async function createReleaseMovementId(input: {
  releaseKey: string;
  orderId: string;
  variantId: string;
  pool: ReservationPool;
  generation: number;
}): Promise<string> {
  const payload = [
    input.releaseKey,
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
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `release:${hex}`;
}

function buildReleaseSuccessResults(
  entries: StrictReleaseEntry[],
  variants: Map<string, ReleaseVariantState>,
  stats: Map<string, ReleaseMovementStats>,
): StockOperationResult[] {
  return entries.map((entry) => {
    const variant = variants.get(entry.variantId)!;
    const stat = stats.get(entry.variantId);
    const outstandingQuantity = stat
      ? Math.max(0, Math.min(entry.quantity, stat.reservedQuantity - stat.releasedQuantity))
      : entry.quantity;
    const releasedQuantity = variant.trackInventory === false ? 0 : outstandingQuantity;
    const previousStock = getReleasePreviousStock(variant, entry.pool);
    return {
      success: true,
      variantId: entry.variantId,
      previousStock,
      newStock: entry.pool === "preorder" ? previousStock + releasedQuantity : previousStock,
    };
  });
}

function buildStrictReleaseFailure(
  entries: StrictReleaseEntry[],
  error: string,
  manualReconciliationRequired: boolean,
): ReleaseReservedStockBatchResult {
  return {
    success: false,
    results: entries.map((entry) => ({
      success: false,
      variantId: entry.variantId,
      previousStock: 0,
      newStock: 0,
      error,
    })),
    error,
    manualReconciliationRequired,
  };
}

function getReleasePreviousStock(variant: ReleaseVariantState, pool: ReservationPool): number {
  return pool === "preorder" ? variant.preorderStock : variant.stock;
}

